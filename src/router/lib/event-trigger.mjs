// Event-driven router cycles (PANT-2102; PANT-821 Q1 option B, same direction
// as PANT-805 Q1 / PANT-2060).
//
// Before: the daemon loop ran a full cycle, slept CAPS.cycleMs (75 s), and ran
// another, whether or not anything on the board had changed.
//
// Now a cycle runs only when:
//   - core-api pushes a bus event that can give the router work (see
//     isRouterTrigger): a board change, a task run ending, a PR merged, a lane
//     or worker change. Events are coalesced over CAPS.eventDebounceMs and a
//     cycle never starts closer than CAPS.eventMinGapMs to the previous one;
//   - the safety sweep fires: CAPS.sweepMs (10 min) after the last cycle ended.
//     It catches events the bus lost or sent while the router was down, and is
//     what drives assigned-idle recovery (CAPS.assignedIdleStaleMs) on a quiet
//     board. It is a declared timer (see TIMERS in lib/config.mjs and
//     docs/TIMERS.md) with an off switch: AURIGA_SWEEP_ENABLED=0. With it off,
//     event-driven cycles keep working;
//   - once at start.
// An event that arrives during a cycle queues exactly one follow-up cycle.
// Two cycles never run at once.
//
// Events reach the router through core-api, never by polling Multica or
// GitHub: at start (and again on every sweep, since re-posting the same
// consumerId replaces the subscription) it registers with
// POST /api/events/subscriptions, and core-api POSTs each matching envelope to
// the callback URL. Delivery is unsigned, so an event is only a hint: it starts
// a cycle, and the cycle reads the board from core-api as before. A flood of
// events costs at most one cycle per eventMinGapMs.
//
// Ported from pantheon-v2 bin/auriga-pilot-watch.mjs (PANT-2060), which drives
// `auriga-router.mjs --once` from outside the process. This module runs the
// same scheduler inside the daemon loop, so a plain `auriga-router.mjs` (no
// --once) is event-driven by itself. `--once` is unchanged.
//
// Env (read by triggerConfig):
//   AURIGA_EVENTS_ENABLED       "0" turns the event subscription off (sweep only)
//   AURIGA_EVENTS_PORT          callback port (default 8791)
//   AURIGA_EVENTS_CALLBACK_URL  URL core-api POSTs events to
//                               (default http://<hostname>:<port>/events)
//   AURIGA_EVENTS_CONSUMER_ID   subscription id (default auriga-router-<instance>)
//   AURIGA_EVENTS_DEBOUNCE_MS   coalescing window (default CAPS.eventDebounceMs)
//   AURIGA_EVENTS_MIN_GAP_MS    least time between two cycle starts (default CAPS.eventMinGapMs)
//   AURIGA_SWEEP_ENABLED        "0" turns the safety sweep off
//   AURIGA_SWEEP_SECONDS        sweep interval (default CAPS.sweepMs / 1000)

import { createServer } from 'node:http';
import { hostname } from 'node:os';

export const DEFAULT_EVENTS_PORT = 8791;
export const DEFAULT_SUBSCRIBE_RETRY_MS = 60_000;
export const OPERATOR_TOKEN_HEADER = 'x-pantheon-operator-token';
const MAX_BODY_BYTES = 256 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * What the router subscribes to. Board changes are its input; a task run
 * ending frees a slot or needs a rerun/verify; a merged PR can complete a
 * ticket and unblock its dependents; a lane or worker change can make a parked
 * ticket routable.
 */
export const ROUTER_EVENT_TYPES = Object.freeze([
  'board:ticket-created',
  'board:status-changed',
  'board:comment-added',
  'board:assignee-changed',
  'github:pr-merged',
  'agui:activity',
  'lane:*',
  'worker:*',
]);

const DIRECT_TYPES = new Set(ROUTER_EVENT_TYPES.filter((t) => !t.endsWith(':*') && t !== 'agui:activity'));
const RUN_END_STATES = new Set(['completed', 'failed']);

/** Whether a delivered bus event may give the router something to do. */
export function isRouterTrigger(event) {
  const type = typeof event?.type === 'string' ? event.type : '';
  if (DIRECT_TYPES.has(type)) return true;
  if (type === 'agui:activity') {
    const activity = event.payload?.event;
    return activity?.activityType === 'agent' && RUN_END_STATES.has(String(activity?.content?.state ?? ''));
  }
  return (type.startsWith('lane:') || type.startsWith('worker:')) && type.length > type.indexOf(':') + 1;
}

function positiveMs(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * The trigger settings from env + CAPS. Pure, so tests and the healthcheck can
 * read the same values the daemon uses.
 */
export function triggerConfig(env = process.env, caps = {}) {
  const rawPort = env.AURIGA_EVENTS_PORT;
  const port = rawPort && Number.isInteger(Number(rawPort)) && Number(rawPort) >= 0 ? Number(rawPort) : DEFAULT_EVENTS_PORT;
  const sweepDefaultMs = caps.sweepMs ?? 600_000;
  const instance = env.AURIGA_INSTANCE_ID || env.AURIGA_TENANT_ID || 'default';
  return {
    events: {
      enabled: env.AURIGA_EVENTS_ENABLED !== '0',
      port,
      callbackUrl: env.AURIGA_EVENTS_CALLBACK_URL || `http://${hostname()}:${port}/events`,
      consumerId: env.AURIGA_EVENTS_CONSUMER_ID || `auriga-router-${instance}`,
      debounceMs: positiveMs(env.AURIGA_EVENTS_DEBOUNCE_MS, caps.eventDebounceMs ?? 3000),
      minGapMs: positiveMs(env.AURIGA_EVENTS_MIN_GAP_MS, caps.eventMinGapMs ?? 10_000),
    },
    sweep: {
      enabled: env.AURIGA_SWEEP_ENABLED !== '0',
      intervalMs: positiveMs(Number(env.AURIGA_SWEEP_SECONDS) * 1000, sweepDefaultMs),
    },
  };
}

/**
 * Decides when a cycle runs. One timer at a time: the next cycle, whether a
 * debounced event cycle or the sweep. `runCycle(reason)` returns a promise; its
 * rejection is logged, never thrown. With `sweepEnabled: false` nothing is
 * armed after a cycle unless an event asked for one.
 */
export function createCycleScheduler({
  runCycle,
  sweepMs = 600_000,
  sweepEnabled = true,
  debounceMs = 3000,
  minGapMs = 10_000,
  onSweep = () => {},
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  log = () => {},
}) {
  let running = false;
  let pending = null; // reason of an event that asked for a cycle, not yet run
  let lastStart = Number.NEGATIVE_INFINITY;
  let timer = null;
  let timerAt = Infinity;
  let timerReason = null;
  let stopped = false;
  let cycles = 0;
  let coalesced = 0;
  let current = Promise.resolve();

  function disarm() {
    if (timer) clearTimer(timer);
    timer = null;
    timerAt = Infinity;
    timerReason = null;
  }

  function arm(at, reason) {
    disarm();
    timerAt = at;
    timerReason = reason;
    timer = setTimer(() => {
      timer = null;
      timerAt = Infinity;
      timerReason = null;
      if (reason === 'sweep') onSweep();
      fire(reason);
    }, Math.max(0, at - now()));
  }

  function eventCycleAt() {
    return Math.max(now() + debounceMs, lastStart + minGapMs);
  }

  function armNext() {
    if (stopped) return;
    if (pending) arm(eventCycleAt(), pending);
    else if (sweepEnabled) arm(now() + sweepMs, 'sweep');
    else disarm();
  }

  function fire(reason) {
    if (stopped || running) return current;
    running = true;
    const merged = coalesced;
    pending = null;
    coalesced = 0;
    lastStart = now();
    cycles += 1;
    log('cycle_trigger', { reason, cycle: cycles, ...(merged > 1 ? { coalesced_events: merged } : {}) });
    current = (async () => {
      try {
        await runCycle(reason);
      } catch (error) {
        log('cycle_trigger_error', { reason, error: error?.message ?? String(error) });
      } finally {
        running = false;
        armNext();
      }
    })();
    return current;
  }

  return {
    /** Runs the first cycle now; events and the sweep schedule the rest. */
    start() {
      return fire('startup');
    },
    /** An event asked for a cycle. */
    trigger(reason = 'event') {
      if (stopped) return;
      pending = pending ?? reason;
      coalesced += 1;
      if (running) return; // the cycle's end schedules the follow-up
      const at = eventCycleAt();
      if (at < timerAt) arm(at, pending);
    },
    /** Stops scheduling; resolves when a running cycle has finished. */
    stop() {
      stopped = true;
      disarm();
      return current;
    },
    state() {
      return {
        running,
        pending,
        cycles,
        sweep: { enabled: sweepEnabled, intervalMs: sweepMs },
        lastStart: Number.isFinite(lastStart) ? new Date(lastStart).toISOString() : null,
        nextAt: Number.isFinite(timerAt) ? new Date(timerAt).toISOString() : null,
        nextReason: timer ? timerReason : null,
      };
    },
  };
}

/** Registers (or replaces) the router's subscription. Throws on any non-2xx answer. */
export async function subscribeToEvents({ fetchImpl = fetch, baseUrl, token, consumerId, callbackUrl, eventTypes = ROUTER_EVENT_TYPES }) {
  const res = await fetchImpl(`${String(baseUrl).replace(/\/+$/, '')}/api/events/subscriptions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { [OPERATOR_TOKEN_HEADER]: token } : {}) },
    body: JSON.stringify({ consumerId, god: 'auriga', eventTypes: [...eventTypes], callbackUrl }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`POST /api/events/subscriptions answered ${res.status}`);
}

/** The callback server: POST /events (a bus envelope) and GET /healthz. */
export function createEventCallbackServer({ onEvent, state }) {
  return createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(state()));
      return;
    }
    if (req.method !== 'POST' || req.url !== '/events') {
      res.writeHead(404).end();
      return;
    }
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        res.writeHead(413).end();
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (res.writableEnded) return;
      let event;
      try {
        event = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        res.writeHead(400).end();
        return;
      }
      res.writeHead(204).end();
      try { onEvent(event); } catch { /* an event is only a hint */ }
    });
  });
}

/**
 * Wires scheduler + callback server + subscription and runs the first cycle.
 *
 * @param {{
 *   runCycle: (reason: string) => Promise<unknown>,
 *   config: ReturnType<typeof triggerConfig>,
 *   baseUrl: string,
 *   tokenFor?: () => string | null,
 *   fetchImpl?: typeof fetch,
 *   log?: (event: string, fields?: object) => void,
 *   subscribeRetryMs?: number,
 * }} opts
 * @returns {Promise<{ scheduler, server, port: number | null, stop: () => Promise<void>, stopped: Promise<void> }>}
 *   `stopped` resolves once stop() has finished (the daemon awaits it).
 */
export async function startCycleTriggers({
  runCycle,
  config,
  baseUrl,
  tokenFor = () => null,
  fetchImpl = fetch,
  log = () => {},
  subscribeRetryMs = DEFAULT_SUBSCRIBE_RETRY_MS,
}) {
  const { events, sweep } = config;
  let retryMs = subscribeRetryMs;
  let retryTimer = null;
  let subscribing = false;
  let server = null;
  let port = null;
  let resolveStopped;
  const stopped = new Promise((r) => { resolveStopped = r; });
  const retryCap = sweep.enabled ? sweep.intervalMs : 10 * 60 * 1000;

  async function ensureSubscribed() {
    if (!events.enabled || subscribing) return;
    subscribing = true;
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    try {
      await subscribeToEvents({ fetchImpl, baseUrl, token: tokenFor(), consumerId: events.consumerId, callbackUrl: events.callbackUrl });
      retryMs = subscribeRetryMs;
      log('events_subscribed', { consumerId: events.consumerId, callbackUrl: events.callbackUrl, eventTypes: ROUTER_EVENT_TYPES });
    } catch (error) {
      // Bounded retry with backoff; never exits the daemon (a restart would
      // re-run a startup cycle: the restart-storm class).
      log('events_subscribe_failed', { error: error?.message ?? String(error), retryInMs: retryMs });
      retryTimer = setTimeout(() => void ensureSubscribed(), retryMs);
      retryMs = Math.min(retryMs * 2, retryCap);
    } finally {
      subscribing = false;
    }
  }

  const scheduler = createCycleScheduler({
    runCycle,
    sweepMs: sweep.intervalMs,
    sweepEnabled: sweep.enabled,
    debounceMs: events.debounceMs,
    minGapMs: events.minGapMs,
    onSweep: () => void ensureSubscribed(),
    log,
  });

  if (events.enabled) {
    server = createEventCallbackServer({
      onEvent: (event) => {
        if (isRouterTrigger(event)) scheduler.trigger(String(event.type));
      },
      state: scheduler.state,
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(events.port, () => { server.off('error', reject); resolve(); });
    });
    port = server.address().port;
  }
  log('cycle_triggers', {
    events: events.enabled ? { port, callbackUrl: events.callbackUrl, debounceMs: events.debounceMs, minGapMs: events.minGapMs } : false,
    sweep: sweep.enabled ? { intervalMs: sweep.intervalMs } : false,
  });
  if (!events.enabled && !sweep.enabled) {
    log('cycle_triggers_none', { note: 'events and sweep are both off: only the startup cycle runs' });
  }

  async function stop() {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    if (server) await new Promise((r) => server.close(() => r()));
    await scheduler.stop();
    resolveStopped();
  }

  void ensureSubscribed();
  await scheduler.start();
  if (!events.enabled && !sweep.enabled) await stop();
  return { scheduler, server, port, stop, stopped };
}
