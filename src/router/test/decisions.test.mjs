// Decision records (PANT-816): every cycle() pass emits one `decision` event
// per routing choice in the documented schema (lib/decisions.mjs, README
// "Decision records"), a dry-run cycle emits the same decisions, and guarded
// skips are rate-limited per issue. Drives the REAL cycle() through stub
// adapters over a synthetic cfg, like dispatch-guard-matrix.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cycle } from '../auriga-router.mjs';
import * as realCfg from '../lib/config.mjs';
import { PLANNING_AGENT, chooseAgentForProject, chooseReviewAgent } from '../lib/core.mjs';
import {
  DECISION_ACTIONS, DECISION_PASSES, DECISION_SCHEMA_VERSION, ROUTE_VERDICTS, buildDecision, classificationFields,
  createSkipLimiter, isDecisionReason, reasonCode, routeFields,
} from '../lib/decisions.mjs';
import { createLogSink } from './support/mock-mca.mjs';
import { linkedOpenPrs } from './support/linked-pr.mjs';

const NOOP_SLEEP = async () => {};
const P = 'dec-project';
const P_CHILD = 'dec-child-routed';

const AGENTS = {
  'build-a': { id: 'agent-build-a', runtime: 'rt-a', maxInflight: 50 },
  'build-b': { id: 'agent-build-b', runtime: 'rt-b', maxInflight: 50 },
  [PLANNING_AGENT]: { id: 'agent-planner', runtime: 'rt-plan', maxInflight: 50 },
  reviewer: { id: 'agent-reviewer', runtime: 'rt-review', maxInflight: 50 },
};
const NAME_BY_ID = Object.fromEntries(Object.entries(AGENTS).map(([n, a]) => [a.id, n]));

function makeCfg({ agents = AGENTS, lane = ['build-a', 'build-b'], caps = {} } = {}) {
  return {
    ...realCfg,
    AGENTS: agents,
    PROJECT_IDS: [P, P_CHILD],
    PROJECT_NAMES: { [P]: 'Decisions', [P_CHILD]: 'Child Routed' },
    PROJECT_LANE: { [P]: lane },
    PROJECT_ROUTE: { [P_CHILD]: { kind: 'child', childId: 'kid' } },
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

const TOPOLOGY = {
  parent: { id: 'mom', baseUrl: 'http://parent.test', projectId: 'parent-project' },
  children: [{ id: 'kid', baseUrl: 'http://child.test', projectId: 'child-project' }],
};

let seq = 1;
function makeIssue(overrides = {}) {
  const n = seq++;
  return {
    id: `dec-id-${n}`, identifier: `DEC-${n}`, number: n, title: `decision story ${n}`, description: '',
    labels: [], status: 'todo', assignee_id: null, parent_issue_id: 'fake-parent', project_id: P,
    created_at: new Date().toISOString(), metadata: {},
    ...overrides,
  };
}
const hourAgo = () => new Date(Date.now() - 60 * 60 * 1000).toISOString();
const staleFailedRun = () => [{ status: 'failed', created_at: hourAgo() }];

// One scenario per pass shape. `pass`/`action`/`reason` are what its subject's
// decision record must say.
const SCENARIOS = {
  build: {
    expect: { pass: 'build', action: 'assign', reason: 'project_lane' },
    make: () => { const s = makeIssue(); return { issues: [s], runs: {}, subject: s.identifier }; },
  },
  'build-seed': {
    expect: { pass: 'build', action: 'assign', reason: 'seed_planning', agent: PLANNING_AGENT },
    make: () => { const s = makeIssue({ labels: ['idea'] }); return { issues: [s], runs: {}, subject: s.identifier }; },
  },
  cascade: {
    expect: { pass: 'cascade', action: 'assign', reason: 'project_lane' },
    make: () => {
      const dep = makeIssue({ status: 'done' });
      const s = makeIssue({ status: 'blocked', metadata: { depends_on: dep.id } });
      return { issues: [s, dep], runs: {}, subject: s.identifier };
    },
  },
  'review-dispatch': {
    expect: { pass: 'review', action: 'assign', agent: 'reviewer' },
    make: () => { const s = makeIssue({ status: 'in_review' }); return { issues: [s], runs: {}, subject: s.identifier }; },
  },
  'review-rerun': {
    expect: { pass: 'review', action: 'rerun', agent: 'reviewer' },
    make: () => {
      const s = makeIssue({ status: 'in_review', assignee_id: AGENTS.reviewer.id });
      return { issues: [s], runs: { [s.identifier]: staleFailedRun() }, subject: s.identifier };
    },
  },
  'zombie-rerun': {
    expect: { pass: 'zombie', action: 'rerun', reason: 'existing_assignee', agent: 'build-a' },
    make: () => {
      const s = makeIssue({ status: 'in_progress', assignee_id: AGENTS['build-a'].id });
      return { issues: [s], runs: { [s.identifier]: staleFailedRun() }, subject: s.identifier };
    },
  },
  'zombie-assign': {
    expect: { pass: 'zombie', action: 'assign', reason: 'project_lane' },
    make: () => {
      const s = makeIssue({ status: 'in_progress' });
      return { issues: [s], runs: { [s.identifier]: staleFailedRun() }, subject: s.identifier };
    },
  },
  'assigned-idle': {
    expect: { pass: 'assigned_idle', action: 'rerun', reason: 'existing_assignee', agent: 'build-a' },
    make: () => {
      const s = makeIssue({ status: 'todo', assignee_id: AGENTS['build-a'].id, created_at: hourAgo() });
      return { issues: [s], runs: {}, subject: s.identifier };
    },
  },
  'hand-up': {
    // No local route: the lane's only agent is offline.
    cfg: () => makeCfg({ agents: { ...AGENTS, 'build-a': { ...AGENTS['build-a'], available: false } }, lane: ['build-a'] }),
    expect: { pass: 'hand_up', action: 'create_remote', reason: 'no_local_route', agent: null },
    make: () => { const s = makeIssue({ labels: ['hand-up'] }); return { issues: [s], runs: {}, subject: s.identifier }; },
  },
  'hand-down': {
    expect: { pass: 'hand_down', action: 'create_remote', reason: 'project_route_child', agent: null },
    make: () => { const s = makeIssue({ project_id: P_CHILD }); return { issues: [s], runs: {}, subject: s.identifier }; },
  },
};

function createAdapters(issues, runs) {
  const board = issues.map((i) => ({ ...i, metadata: { ...i.metadata } }));
  const runsBy = Object.fromEntries(Object.entries(runs).map(([k, v]) => [k, [...v]]));
  const find = (identifier) => board.find((i) => i.identifier === identifier);
  const addRun = (identifier) => {
    runsBy[identifier] = [...(runsBy[identifier] || []), { status: 'in_progress', created_at: new Date().toISOString() }];
  };
  const backlog = {
    listAllProjectIds: () => [],
    listAllIssues: (projectIds) => board.filter((i) => projectIds.includes(i.project_id)),
    getIssueRuns: (identifier) => runsBy[identifier] || [],
    getIssuePullRequests: linkedOpenPrs,
    setIssueStatus: (identifier, status) => { const i = find(identifier); if (i) i.status = status; },
    commentOnIssue: () => {},
    setIssueMetadata: (identifier, md) => { const i = find(identifier); if (i) i.metadata = { ...i.metadata, ...md }; },
  };
  const spawn = {
    assignIssue: (identifier, agent) => { const i = find(identifier); if (i) i.assignee_id = AGENTS[agent]?.id ?? null; addRun(identifier); },
    rerunIssue: (identifier) => { if (!NAME_BY_ID[find(identifier)?.assignee_id]) return; addRun(identifier); },
    unassignIssue: (identifier) => { const i = find(identifier); if (i) i.assignee_id = null; },
    describeLanes: () => ({}),
  };
  return { backlog, spawn };
}

async function runCycle(scenario, { cfg = makeCfg(), dryRun = false, skipLimiter, initialBlockedRuntimes } = {}) {
  const { backlog, spawn } = createAdapters(scenario.issues, scenario.runs);
  const log = createLogSink();
  await cycle({
    backlog, spawn, cfg, log, sleep: NOOP_SLEEP, dryRun, noZombie: false, skipLimiter, initialBlockedRuntimes, tenantId: 'test-tenant',
    loadTopology: () => TOPOLOGY, loadExternalConfig: () => ({}),
    createRemoteBacklog: () => ({ createIssue: () => ({ identifier: 'REMOTE-1' }) }),
  });
  return log;
}

const decisionsFor = (log, identifier) => log.byEvent('decision').filter((d) => d.identifier === identifier);

const REQUIRED_FIELDS = [
  'schema', 'ts', 'tenant_id', 'instance_id', 'identifier', 'pass', 'action', 'agent', 'runtime', 'lane',
  'reason', 'candidates', 'caps', 'dry_run', 'error',
  // schema 2 (PANT-2965)
  'work_class', 'priority', 'classification_source',
  'route_decision_id', 'route_verdict', 'chosen_lane', 'tier_served', 'route_agreement',
];
const ROUTE_KEYS = ['route_decision_id', 'route_verdict', 'chosen_lane', 'tier_served', 'route_agreement'];

function assertWellFormed(d) {
  for (const f of REQUIRED_FIELDS) assert.ok(Object.hasOwn(d, f), `decision is missing ${f}: ${JSON.stringify(d)}`);
  assert.equal(d.schema, DECISION_SCHEMA_VERSION);
  assert.ok(!Number.isNaN(Date.parse(d.ts)), `ts is not ISO: ${d.ts}`);
  assert.equal(d.tenant_id, 'test-tenant');
  assert.ok(DECISION_PASSES.includes(d.pass), `unknown pass ${d.pass}`);
  assert.ok(DECISION_ACTIONS.includes(d.action), `unknown action ${d.action}`);
  assert.ok(isDecisionReason(d.reason), `reason ${d.reason} is not in the documented enum`);
  assert.ok(Array.isArray(d.candidates));
  assert.equal(typeof d.caps, 'object');
  assert.equal(typeof d.dry_run, 'boolean');
  assert.ok(d.route_verdict === null || ROUTE_VERDICTS.includes(d.route_verdict), `unknown route_verdict ${d.route_verdict}`);
  assert.ok(d.route_agreement === null || typeof d.route_agreement === 'boolean');
}

// ---- every pass -------------------------------------------------------------

for (const [name, sc] of Object.entries(SCENARIOS)) {
  test(`decision: ${name} emits one well-formed decision for its subject`, async () => {
    const s = sc.make();
    const log = await runCycle(s, { cfg: sc.cfg ? sc.cfg() : makeCfg() });
    const ds = decisionsFor(log, s.subject).filter((d) => d.action !== 'skip');
    assert.equal(ds.length, 1, `${name}: expected one decision, got ${JSON.stringify(log.byEvent('decision'))}`);
    const [d] = ds;
    assertWellFormed(d);
    assert.equal(d.dry_run, false);
    assert.equal(d.error, null);
    for (const [k, v] of Object.entries(sc.expect)) assert.equal(d[k], v, `${name}: ${k}`);
    if (d.agent) {
      assert.equal(d.runtime, AGENTS[d.agent].runtime);
      assert.ok(d.candidates.some((c) => c.agent === d.agent && c.selected), `${name}: chosen agent not among candidates`);
    }
  });
}

test('decision: review reason names the squad tier', async () => {
  const s = SCENARIOS['review-dispatch'].make();
  const log = await runCycle(s);
  const [d] = decisionsFor(log, s.subject);
  assert.match(d.reason, /^review_tier_(full|light|backend|standard)$/);
});

test('decision: candidates list the rejected lane agents with their skip reason', async () => {
  const s = SCENARIOS.build.make();
  const cfg = makeCfg({ agents: { ...AGENTS, 'build-a': { ...AGENTS['build-a'], available: false } } });
  const log = await runCycle(s, { cfg });
  const [d] = decisionsFor(log, s.subject);
  assert.equal(d.agent, 'build-b');
  assert.deepEqual(d.candidates, [
    { agent: 'build-a', runtime: 'rt-a', selected: false, skip: 'agent_offline' },
    { agent: 'build-b', runtime: 'rt-b', selected: true },
  ]);
});

test('decision: caps carry headroom as it was before the dispatch', async () => {
  const s = SCENARIOS.build.make();
  const cfg = makeCfg({ lane: ['build-a'] });
  cfg.RUNTIME_CAP = { 'rt-a': 3 };
  const log = await runCycle(s, { cfg });
  const [d] = decisionsFor(log, s.subject);
  assert.deepEqual(d.caps, {
    agent_inflight: 0, agent_queued: 0, agent_max_inflight: 50, agent_cycle_assigns: 0, per_cycle_per_agent: 10,
    runtime_inflight: 0, runtime_queued: 0, runtime_cap: 3, assigned: 0, max_assign: null,
  });
});

// PANT-1158 (auriga#266): an assigned todo with a queued run is the runtime's until
// it finishes; it holds a slot and the record shows it.
const queuedRun = () => [{ status: 'queued', created_at: new Date().toISOString() }];
function queuedScenario(nQueued) {
  const queued = Array.from({ length: nQueued }, () => makeIssue({ assignee_id: AGENTS['build-a'].id }));
  const fresh = makeIssue();
  return {
    issues: [...queued, fresh],
    runs: Object.fromEntries(queued.map((i) => [i.identifier, queuedRun()])),
    subject: fresh.identifier,
  };
}

test('decision: a queued-but-not-started task holds its runtime slot (PANT-1158)', async () => {
  const s = queuedScenario(2);
  const cfg = makeCfg({ lane: ['build-a'] });
  cfg.RUNTIME_CAP = { 'rt-a': 2 };
  const log = await runCycle(s, { cfg });
  assert.deepEqual(decisionsFor(log, s.subject).filter((d) => d.action !== 'skip'), []);
  const [scan] = log.byEvent('scan');
  assert.deepEqual(scan.queuedHeld['build-a'], 2);
  assert.deepEqual(scan.runtimeInflight['rt-a'], 2);
});

test('decision: a queued-but-not-started task holds its agent slot (PANT-1158)', async () => {
  const s = queuedScenario(2);
  const cfg = makeCfg({ agents: { ...AGENTS, 'build-a': { ...AGENTS['build-a'], maxInflight: 2 } }, lane: ['build-a'] });
  const log = await runCycle(s, { cfg });
  assert.deepEqual(decisionsFor(log, s.subject).filter((d) => d.action !== 'skip'), []);
});

test('decision: caps carry the queued count beside inflight (PANT-1158)', async () => {
  const s = queuedScenario(2);
  const cfg = makeCfg({ lane: ['build-a'] });
  cfg.RUNTIME_CAP = { 'rt-a': 3 };
  const log = await runCycle(s, { cfg });
  const [d] = decisionsFor(log, s.subject);
  assert.equal(d.action, 'assign');
  assert.equal(d.agent, 'build-a');
  assert.deepEqual(d.caps, {
    agent_inflight: 0, agent_queued: 2, agent_max_inflight: 50, agent_cycle_assigns: 0, per_cycle_per_agent: 10,
    runtime_inflight: 0, runtime_queued: 2, runtime_cap: 3, assigned: 0, max_assign: null,
  });
});

test('decision: an assigned todo with no run (dead-zone) holds no slot (PANT-1158)', async () => {
  const dead = makeIssue({ assignee_id: AGENTS['build-a'].id });
  const fresh = makeIssue();
  const cfg = makeCfg({ lane: ['build-a'] });
  cfg.RUNTIME_CAP = { 'rt-a': 1 };
  const log = await runCycle({ issues: [dead, fresh], runs: {}, subject: fresh.identifier }, { cfg });
  const [d] = decisionsFor(log, fresh.identifier);
  assert.equal(d.action, 'assign');
  assert.equal(d.caps.agent_queued, 0);
});

// The acceptance invariant: however many cycles run, the queue a runtime holds
// never outgrows its cap, so one provider limit can fail at most RUNTIME_CAP
// queued dispatches. Each assign enqueues a run that never starts.
test('decision: queue depth stays within RUNTIME_CAP across cycles (PANT-1158)', async () => {
  const issues = Array.from({ length: 8 }, () => makeIssue());
  const { backlog, spawn } = createAdapters(issues, {});
  const runs = {};
  backlog.getIssueRuns = (identifier) => runs[identifier] || [];
  spawn.assignIssue = (identifier, agent) => {
    issues.find((i) => i.identifier === identifier).assignee_id = AGENTS[agent].id;
    runs[identifier] = queuedRun();
  };
  backlog.listAllIssues = () => issues;
  const cfg = makeCfg({ lane: ['build-a'] });
  cfg.RUNTIME_CAP = { 'rt-a': 2 };
  for (let n = 0; n < 4; n++) {
    await cycle({ backlog, spawn, cfg, log: createLogSink(), sleep: NOOP_SLEEP, loadTopology: () => TOPOLOGY, loadExternalConfig: () => ({}) });
  }
  assert.equal(Object.keys(runs).length, 2);
});

test('decision: a failed dispatch records its error', async () => {
  const s = SCENARIOS.build.make();
  const { backlog, spawn } = createAdapters(s.issues, s.runs);
  spawn.assignIssue = () => { throw new Error('multica: rate limited (429)'); };
  const log = createLogSink();
  await cycle({ backlog, spawn, cfg: makeCfg(), log, sleep: NOOP_SLEEP, loadTopology: () => TOPOLOGY, loadExternalConfig: () => ({}) });
  const [d] = decisionsFor(log, s.subject);
  assert.equal(d.action, 'assign');
  assert.match(d.error, /429/);
});

// ---- schema 2: classification + route verdict (PANT-2965) -------------------

// Each agent bound to Heimdall lane `lane-<agent>` (AGENT_LANES -> AGENTS[*].laneId).
const routedCfg = () => ({
  ...makeCfg({ lane: ['build-a'] }),
  AGENT_LANES: Object.fromEntries(Object.keys(AGENTS).map((n) => [n, `lane-${n}`])),
});

// A build assign with the spawn adapter answering selectRoute() with `route`
// (a function of the call, or a value; a throw is a facade error).
async function runRouted(route, { cfg = routedCfg(), scenario = SCENARIOS.build.make() } = {}) {
  const { backlog, spawn } = createAdapters(scenario.issues, scenario.runs);
  const calls = [];
  spawn.selectRoute = (...args) => { calls.push(args); return typeof route === 'function' ? route(...args) : route; };
  const log = createLogSink();
  await cycle({ backlog, spawn, cfg, log, sleep: NOOP_SLEEP, tenantId: 'test-tenant', loadTopology: () => TOPOLOGY, loadExternalConfig: () => ({}) });
  const [d] = decisionsFor(log, scenario.subject);
  return { d, calls, log };
}

test('schema 2: an assign records the route verdict, tier served and agreement', async () => {
  const { d, calls } = await runRouted({ verdict: 'route', decision_id: 'dec-1', chosen_lane: 'lane-build-a', tier: 'premium' });
  assert.equal(calls.length, 1);
  assertWellFormed(d);
  assert.equal(d.schema, 2);
  assert.equal(d.action, 'assign');
  assert.equal(d.error, null);
  assert.deepEqual(
    Object.fromEntries(ROUTE_KEYS.map((k) => [k, d[k]])),
    { route_decision_id: 'dec-1', route_verdict: 'route', chosen_lane: 'lane-build-a', tier_served: 'premium', route_agreement: true },
  );
  assert.equal(d.work_class, 'build');
  assert.equal(d.priority, null);
  assert.equal(d.classification_source, 'pass');
});

test('schema 2: advisory disagreement — Heimdall chose another lane, Auriga kept its pick', async () => {
  const { d } = await runRouted({ verdict: 'route', decision_id: 'dec-2', chosen_lane: 'lane-elsewhere', tier: 'premium' });
  assertWellFormed(d);
  assert.equal(d.agent, 'build-a');
  assert.equal(d.chosen_lane, 'lane-elsewhere');
  assert.equal(d.route_agreement, false);
});

test('schema 2: a downgrade record carries the downgraded tier', async () => {
  const { d } = await runRouted({ verdict: 'downgrade', decision_id: 'dec-3', chosen_lane: 'lane-build-a', tier_served: 'standard', tier: 'premium' });
  assertWellFormed(d);
  assert.equal(d.action, 'assign');
  assert.equal(d.route_verdict, 'downgrade');
  assert.equal(d.tier_served, 'standard');
  assert.equal(d.route_agreement, true);
});

test('schema 2: a queue verdict that holds the task records queue, no tier, agreement true', async () => {
  const resets = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const { d, log } = await runRouted({ verdict: 'queue', decision_id: 'dec-4', chosen_lane: 'lane-build-a', tier: 'premium', resets_at: resets });
  assert.equal(log.byEvent('dispatch_held').length, 1);
  assertWellFormed(d);
  assert.match(d.error, /held by heimdall queue/);
  assert.equal(d.route_verdict, 'queue');
  assert.equal(d.route_decision_id, 'dec-4');
  assert.equal(d.tier_served, null);
  assert.equal(d.route_agreement, true);
});

test('schema 2: a queue without a reset time dispatches anyway, agreement false', async () => {
  const { d } = await runRouted({ verdict: 'queue', decision_id: 'dec-5', chosen_lane: 'lane-build-a', resets_at: null });
  assertWellFormed(d);
  assert.equal(d.error, null);
  assert.equal(d.route_verdict, 'queue');
  assert.equal(d.tier_served, null);
  assert.equal(d.route_agreement, false);
});

test('schema 2: no answer from Heimdall is route_verdict error, the rest null', async () => {
  for (const route of [null, () => { throw new Error('facade down'); }]) {
    const { d } = await runRouted(route);
    assertWellFormed(d);
    assert.equal(d.action, 'assign');
    assert.equal(d.route_verdict, 'error');
    for (const k of ROUTE_KEYS.filter((x) => x !== 'route_verdict')) assert.equal(d[k], null, k);
  }
});

test('schema 2: a skip record carries the classification and null route fields', async () => {
  const s = SCENARIOS['zombie-rerun'].make();
  const log = await runCycle(s, { initialBlockedRuntimes: new Set(['rt-a']) });
  const [d] = decisionsFor(log, s.subject);
  assertWellFormed(d);
  assert.equal(d.action, 'skip');
  assert.equal(d.work_class, 'build');
  assert.equal(d.classification_source, 'pass');
  for (const k of ROUTE_KEYS) assert.equal(d[k], null, k);
});

test('schema 2: work_class follows the pass and agent (review, planning)', async () => {
  const review = SCENARIOS['review-dispatch'].make();
  const [r] = decisionsFor(await runCycle(review), review.subject);
  assert.equal(r.work_class, 'review');
  const seed = SCENARIOS['build-seed'].make();
  const [p] = decisionsFor(await runCycle(seed), seed.subject);
  assert.equal(p.work_class, 'planning');
});

test('routeFields: not asked is all null; a verdict-less answer is a route', () => {
  assert.deepEqual(routeFields(), {
    route_decision_id: null, route_verdict: null, chosen_lane: null, tier_served: null, route_agreement: null,
  });
  assert.deepEqual(routeFields({ asked: true, route: { lane_id: 'L', decision_id: 'd' }, executedLane: 'L' }), {
    route_decision_id: 'd', route_verdict: 'route', chosen_lane: 'L', tier_served: null, route_agreement: true,
  });
  assert.equal(routeFields({ asked: true, route: { verdict: 'no_route' }, executedLane: 'L' }).route_agreement, null);
  assert.equal(routeFields({ asked: true, route: { verdict: 'route', chosen_lane: 'L' }, executedLane: null }).route_agreement, null);
});

test('classificationFields: classifyWork()\'s shape, nulls when absent', () => {
  assert.deepEqual(classificationFields({ work_class: 'security', priority: 'p0', source: 'label' }),
    { work_class: 'security', priority: 'p0', classification_source: 'label' });
  assert.deepEqual(classificationFields(null), { work_class: null, priority: null, classification_source: null });
});

// ---- dry run ----------------------------------------------------------------

// Everything but the timestamp and the dry_run flag must match.
const comparable = ({ ts: _ts, dry_run: _dry, ...rest }) => rest;

for (const [name, sc] of Object.entries(SCENARIOS)) {
  test(`decision: dry-run ${name} emits the same decisions with dry_run: true`, async () => {
    const s = sc.make();
    const cfg = sc.cfg ? sc.cfg() : makeCfg();
    const live = await runCycle(s, { cfg });
    const dry = await runCycle(s, { cfg: sc.cfg ? sc.cfg() : makeCfg(), dryRun: true });
    const liveDs = live.byEvent('decision');
    const dryDs = dry.byEvent('decision');
    assert.ok(dryDs.length > 0, `${name}: dry run emitted no decisions`);
    assert.ok(dryDs.every((d) => d.dry_run === true), `${name}: a dry-run decision has dry_run false`);
    assert.ok(liveDs.every((d) => d.dry_run === false));
    assert.deepEqual(dryDs.map(comparable), liveDs.map(comparable), `${name}: dry-run decisions differ from live`);
  });
}

// ---- guarded skips ----------------------------------------------------------

test('decision: a guarded skip is recorded once per issue within the rate-limit window', async () => {
  // Zombie rerun onto a blocked runtime: dispatchEligible rejects it every cycle.
  const s = SCENARIOS['zombie-rerun'].make();
  const cfg = makeCfg({ caps: { decisionSkipWindowCycles: 3 } });
  const skipLimiter = createSkipLimiter();
  const perCycle = [];
  for (let i = 0; i < 5; i++) {
    const log = await runCycle(s, { cfg, skipLimiter, initialBlockedRuntimes: new Set(['rt-a']) });
    perCycle.push(decisionsFor(log, s.subject));
  }
  assert.deepEqual(perCycle.map((ds) => ds.length), [1, 0, 0, 1, 0],
    'one skip at cycle 1, then again once the 3-cycle window has passed');
  const [d] = perCycle[0];
  assertWellFormed(d);
  assert.equal(d.action, 'skip');
  assert.equal(d.pass, 'zombie');
  assert.equal(d.reason, 'assignee_runtime_blocked');
  assert.equal(d.agent, 'build-a');
});

test('decision: the skip window is per issue, not per pass or cycle', async () => {
  const a = SCENARIOS['zombie-rerun'].make();
  const b = SCENARIOS['zombie-rerun'].make();
  const log = await runCycle(
    { issues: [...a.issues, ...b.issues], runs: { ...a.runs, ...b.runs } },
    { initialBlockedRuntimes: new Set(['rt-a']) },
  );
  assert.equal(decisionsFor(log, a.subject).length, 1);
  assert.equal(decisionsFor(log, b.subject).length, 1);
});

test('decision: without a caller-kept limiter, skips are not suppressed across cycles', async () => {
  const s = SCENARIOS['zombie-rerun'].make();
  for (let i = 0; i < 2; i++) {
    const log = await runCycle(s, { initialBlockedRuntimes: new Set(['rt-a']) });
    assert.equal(decisionsFor(log, s.subject).length, 1);
  }
});

// ---- pure pieces ------------------------------------------------------------

test('buildDecision: every schema field present, reason normalised to the enum spelling', () => {
  const d = buildDecision({ identifier: 'X-1', pass: 'zombie-rerun', action: 'skip', reason: 'per-cycle-per-agent-cap' });
  for (const f of REQUIRED_FIELDS) assert.ok(Object.hasOwn(d, f), f);
  assert.equal(d.pass, 'zombie');
  assert.equal(d.reason, 'per_cycle_per_agent_cap');
  assert.equal(d.dry_run, false);
  assert.equal(d.error, null);
  assert.equal(d.schema, 2);
  for (const k of ROUTE_KEYS) assert.equal(d[k], null, k);
  assert.equal(d.work_class, null);
});

test('reasonCode: every dispatchEligible reason maps into the enum', () => {
  for (const r of ['max-assign', 'pass-cap', 'agent-parked', 'seed', 'runtime-blocked', 'assignee-runtime-blocked', 'per-cycle-per-agent-cap', 'no-capacity', 'no-lane-capacity', 'unknown-child', 'child-unreachable']) {
    assert.ok(isDecisionReason(reasonCode(r)), r);
  }
});

test('createSkipLimiter: allows once per window, per issue', () => {
  const l = createSkipLimiter({ windowCycles: 2 });
  l.tick();
  assert.equal(l.allow('A'), true);
  assert.equal(l.allow('A'), false);
  assert.equal(l.allow('B'), true);
  l.tick();
  assert.equal(l.allow('A'), false);
  l.tick();
  assert.equal(l.allow('A'), true);
});

test('chooseAgentForProject trace: lane reason and candidates, without changing the pick', () => {
  const cfg = makeCfg();
  const projected = { perAgent: {}, perRuntime: {}, perAgentCycle: { 'build-a': 10 } };
  const trace = {};
  const pick = chooseAgentForProject(P, cfg, {}, {}, projected, false, new Set(['rt-z']), 10, trace);
  assert.equal(pick, chooseAgentForProject(P, cfg, {}, {}, projected, false, new Set(['rt-z']), 10));
  assert.equal(pick, 'build-b');
  assert.equal(trace.reason, 'project_lane');
  assert.deepEqual(trace.candidates, [
    { agent: 'build-a', runtime: 'rt-a', selected: false, skip: 'per_cycle_per_agent_cap' },
    { agent: 'build-b', runtime: 'rt-b', selected: true },
  ]);
  const t2 = {};
  chooseAgentForProject('unlisted-project', cfg, {}, {}, { perAgent: {}, perRuntime: {} }, false, new Set(), Infinity, t2);
  assert.equal(t2.reason, 'default_lane');
});

test('chooseReviewAgent trace: blocked runtime is the rejected reviewer\'s skip reason', () => {
  const cfg = makeCfg();
  const trace = {};
  assert.equal(chooseReviewAgent(cfg, {}, {}, new Set(['rt-review']), {}, trace), null);
  assert.deepEqual(trace.candidates, [{ agent: 'reviewer', runtime: 'rt-review', selected: false, skip: 'runtime_blocked' }]);
});

// ---- PANT-1232: rescue rerun ---------------------------------------------------
// An assigned-idle ticket whose last run a provider limit interrupted is
// continued from that run (spawn.rescueRun) once the limit has passed. An
// adapter without rescueRun gets the plain rerun it got before.
async function runRescueCycle({ withRescue }) {
  const s = makeIssue({ status: 'todo', assignee_id: AGENTS['build-a'].id, created_at: hourAgo() });
  const runs = { [s.identifier]: [{ id: 'run-limit', agent_id: AGENTS['build-a'].id, status: 'failed', error: "You've hit your session limit", created_at: hourAgo(), started_at: hourAgo(), completed_at: hourAgo() }] };
  const { backlog, spawn } = createAdapters([s], runs);
  const calls = [];
  const rerunIssue = spawn.rerunIssue;
  spawn.rerunIssue = (identifier, opts) => { calls.push(['rerunIssue', identifier]); return rerunIssue(identifier, opts); };
  if (withRescue) spawn.rescueRun = (identifier, runId, opts) => { calls.push(['rescueRun', identifier, runId, opts?.branch ?? null]); };
  const log = createLogSink();
  await cycle({
    backlog, spawn, cfg: makeCfg(), log, sleep: NOOP_SLEEP, dryRun: false, noZombie: false, tenantId: 'test-tenant',
    loadTopology: () => TOPOLOGY, loadExternalConfig: () => ({}),
    createRemoteBacklog: () => ({ createIssue: () => ({ identifier: 'REMOTE-1' }) }),
  });
  return { s, calls, log };
}

test('PANT-1232: assigned-idle rescues the run a provider limit interrupted', async () => {
  const { s, calls, log } = await runRescueCycle({ withRescue: true });
  assert.deepEqual(calls, [['rescueRun', s.identifier, 'run-limit', null]]);
  assert.equal(log.byEvent('rescue_rerun').filter((e) => e.identifier === s.identifier).length, 1);
  const [d] = decisionsFor(log, s.subject ?? s.identifier).filter((x) => x.action !== 'skip');
  assert.equal(d.action, 'rerun');
});

test('PANT-1232: an adapter without rescueRun keeps the plain rerun', async () => {
  const { s, calls } = await runRescueCycle({ withRescue: false });
  assert.deepEqual(calls, [['rerunIssue', s.identifier]]);
});
