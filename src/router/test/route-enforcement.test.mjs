// Route enforcement (auriga#282): Auriga asks Heimdall (through core-api, via
// the backlog adapter's selectRoute) before it picks the agent, and obeys the
// verdict per ROUTE_ENFORCEMENT. The pure helpers are unit-tested first; the
// loop cases then drive the REAL cycle() against mock adapters with two agents
// bound to two Heimdall lanes (premium and standard).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cycle } from '../auriga-router.mjs';
import * as realCfg from '../lib/config.mjs';
import { PLANNING_AGENT, selectAssignments } from '../lib/core.mjs';
import { advisoryRouteForPlan, interpretVerdict, routeRequest } from '../lib/route-enforcement.mjs';
import { isDecisionReason } from '../lib/decisions.mjs';
import { createLogSink } from './support/mock-mca.mjs';
import { linkedOpenPrs } from './support/linked-pr.mjs';

const NOOP_SLEEP = async () => {};
const P = 'route-project';
const PREMIUM = 'lane-premium';
const STANDARD = 'lane-standard';

const AGENTS = {
  'dev-premium': { id: 'agent-dev-premium', runtime: 'rt-p', maxInflight: 50, heimdall_lane: PREMIUM },
  'dev-standard': { id: 'agent-dev-standard', runtime: 'rt-s', maxInflight: 50, heimdall_lane: STANDARD },
  'dev-unbound': { id: 'agent-dev-unbound', runtime: 'rt-u', maxInflight: 50 },
  [PLANNING_AGENT]: { id: 'agent-planner', runtime: 'rt-plan', maxInflight: 50, heimdall_lane: PREMIUM },
  reviewer: { id: 'agent-reviewer', runtime: 'rt-review', maxInflight: 50, heimdall_lane: STANDARD },
};
const NAME_BY_ID = Object.fromEntries(Object.entries(AGENTS).map(([n, a]) => [a.id, n]));

function makeCfg({ mode = 'enforced', pinned = 'fallback', lane = ['dev-standard', 'dev-premium'], caps = {}, agents = AGENTS } = {}) {
  return {
    ...realCfg,
    ROUTE_ENFORCEMENT: mode,
    ROUTE_UNAVAILABLE_PINNED: pinned,
    AGENTS: agents,
    AGENT_LANES: {},
    PROJECT_IDS: [P],
    PROJECT_NAMES: { [P]: 'Route' },
    PROJECT_LANE: { [P]: lane },
    PROJECT_ROUTE: {},
    DEFAULT_LANE: lane,
    HIVE_LANE: lane,
    REVIEW_LANE: ['reviewer'],
    FORMER_REVIEW_AGENT_IDS: [],
    TREE_AGENT_ATTACHMENTS: {},
    RUNTIME_CAP: {},
    CAPS: {
      ...realCfg.CAPS,
      perCyclePerAgent: 10, perCycleTotal: 10, perCycleReview: 10, perCycleCascade: 10, assignedIdlePerCycle: 10,
      ...caps,
    },
  };
}

let seq = 1;
function makeIssue(overrides = {}) {
  const n = seq++;
  return {
    id: `route-id-${n}`, identifier: `RTE-${n}`, number: n, title: `route story ${n}`, description: '',
    labels: [], status: 'todo', assignee_id: null, parent_issue_id: 'fake-parent', project_id: P,
    created_at: new Date().toISOString(), metadata: {},
    ...overrides,
  };
}

// `verdictFor(identifier, opts)` answers selectRoute; a thrown error is
// Heimdall/core-api unreachable.
function createAdapters(issues, verdictFor) {
  const board = issues.map((i) => ({ ...i, metadata: { ...i.metadata } }));
  const runs = {};
  const calls = { selectRoute: [], assign: [], bindRoute: [], metadata: [] };
  const find = (identifier) => board.find((i) => i.identifier === identifier);
  const addRun = (identifier) => {
    runs[identifier] = [...(runs[identifier] || []), { status: 'in_progress', created_at: new Date().toISOString() }];
  };
  const backlog = {
    listAllProjectIds: () => [],
    listAllIssues: (projectIds) => board.filter((i) => projectIds.includes(i.project_id)),
    getIssueRuns: (identifier) => runs[identifier] || [],
    getIssuePullRequests: linkedOpenPrs,
    setIssueStatus: (identifier, status) => { const i = find(identifier); if (i) i.status = status; },
    commentOnIssue: () => {},
    setIssueMetadata: (identifier, md) => {
      calls.metadata.push({ identifier, md });
      const i = find(identifier); if (i) i.metadata = { ...i.metadata, ...md };
    },
  };
  const spawn = {
    selectRoute: (identifier, taskType, executedLane, opts) => {
      calls.selectRoute.push({ identifier, taskType, executedLane, opts });
      return verdictFor(identifier, opts);
    },
    bindRoute: (...args) => { calls.bindRoute.push(args); return true; },
    assignIssue: (identifier, agent, ...rest) => {
      calls.assign.push({ identifier, agent, rest });
      const i = find(identifier); if (i) i.assignee_id = AGENTS[agent]?.id ?? null; addRun(identifier);
    },
    rerunIssue: (identifier) => { if (!NAME_BY_ID[find(identifier)?.assignee_id]) return; addRun(identifier); },
    unassignIssue: (identifier) => { const i = find(identifier); if (i) i.assignee_id = null; },
    describeLanes: () => ({}),
  };
  return { backlog, spawn, calls, board, find };
}

async function run(issues, verdictFor, cfgOpts = {}) {
  const cfg = makeCfg(cfgOpts);
  const a = createAdapters(issues, verdictFor);
  const log = createLogSink();
  await cycle({
    backlog: a.backlog, spawn: a.spawn, cfg, log, sleep: NOOP_SLEEP, tenantId: 'test-tenant',
    loadTopology: () => ({ parent: null, children: [] }), loadExternalConfig: () => ({}),
  });
  return { ...a, log, decision: (id) => log.byEvent('decision').find((d) => d.identifier === id) };
}

const route = (lane, extra = {}) => ({ decision_id: `dec-${lane}`, verdict: 'route', chosen_lane: lane, tier: lane === PREMIUM ? 'premium' : 'standard', ...extra });
const downgrade = () => ({ decision_id: 'dec-dg', verdict: 'downgrade', chosen_lane: STANDARD, downgrade_reason: 'premium lanes exhausted', class_policy: { tier_served: 'standard' } });
const queue = () => ({ decision_id: 'dec-q', verdict: 'queue', chosen_lane: null, retry_after: 600, resets_at: new Date(Date.now() + 3_600_000).toISOString(), class_policy: { tier_served: null } });
const unreachable = () => { throw new Error('core-api /api/route/select: connect ECONNREFUSED'); };

// ---- pure helpers ----------------------------------------------------------

test('routeRequest: v2 fields from the classification, lanes of bound candidates, unbound listed', () => {
  const cfg = makeCfg();
  const { request, unbound } = routeRequest(
    { work_class: 'incident', priority: 'p0', tier_pin: 'premium' },
    ['dev-premium', 'dev-standard', 'dev-unbound'], cfg, { queuedSince: '2026-12-31T00:00:00Z', attempt: 2 },
  );
  assert.deepEqual(request, {
    candidateLanes: [PREMIUM, STANDARD], workClass: 'incident', priority: 'p0', tierPin: 'premium',
    queuedSince: '2026-12-31T00:00:00Z', attempt: 2,
  });
  assert.deepEqual(unbound, ['dev-unbound']);
  // Nothing set: no undefined keys sent.
  assert.deepEqual(routeRequest({}, ['dev-unbound'], cfg).request, { candidateLanes: [] });
  assert.deepEqual(routeRequest(null, [], cfg, { attempt: -1 }).request, { candidateLanes: [] });
});

test('interpretVerdict: every verdict maps to restrict, skip or fallback', () => {
  assert.deepEqual(interpretVerdict(route(PREMIUM)), { action: 'restrict', lane: PREMIUM, reason: null, verdict: 'route' });
  assert.deepEqual(interpretVerdict(downgrade()), { action: 'restrict', lane: STANDARD, reason: 'premium_downgrade', verdict: 'downgrade' });
  assert.deepEqual(interpretVerdict(queue()), { action: 'skip', reason: 'premium_queued', verdict: 'queue' });
  // no_route / error: today's pick unless pinned work and ROUTE_UNAVAILABLE_PINNED=skip.
  for (const r of [{ verdict: 'no_route' }, null, 'garbage', { verdict: 'route', chosen_lane: null }]) {
    assert.equal(interpretVerdict(r).action, 'fallback', JSON.stringify(r));
    assert.equal(interpretVerdict(r, { pinned: true }).action, 'fallback', 'pinned + fallback mode');
    assert.equal(interpretVerdict(r, { pinned: false, unavailablePinned: 'skip' }).action, 'fallback', 'unpinned + skip mode');
    assert.deepEqual(
      { ...interpretVerdict(r, { pinned: true, unavailablePinned: 'skip' }), verdict: undefined },
      { action: 'skip', reason: 'route_unavailable', verdict: undefined },
    );
  }
  assert.equal(interpretVerdict(null).verdict, 'error');
});

test('advisoryRouteForPlan: only a class-policy queue is filtered out', () => {
  assert.equal(advisoryRouteForPlan(queue()), null);
  const legacyQueue = { verdict: 'queue', resets_at: '2026-12-31T12:00:00Z' };
  assert.equal(advisoryRouteForPlan(legacyQueue), legacyQueue);
  const r = route(PREMIUM);
  assert.equal(advisoryRouteForPlan(r), r);
  assert.equal(advisoryRouteForPlan(null), null);
});

test('new decision reasons are in the documented enum', () => {
  for (const r of ['premium_queued', 'premium_downgrade', 'route_unavailable', 'route_lane_no_agent']) {
    assert.ok(isDecisionReason(r), r);
  }
});

// ---- selectAssignments with a routeGate -----------------------------------

function gateFrom(byId, pinned = new Set()) {
  return (issue) => ({ route: byId[issue.identifier] ?? null, asked: true, classification: { pinned: pinned.has(issue.identifier) } });
}

test('selectAssignments: no routeGate leaves the pick exactly as today', () => {
  const cfg = makeCfg();
  const issues = [makeIssue(), makeIssue()];
  const a = selectAssignments(issues, cfg, []);
  const b = selectAssignments(issues, cfg, [], { routeGate: undefined });
  const strip = (xs) => xs.map(({ assignmentFingerprint: _f, ...x }) => x);
  assert.deepEqual(strip(a), strip(b));
  assert.deepEqual(a.routeSkips, []);
  assert.ok(a.every((p) => !p.route));
});

test('selectAssignments: route to the premium lane picks the premium agent; the rest are marked not_route_lane', () => {
  const cfg = makeCfg();
  const i = makeIssue();
  const [p] = selectAssignments([i], cfg, [], { routeGate: gateFrom({ [i.identifier]: route(PREMIUM) }) });
  assert.equal(p.agent, 'dev-premium');
  assert.equal(p.route.lane, PREMIUM);
  const std = p.candidates.find((c) => c.agent === 'dev-standard');
  assert.equal(std.skip, 'not_route_lane');
  assert.equal(p.candidates.find((c) => c.agent === 'dev-premium').selected, true);
});

test('selectAssignments: a queued p0 takes no slot, so the p2 behind it is dispatched', () => {
  const cfg = makeCfg({ caps: { perCycleTotal: 1 } });
  const p0 = makeIssue({ labels: ['p0'] });
  const p2 = makeIssue();
  const picks = selectAssignments([p0, p2], cfg, [], { routeGate: gateFrom({ [p0.identifier]: queue(), [p2.identifier]: route(STANDARD) }) });
  assert.deepEqual(picks.map((p) => [p.identifier, p.agent]), [[p2.identifier, 'dev-standard']]);
  assert.deepEqual(picks.routeSkips.map((s) => [s.identifier, s.reason]), [[p0.identifier, 'premium_queued']]);
});

test('selectAssignments: a downgrade assigns the standard agent with reason premium_downgrade', () => {
  const cfg = makeCfg();
  const i = makeIssue();
  const [p] = selectAssignments([i], cfg, [], { routeGate: gateFrom({ [i.identifier]: downgrade() }) });
  assert.equal(p.agent, 'dev-standard');
  assert.equal(p.decisionReason, 'premium_downgrade');
});

test('selectAssignments: a lane no eligible agent is bound to skips with route_lane_no_agent', () => {
  const cfg = makeCfg();
  const i = makeIssue();
  const picks = selectAssignments([i], cfg, [], { routeGate: gateFrom({ [i.identifier]: route('lane-nobody') }) });
  assert.equal(picks.length, 0);
  assert.equal(picks.routeSkips[0].reason, 'route_lane_no_agent');
});

test('selectAssignments: no_route on pinned work — skip mode skips, fallback mode keeps today\'s pick', () => {
  const i = makeIssue();
  const gate = gateFrom({ [i.identifier]: { verdict: 'no_route' } }, new Set([i.identifier]));
  const skipped = selectAssignments([i], makeCfg({ pinned: 'skip' }), [], { routeGate: gate });
  assert.equal(skipped.length, 0);
  assert.equal(skipped.routeSkips[0].reason, 'route_unavailable');
  const today = selectAssignments([i], makeCfg(), [])[0];
  const fallback = selectAssignments([i], makeCfg({ pinned: 'fallback' }), [], { routeGate: gate })[0];
  assert.equal(fallback.agent, today.agent);
  assert.equal(fallback.decisionReason, today.decisionReason);
});

// ---- the loop: cycle() with a mocked adapter -------------------------------

test('loop (enforced): a p0 goes to the premium agent and the verdict is bound to the run', async () => {
  const i = makeIssue({ labels: ['p0'] });
  const r = await run([i], (_id, opts) => (opts.priority === 'p0' ? route(PREMIUM) : route(STANDARD)));
  assert.equal(r.calls.selectRoute.length, 1, 'asked once, before the pick');
  const ask = r.calls.selectRoute[0].opts;
  assert.equal(ask.priority, 'p0');
  assert.equal(ask.workClass, 'build');
  assert.deepEqual([...ask.candidateLanes].sort(), [PREMIUM, STANDARD]);
  assert.deepEqual(r.calls.assign.map((c) => c.agent), ['dev-premium']);
  assert.equal(r.calls.bindRoute.length, 1);
  const d = r.decision(i.identifier);
  assert.equal(d.action, 'assign');
  assert.equal(d.agent, 'dev-premium');
  assert.equal(d.priority, 'p0');
  assert.equal(d.route_enforcement, 'enforced');
  assert.equal(d.chosen_lane, PREMIUM);
  assert.equal(d.route_agreement, true);
});

test('loop (enforced): a queued p0 is skipped with premium_queued, its queue state is recorded, and the p2 gets the slot', async () => {
  const p0 = makeIssue({ labels: ['p0'] });
  const p2 = makeIssue();
  const r = await run([p0, p2], (id) => (id === p0.identifier ? queue() : route(STANDARD)), { caps: { perCycleTotal: 1 } });
  assert.deepEqual(r.calls.assign.map((c) => c.identifier), [p2.identifier]);
  const d = r.decision(p0.identifier);
  assert.equal(d.action, 'skip');
  assert.equal(d.reason, 'premium_queued');
  assert.equal(d.route_verdict, 'queue');
  const q = r.find(p0.identifier).metadata;
  assert.ok(q.auriga_route_queued_since, 'queued_since recorded');
  assert.equal(Number(q.auriga_route_attempt), 1);
  assert.ok(r.log.byEvent('route_gate_skip').some((e) => e.identifier === p0.identifier));

  // Next cycle: the ask carries queued_since and attempt; a route then assigns and clears them.
  const since = q.auriga_route_queued_since;
  const log = createLogSink();
  r.find(p2.identifier).status = 'done';
  let next;
  r.spawn.selectRoute = (identifier, taskType, executedLane, opts) => { next = opts; r.calls.selectRoute.push({ identifier, opts }); return route(PREMIUM); };
  await cycle({ backlog: r.backlog, spawn: r.spawn, cfg: makeCfg({ caps: { perCycleTotal: 1 } }), log, sleep: NOOP_SLEEP, tenantId: 'test-tenant', loadTopology: () => ({ parent: null, children: [] }), loadExternalConfig: () => ({}) });
  assert.equal(next.queuedSince, since);
  assert.equal(next.attempt, 1);
  assert.equal(r.calls.assign.at(-1).agent, 'dev-premium');
  assert.equal(r.find(p0.identifier).metadata.auriga_route_queued_since, '');
  assert.equal(r.find(p0.identifier).metadata.auriga_route_attempt, '');
});

test('loop (enforced): a downgrade assigns the standard agent and the record says why', async () => {
  const i = makeIssue({ labels: ['p0'] });
  const r = await run([i], () => downgrade());
  assert.deepEqual(r.calls.assign.map((c) => c.agent), ['dev-standard']);
  const d = r.decision(i.identifier);
  assert.equal(d.reason, 'premium_downgrade');
  assert.equal(d.route_verdict, 'downgrade');
  assert.equal(d.tier_served, 'standard');
});

test('loop (enforced): Heimdall unreachable on pinned work with ROUTE_UNAVAILABLE_PINNED=skip skips', async () => {
  const i = makeIssue({ labels: ['incident'] });
  const r = await run([i], unreachable, { pinned: 'skip' });
  assert.equal(r.calls.assign.length, 0);
  const d = r.decision(i.identifier);
  assert.equal(d.action, 'skip');
  assert.equal(d.reason, 'route_unavailable');
  assert.equal(d.work_class, 'incident');
  assert.ok(r.log.byEvent('route_select_error').length >= 1);
});

test('loop (enforced): Heimdall unreachable on unpinned work keeps today\'s pick', async () => {
  const i = makeIssue();
  const today = await run([{ ...i }], unreachable, { mode: 'off' });
  const enforced = await run([{ ...i }], unreachable, { pinned: 'skip' });
  assert.deepEqual(enforced.calls.assign.map((c) => c.agent), today.calls.assign.map((c) => c.agent));
});

test('loop (enforced): agents with no Heimdall lane are left out of candidate_lanes and listed on the record', async () => {
  const i = makeIssue();
  const r = await run([i], () => route(STANDARD), { lane: ['dev-standard', 'dev-unbound'] });
  assert.deepEqual(r.calls.selectRoute[0].opts.candidateLanes, [STANDARD]);
  const d = r.decision(i.identifier);
  assert.deepEqual(d.unbound_agents, ['dev-unbound']);
  assert.equal(d.agent, 'dev-standard');
});

test('loop (advisory): Heimdall unreachable behaves like today', async () => {
  const i = makeIssue();
  const today = await run([{ ...i }], unreachable, { mode: 'off' });
  const advisory = await run([{ ...i }], unreachable, { mode: 'advisory' });
  assert.deepEqual(advisory.calls.assign, today.calls.assign);
  const d = advisory.decision(i.identifier);
  assert.equal(d.action, 'assign');
  assert.equal(d.reason, today.decision(i.identifier).reason);
  assert.equal(d.route_enforcement, 'advisory');
});

test('loop (advisory): the pick never changes, and a class-policy queue does not hold the ticket', async () => {
  const i = makeIssue({ labels: ['p0'] });
  const today = await run([{ ...i }], () => null, { mode: 'off' });
  const advisory = await run([{ ...i }], () => queue(), { mode: 'advisory' });
  assert.deepEqual(advisory.calls.assign.map((c) => c.agent), today.calls.assign.map((c) => c.agent));
  assert.equal(advisory.find(i.identifier).metadata.heimdall_queue_until, undefined, 'no hold recorded');
  assert.ok(advisory.log.byEvent('route_advisory_queue').length === 1);
  const ask = advisory.calls.selectRoute[0].opts;
  assert.equal(ask.priority, 'p0', 'advisory sends the v2 fields');
  assert.ok(Array.isArray(ask.candidateLanes));
});

test('loop (off): the request is today\'s exactly and the pick is unchanged', async () => {
  const i = makeIssue({ labels: ['p0'] });
  const r = await run([i], () => route(PREMIUM), { mode: 'off' });
  assert.equal(r.calls.selectRoute.length, 1);
  const { opts } = r.calls.selectRoute[0];
  for (const k of ['priority', 'tierPin', 'candidateLanes', 'queuedSince', 'attempt']) {
    assert.equal(Object.hasOwn(opts, k), false, `off sends no ${k}`);
  }
  assert.equal(opts.workClass, 'build');
  const d = r.decision(i.identifier);
  assert.equal(d.route_enforcement, 'off');
  // Today's pick is the lane's first agent, so the enforced p0 test above
  // landing on dev-premium is the verdict's doing.
  assert.deepEqual(r.calls.assign.map((c) => c.agent), ['dev-standard']);
});

test('loop (enforced): a dry run never asks Heimdall before the pick', async () => {
  const i = makeIssue();
  const cfg = makeCfg();
  const a = createAdapters([i], () => route(PREMIUM));
  const log = createLogSink();
  await cycle({ backlog: a.backlog, spawn: a.spawn, cfg, log, sleep: NOOP_SLEEP, dryRun: true, tenantId: 'test-tenant', loadTopology: () => ({ parent: null, children: [] }), loadExternalConfig: () => ({}) });
  assert.equal(a.calls.selectRoute.length, 0);
  assert.equal(a.calls.assign.length, 0);
});
