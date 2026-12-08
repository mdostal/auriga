// PANT-2102: event-driven router cycles plus the declared safety sweep.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ROUTER_EVENT_TYPES,
  createCycleScheduler,
  createEventCallbackServer,
  isRouterTrigger,
  startCycleTriggers,
  subscribeToEvents,
  triggerConfig,
} from '../lib/event-trigger.mjs';
import { CAPS, TIMERS } from '../lib/config.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

// A manual clock: timers fire only when advance() passes their due time.
function fakeClock(start = 1_000_000) {
  let t = start;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => t,
    setTimer(fn, ms) { const id = ++seq; timers.set(id, { at: t + ms, fn }); return id; },
    clearTimer(id) { timers.delete(id); },
    pending() { return [...timers.values()].map((x) => x.at - t).sort((a, b) => a - b); },
    async advance(ms) {
      const end = t + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, x]) => x.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        t = due[1].at;
        due[1].fn();
        await flush();
      }
      t = end;
      await flush();
    },
  };
}
const flush = () => new Promise((r) => setImmediate(r));

function schedulerWith(clock, overrides = {}) {
  const runs = [];
  const logs = [];
  let release = null;
  const s = createCycleScheduler({
    runCycle: async (reason) => {
      runs.push({ reason, at: clock.now() });
      if (overrides.block) await new Promise((r) => { release = r; });
    },
    sweepMs: 600_000,
    debounceMs: 3000,
    minGapMs: 10_000,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    log: (e, f) => logs.push({ e, ...f }),
    ...overrides,
  });
  return { s, runs, logs, release: () => release && release() };
}

// ---- trigger filter ---------------------------------------------------------

test('isRouterTrigger: board changes, PR merged, run end, lane/worker changes start a cycle', () => {
  for (const type of ['board:ticket-created', 'board:status-changed', 'board:comment-added', 'board:assignee-changed', 'github:pr-merged', 'lane:archived', 'worker:switched']) {
    assert.equal(isRouterTrigger({ type }), true, type);
  }
  assert.equal(isRouterTrigger({ type: 'agui:activity', payload: { event: { activityType: 'agent', content: { state: 'completed' } } } }), true);
  assert.equal(isRouterTrigger({ type: 'agui:activity', payload: { event: { activityType: 'agent', content: { state: 'failed' } } } }), true);
});

test('isRouterTrigger: unrelated or malformed events do not', () => {
  for (const ev of [{ type: 'deploy:done' }, { type: 'lane:' }, { type: 'github:pr-closed' }, {}, null, { type: 42 },
    { type: 'agui:activity', payload: { event: { activityType: 'agent', content: { state: 'running' } } } },
    { type: 'agui:activity', payload: { event: { activityType: 'tool', content: { state: 'completed' } } } }]) {
    assert.equal(isRouterTrigger(ev), false, JSON.stringify(ev));
  }
});

test('ROUTER_EVENT_TYPES covers status/assignee changes, run completion and PR merged', () => {
  for (const t of ['board:status-changed', 'board:assignee-changed', 'agui:activity', 'github:pr-merged']) assert.ok(ROUTER_EVENT_TYPES.includes(t), t);
});

// ---- scheduler: idle board ---------------------------------------------------

test('idle board: after the startup cycle, the next cycle is the sweep, never sooner', async () => {
  const clock = fakeClock();
  const { s, runs } = schedulerWith(clock);
  await s.start();
  assert.deepEqual(runs.map((r) => r.reason), ['startup']);
  assert.deepEqual(clock.pending(), [600_000]);
  await clock.advance(599_999);
  assert.equal(runs.length, 1, 'no cycle before the sweep interval');
  await clock.advance(1);
  assert.deepEqual(runs.map((r) => r.reason), ['startup', 'sweep']);
  await clock.advance(3 * 600_000);
  assert.equal(runs.length, 5, 'one cycle per sweep interval on an idle board');
  const gaps = runs.slice(1).map((r, i) => r.at - runs[i].at);
  assert.ok(gaps.every((g) => g >= 600_000), `gaps ${gaps}`);
});

test('sweep: onSweep runs on each sweep (re-posts the subscription)', async () => {
  const clock = fakeClock();
  let sweeps = 0;
  const { s } = schedulerWith(clock, { onSweep: () => { sweeps += 1; } });
  await s.start();
  await clock.advance(1_200_000);
  assert.equal(sweeps, 2);
});

// ---- scheduler: event-triggered ------------------------------------------------

test('event: a board event starts a cycle within the debounce, not up to 75 s', async () => {
  const clock = fakeClock();
  const { s, runs } = schedulerWith(clock);
  await s.start();
  await clock.advance(60_000);
  s.trigger('board:status-changed');
  await clock.advance(3000);
  assert.deepEqual(runs.map((r) => r.reason), ['startup', 'board:status-changed']);
  assert.equal(runs[1].at - (runs[0].at + 60_000), 3000);
});

test('event: right after a cycle, the next start waits out minGapMs', async () => {
  const clock = fakeClock();
  const { s, runs } = schedulerWith(clock);
  await s.start();
  s.trigger('board:assignee-changed');
  await clock.advance(9_999);
  assert.equal(runs.length, 1);
  await clock.advance(1);
  assert.equal(runs.length, 2);
  assert.equal(runs[1].at - runs[0].at, 10_000);
});

test('event: the sweep re-arms after an event cycle (the event does not cancel it for good)', async () => {
  const clock = fakeClock();
  const { s, runs } = schedulerWith(clock);
  await s.start();
  await clock.advance(100_000);
  s.trigger('github:pr-merged');
  await clock.advance(3000);
  assert.deepEqual(clock.pending(), [600_000]);
  await clock.advance(600_000);
  assert.equal(runs.at(-1).reason, 'sweep');
});

// ---- scheduler: coalescing ----------------------------------------------------

test('coalescing: a burst of events runs one cycle', async () => {
  const clock = fakeClock();
  const { s, runs, logs } = schedulerWith(clock);
  await s.start();
  await clock.advance(60_000);
  for (let i = 0; i < 25; i++) { s.trigger(i % 2 ? 'board:status-changed' : 'board:comment-added'); await clock.advance(50); }
  await clock.advance(10_000);
  assert.equal(runs.length, 2, 'startup + one cycle for the whole burst');
  assert.equal(runs[1].reason, 'board:comment-added', 'reason is the first event of the burst');
  assert.equal(logs.filter((l) => l.e === 'cycle_trigger').at(-1).coalesced_events, 25);
});

test('coalescing: events during a running cycle queue exactly one follow-up; cycles never overlap', async () => {
  const clock = fakeClock();
  let active = 0;
  let maxActive = 0;
  const gates = [];
  const runs = [];
  const s = createCycleScheduler({
    runCycle: async (reason) => {
      runs.push(reason);
      active += 1; maxActive = Math.max(maxActive, active);
      await new Promise((r) => gates.push(r));
      active -= 1;
    },
    sweepMs: 600_000, debounceMs: 3000, minGapMs: 10_000,
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
  });
  const first = s.start();
  await flush();
  for (let i = 0; i < 10; i++) s.trigger('board:status-changed');
  assert.deepEqual(clock.pending(), [], 'nothing armed while a cycle runs');
  await clock.advance(30_000);
  assert.equal(runs.length, 1, 'no second cycle while the first runs');
  gates.shift()();
  await first;
  await flush();
  await clock.advance(3000);
  assert.equal(runs.length, 2, 'exactly one follow-up');
  gates.shift()();
  await flush();
  await clock.advance(60_000);
  assert.equal(runs.length, 2, 'no further cycles until the sweep');
  assert.equal(maxActive, 1);
});

test('a failing cycle is logged and scheduling carries on', async () => {
  const clock = fakeClock();
  const logs = [];
  let n = 0;
  const s = createCycleScheduler({
    runCycle: async () => { n += 1; throw new Error('boom'); },
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, log: (e, f) => logs.push({ e, ...f }),
  });
  await s.start();
  assert.equal(logs.find((l) => l.e === 'cycle_trigger_error').error, 'boom');
  await clock.advance(600_000);
  assert.equal(n, 2);
});

// ---- the sweep's off switch ---------------------------------------------------

test('sweep off: nothing is armed on an idle board, events still start cycles', async () => {
  const clock = fakeClock();
  const { s, runs } = schedulerWith(clock, { sweepEnabled: false });
  await s.start();
  assert.deepEqual(clock.pending(), []);
  await clock.advance(24 * 3600_000);
  assert.equal(runs.length, 1, 'no sweep cycles');
  s.trigger('board:status-changed');
  await clock.advance(3000);
  assert.deepEqual(runs.map((r) => r.reason), ['startup', 'board:status-changed']);
  assert.deepEqual(clock.pending(), [], 'still nothing armed afterwards');
});

test('stop(): no more cycles are scheduled', async () => {
  const clock = fakeClock();
  const { s, runs } = schedulerWith(clock);
  await s.start();
  await s.stop();
  s.trigger('board:status-changed');
  await clock.advance(3_600_000);
  assert.equal(runs.length, 1);
});

// ---- config: declared timer -----------------------------------------------------

test('triggerConfig: defaults from CAPS (10 min sweep, on; events on)', () => {
  const c = triggerConfig({}, CAPS);
  assert.equal(c.sweep.enabled, true);
  assert.equal(c.sweep.intervalMs, 10 * 60 * 1000);
  assert.equal(c.events.enabled, true);
  assert.equal(c.events.port, 8791);
  assert.equal(c.events.debounceMs, CAPS.eventDebounceMs);
  assert.equal(c.events.minGapMs, CAPS.eventMinGapMs);
  assert.match(c.events.callbackUrl, /^http:\/\/.+:8791\/events$/);
});

test('triggerConfig: env overrides and off switches', () => {
  const c = triggerConfig({
    AURIGA_SWEEP_ENABLED: '0', AURIGA_SWEEP_SECONDS: '120', AURIGA_EVENTS_ENABLED: '0', AURIGA_EVENTS_PORT: '9001',
    AURIGA_EVENTS_CALLBACK_URL: 'http://auriga:9001/events', AURIGA_EVENTS_CONSUMER_ID: 'x', AURIGA_EVENTS_DEBOUNCE_MS: '100', AURIGA_EVENTS_MIN_GAP_MS: '200',
  }, CAPS);
  assert.deepEqual(c, {
    events: { enabled: false, port: 9001, callbackUrl: 'http://auriga:9001/events', consumerId: 'x', debounceMs: 100, minGapMs: 200 },
    sweep: { enabled: false, intervalMs: 120_000 },
  });
  assert.equal(triggerConfig({ AURIGA_SWEEP_SECONDS: 'nope' }, CAPS).sweep.intervalMs, 600_000);
});

test('TIMERS declares the sweep with its interval and off switch, and docs/TIMERS.md lists it', () => {
  assert.equal(CAPS.cycleMs, undefined, 'the fixed 75 s timer is gone');
  const sweep = TIMERS.find((t) => t.name === 'router-safety-sweep');
  assert.ok(sweep);
  assert.equal(sweep.intervalMs, CAPS.sweepMs);
  assert.equal(sweep.offSwitch, 'AURIGA_SWEEP_ENABLED=0');
  assert.equal(sweep.intervalEnv, 'AURIGA_SWEEP_SECONDS');
  const doc = fs.readFileSync(path.join(REPO_ROOT, 'docs/TIMERS.md'), 'utf8');
  for (const t of TIMERS) {
    assert.ok(doc.includes(t.name), `docs/TIMERS.md lists ${t.name}`);
    assert.ok(doc.includes(t.offSwitch), `docs/TIMERS.md gives ${t.name}'s off switch`);
  }
});

// ---- subscribe + callback server -------------------------------------------------

test('subscribeToEvents: POSTs the subscription with the token header; throws on non-2xx', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url, init }); return { ok: true, status: 201 }; };
  await subscribeToEvents({ fetchImpl, baseUrl: 'http://core-api:3012/', token: 'tok', consumerId: 'auriga-router-x', callbackUrl: 'http://auriga:8791/events' });
  assert.equal(calls[0].url, 'http://core-api:3012/api/events/subscriptions');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers['x-pantheon-operator-token'], 'tok');
  const body = JSON.parse(calls[0].init.body);
  assert.deepEqual(body, { consumerId: 'auriga-router-x', god: 'auriga', eventTypes: [...ROUTER_EVENT_TYPES], callbackUrl: 'http://auriga:8791/events' });
  await assert.rejects(subscribeToEvents({ fetchImpl: async () => ({ ok: false, status: 403 }), baseUrl: 'http://x', consumerId: 'c', callbackUrl: 'u' }), /403/);
});

test('callback server: POST /events hands the envelope on; bad JSON is 400; GET /healthz is the state', async () => {
  const seen = [];
  const server = createEventCallbackServer({ onEvent: (e) => seen.push(e), state: () => ({ cycles: 3 }) });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(`${base}/events`, { method: 'POST', body: JSON.stringify({ type: 'board:status-changed' }) })).status, 204);
    assert.equal((await fetch(`${base}/events`, { method: 'POST', body: '{nope' })).status, 400);
    assert.equal((await fetch(`${base}/other`, { method: 'POST', body: '{}' })).status, 404);
    assert.deepEqual(await (await fetch(`${base}/healthz`)).json(), { cycles: 3 });
    assert.deepEqual(seen, [{ type: 'board:status-changed' }]);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

// ---- end to end: startCycleTriggers --------------------------------------------

function e2eConfig(overrides = {}) {
  return {
    events: { enabled: true, port: 0, callbackUrl: 'http://auriga:0/events', consumerId: 'auriga-router-test', debounceMs: 20, minGapMs: 50, ...overrides.events },
    sweep: { enabled: true, intervalMs: 60_000, ...overrides.sweep },
  };
}

test('startCycleTriggers: subscribes through core-api, runs a startup cycle, and a delivered event runs one more promptly', async () => {
  const cycles = [];
  const subs = [];
  const t = await startCycleTriggers({
    runCycle: async (reason) => { cycles.push(reason); },
    config: e2eConfig({ events: { debounceMs: 300 } }),
    baseUrl: 'http://core-api:3012',
    tokenFor: () => 'tok',
    fetchImpl: async (url, init) => { subs.push({ url, body: JSON.parse(init.body) }); return { ok: true, status: 200 }; },
  });
  try {
    assert.deepEqual(cycles, ['startup']);
    assert.equal(subs.length, 1);
    assert.equal(subs[0].url, 'http://core-api:3012/api/events/subscriptions');
    const base = `http://127.0.0.1:${t.port}`;
    const started = Date.now();
    const post = (type) => fetch(`${base}/events`, { method: 'POST', body: JSON.stringify({ type }) });
    await Promise.all([...Array(5).fill('board:status-changed'), 'deploy:done'].map(post));
    while (cycles.length < 2 && Date.now() - started < 2000) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(cycles, ['startup', 'board:status-changed'], 'a burst of 5 relevant events ran one cycle; the irrelevant one none');
    assert.ok(Date.now() - started < 2000, 'within seconds');
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(cycles.length, 2);
  } finally {
    await t.stop();
  }
  await t.stopped;
});

test('startCycleTriggers: a failed subscribe never stops cycles; it retries with backoff', async () => {
  const cycles = [];
  const logs = [];
  let attempts = 0;
  const t = await startCycleTriggers({
    runCycle: async (reason) => { cycles.push(reason); },
    config: e2eConfig(),
    baseUrl: 'http://core-api:3012',
    fetchImpl: async () => { attempts += 1; return { ok: attempts > 1, status: attempts > 1 ? 200 : 503 }; },
    log: (e, f) => logs.push({ e, ...f }),
    subscribeRetryMs: 20,
  });
  try {
    const until = Date.now() + 2000;
    while (!logs.some((l) => l.e === 'events_subscribed') && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
    assert.ok(logs.some((l) => l.e === 'events_subscribe_failed'));
    assert.ok(logs.some((l) => l.e === 'events_subscribed'));
    assert.deepEqual(cycles, ['startup']);
  } finally {
    await t.stop();
  }
});

test('startCycleTriggers: sweep off still serves events', async () => {
  const cycles = [];
  const t = await startCycleTriggers({
    runCycle: async (reason) => { cycles.push(reason); },
    config: e2eConfig({ sweep: { enabled: false } }),
    baseUrl: 'http://core-api:3012',
    fetchImpl: async () => ({ ok: true, status: 200 }),
  });
  try {
    assert.deepEqual(t.scheduler.state().nextAt, null, 'no sweep armed');
    await fetch(`http://127.0.0.1:${t.port}/events`, { method: 'POST', body: JSON.stringify({ type: 'github:pr-merged' }) });
    const until = Date.now() + 2000;
    while (cycles.length < 2 && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(cycles, ['startup', 'github:pr-merged']);
  } finally {
    await t.stop();
  }
});

test('startCycleTriggers: events off subscribes nothing and opens no port; the sweep still runs', async () => {
  let fetched = 0;
  const t = await startCycleTriggers({
    runCycle: async () => {},
    config: e2eConfig({ events: { enabled: false } }),
    baseUrl: 'http://core-api:3012',
    fetchImpl: async () => { fetched += 1; return { ok: true, status: 200 }; },
  });
  try {
    assert.equal(t.server, null);
    assert.equal(t.port, null);
    assert.equal(fetched, 0);
    assert.equal(t.scheduler.state().nextReason, 'sweep');
  } finally {
    await t.stop();
  }
});
