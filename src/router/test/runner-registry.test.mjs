// PANT-2963: the router resolves the planning agent and label-claimed runners
// from pantheon-v2's runner registry (GET /api/runners/registry), and keeps its
// hard-coded seed/planning routing when the registry can't be read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as core from '../lib/core.mjs';
import {
  FALLBACK_SEED_LABELS, PLANNING_AGENT, claimingRunner, isExplicitSeed, planningAgentFor, selectRunner, withRunnerRegistry,
} from '../lib/runner-registry.mjs';
import { isSeedByLabel } from '../lib/review-eligibility.mjs';
import { createPantheonV2L2BacklogAdapter } from '../lib/adapters/pantheon-v2-l2/index.mjs';
import { cycle } from '../auriga-router.mjs';
import * as liveCfg from '../lib/config.mjs';
import { createLogSink } from './support/mock-mca.mjs';

// The registry pantheon-v2 serves today (pantheon.gods.yaml `runners:`).
const LIVE_RUNNERS = [
  {
    id: 'minerva-planner', god: 'minerva', description: 'plans seeds', agent: 'minerva-dev',
    capabilities: ['plan'], ticket_kinds: ['seed'],
    match: { labels_any: ['idea', 'needs-plan', 'consus-idea'], labels_none: ['not-a-seed'] },
  },
  {
    id: 'change-applier', god: 'auriga', description: 'applies changes', agent: 'auriga-build',
    capabilities: ['apply-change'], ticket_kinds: ['change'], match: { labels_all: ['change'] },
  },
];

const BASE = {
  AGENTS: {
    'minerva-dev': { id: 'M', runtime: 'claude-planning', maxInflight: 3 },
    'planner-2': { id: 'P2', runtime: 'claude-planning', maxInflight: 3 },
    'auriga-build': { id: 'AB', runtime: 'claude', maxInflight: 2 },
    'auriga-dev': { id: 'A', runtime: 'codex', maxInflight: 3 },
  },
  RUNTIME_CAP: { claude: 2, codex: 4 },
  PROJECT_LANE: { AURIGA: ['auriga-dev'] },
  DEFAULT_LANE: ['auriga-dev'],
  HIVE_LANE: ['auriga-build'],
  PROJECT_IDS: ['AURIGA'],
  PROJECT_NAMES: { AURIGA: 'Auriga' },
  CAPS: { perCyclePerAgent: 2, perCycleTotal: 5, sweepMs: 1000, zombieStaleMs: 1, zombieMaxAttempts: 3, verifyDelayMs: 10, perCycleReview: 1 },
  HUMAN_NAMES: [],
};
const REG = withRunnerRegistry(BASE, LIVE_RUNNERS);

const todo = (id, extra = {}) =>
  ({ id, identifier: id, project_id: 'AURIGA', status: 'todo', assignee_id: null, title: 'work', labels: [], parent_issue_id: null, ...extra });
const pick = (issues, cfg) => Object.fromEntries(core.selectAssignments(issues, cfg, {}, {}).map((p) => [p.identifier, p]));

test('withRunnerRegistry: a null, empty or unusable read leaves cfg as is', () => {
  for (const r of [null, undefined, [], [{ id: 'x' }], [{ id: 'x', agent: 'a', match: {} }], 'nope']) {
    assert.equal(withRunnerRegistry(BASE, r), BASE);
  }
  assert.equal(REG.RUNNERS.length, 2);
  assert.equal(BASE.RUNNERS, undefined, 'input cfg untouched');
});

test('selectRunner: labels_all / labels_any / labels_none, then priority, then declaration order', () => {
  const cfg = withRunnerRegistry(BASE, [
    { id: 'low', agent: 'auriga-dev', match: { labels_all: ['x'] } },
    { id: 'high', agent: 'auriga-build', priority: 5, match: { labels_all: ['x', 'y'] } },
    { id: 'tie', agent: 'auriga-dev', match: { labels_any: ['x'] } },
    { id: 'none', agent: 'auriga-dev', priority: 9, match: { labels_all: ['x'], labels_none: ['z'] } },
  ]);
  assert.equal(selectRunner({ labels: ['x'] }, cfg).id, 'none');
  assert.equal(selectRunner({ labels: ['x', 'z'] }, cfg).id, 'low', 'labels_none excludes; equal priority keeps declaration order');
  assert.equal(selectRunner({ labels: [{ name: 'x' }, { name: 'y' }, { name: 'z' }] }, cfg).id, 'high', 'label objects work');
  assert.equal(selectRunner({ labels: ['y'] }, cfg), null);
  assert.equal(selectRunner({ labels: ['x'] }, BASE), null, 'no registry, no runner');
});

test('planning agent and seed labels come from the registry, with the hard-coded fallback', () => {
  assert.equal(planningAgentFor(BASE), PLANNING_AGENT);
  assert.equal(planningAgentFor(REG), 'minerva-dev');
  const swapped = withRunnerRegistry(BASE, [{ ...LIVE_RUNNERS[0], agent: 'planner-2', match: { labels_any: ['plan-me'] } }]);
  assert.equal(planningAgentFor(swapped), 'planner-2');
  assert.equal(isExplicitSeed({ labels: ['plan-me'] }, swapped), true);
  assert.equal(isExplicitSeed({ labels: ['idea'] }, swapped), false, 'the registry replaces the fallback labels');
  for (const l of FALLBACK_SEED_LABELS) {
    assert.equal(isSeedByLabel({ labels: [l] }, BASE), true, `fallback ${l}`);
    assert.equal(isSeedByLabel({ labels: [l] }, REG), true, `registry ${l}`);
    assert.equal(isSeedByLabel({ labels: [l, 'not-a-seed'] }, REG), false);
  }
  assert.equal(isSeedByLabel({ labels: ['idea', 'not-a-seed'] }, BASE), false);
});

test('a change-labeled top-level ticket is claimed by change-applier, not treated as a heuristic seed', () => {
  const change = todo('C1', { labels: ['change'] });
  assert.equal(core.isSeed(change, [change], BASE), true, 'without the registry the heuristic still applies');
  assert.equal(core.isSeed(change, [change], REG), false);
  assert.equal(claimingRunner(change, REG).id, 'change-applier');
  const plain = todo('P1');
  assert.equal(core.isSeed(plain, [plain], REG), true, 'unlabeled top-level+childless stays a seed');
});

test('selectAssignments: seeds go to the registry planner, change tickets to change-applier, others to the project lane', () => {
  const issues = [
    todo('SEED', { labels: ['idea'] }),
    todo('HEUR'),
    todo('CHG', { labels: ['change'] }),
    todo('KID', { parent_issue_id: 'EPIC' }),
  ];
  const swapped = withRunnerRegistry(BASE, [{ ...LIVE_RUNNERS[0], agent: 'planner-2' }, LIVE_RUNNERS[1]]);
  const picks = pick(issues, swapped);
  assert.equal(picks.SEED.agent, 'planner-2');
  assert.equal(picks.SEED.decisionReason, 'seed_planning');
  assert.equal(picks.HEUR.agent, 'planner-2', 'heuristic seeds use the best-ranked seed runner');
  assert.equal(picks.CHG.agent, 'auriga-build');
  assert.equal(picks.CHG.decisionReason, 'registry_runner');
  assert.equal(picks.KID.agent, 'auriga-dev');
  assert.equal(picks.KID.decisionReason, 'project_lane');
});

test('selectAssignments: with no registry the routing is the hard-coded one', () => {
  const picks = pick([todo('SEED', { labels: ['idea'] }), todo('CHG', { labels: ['change'], parent_issue_id: 'EPIC' })], BASE);
  assert.equal(picks.SEED.agent, PLANNING_AGENT);
  assert.equal(picks.CHG.agent, 'auriga-dev');
  assert.equal(picks.CHG.decisionReason, 'project_lane');
});

test('a runner whose agent the tenant lacks is ignored', () => {
  const cfg = withRunnerRegistry(BASE, [{ id: 'elsewhere', agent: 'not-here', ticket_kinds: ['change'], match: { labels_all: ['change'] } }]);
  const picks = pick([todo('CHG', { labels: ['change'], parent_issue_id: 'EPIC' })], cfg);
  assert.equal(picks.CHG.agent, 'auriga-dev');
  assert.equal(picks.CHG.decisionReason, 'project_lane');
});

const noToken = { tokenFor: () => null };
test('the adapter reads GET /api/runners/registry and answers null when it cannot', () => {
  const urls = [];
  const ok = createPantheonV2L2BacklogAdapter({
    exec: (_bin, args) => { urls.push(args.find((a) => a.includes('/api/'))); return `${JSON.stringify({ runners: LIVE_RUNNERS })}\n200`; },
    baseUrl: 'http://core-api.test', operatorToken: noToken,
  });
  assert.deepEqual(ok.listRunners(), LIVE_RUNNERS);
  assert.match(urls[0], /\/api\/runners\/registry$/);
  const malformed = createPantheonV2L2BacklogAdapter({ exec: () => `${JSON.stringify({ error: 'x' })}\n200`, baseUrl: 'http://core-api.test', operatorToken: noToken });
  assert.equal(malformed.listRunners(), null);
  const write = process.stderr.write;
  process.stderr.write = () => true;
  try {
    const failing = createPantheonV2L2BacklogAdapter({ exec: () => { throw new Error('connection refused'); }, baseUrl: 'http://core-api.test', operatorToken: noToken });
    assert.equal(failing.listRunners(), null);
  } finally { process.stderr.write = write; }
});

// ---- whole cycle -------------------------------------------------------------
const NOOP_SLEEP = async () => {};
const FIXTURE_PROJECT = 'fixture-runner-registry-project';
const fixtureCfg = {
  ...liveCfg,
  PROJECT_IDS: [...liveCfg.PROJECT_IDS, FIXTURE_PROJECT],
  PROJECT_LANE: { ...liveCfg.PROJECT_LANE, [FIXTURE_PROJECT]: ['consus-dev'] },
  AGENT_LANES: {},
};

function cycleAdapters(board, readRunners) {
  const assigned = [];
  const runs = {};
  const backlog = {
    listAllProjectIds: () => [],
    listAllIssues: (ids) => board.filter((i) => ids.includes(i.project_id)),
    getIssueRuns: (id) => runs[id] || [],
    getIssuePullRequests: () => [],
    setIssueStatus: () => {}, commentOnIssue: () => {}, setIssueMetadata: () => {},
    listRunners: readRunners,
  };
  const spawn = {
    assignIssue: (id, agentName) => {
      assigned.push({ identifier: id, agentName });
      board.find((i) => i.identifier === id).assignee_id = fixtureCfg.AGENTS[agentName].id;
      runs[id] = [{ status: 'in_progress', created_at: new Date().toISOString(), dispatched_at: new Date().toISOString() }];
    },
    rerunIssue: () => {}, unassignIssue: () => {}, describeLanes: () => ({}),
  };
  return { backlog, spawn, assigned };
}

test('cycle: a top-level change ticket goes to change-applier; an unreadable registry falls back and logs once', async () => {
  const board = () => [{ ...todo('PAN-9101', { labels: ['change'] }), project_id: FIXTURE_PROJECT }];
  const withReg = cycleAdapters(board(), () => LIVE_RUNNERS);
  await cycle({ backlog: withReg.backlog, spawn: withReg.spawn, cfg: fixtureCfg, log: createLogSink(), sleep: NOOP_SLEEP, laneMapLogState: {} });
  assert.deepEqual(withReg.assigned.map((a) => a.agentName), ['auriga-build']);

  const logState = {};
  const log = createLogSink();
  for (let i = 0; i < 2; i++) {
    const down = cycleAdapters(board(), () => null);
    await cycle({ backlog: down.backlog, spawn: down.spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP, laneMapLogState: logState });
    assert.deepEqual(down.assigned.map((a) => a.agentName), [PLANNING_AGENT], 'the heuristic seed goes to the hard-coded planner');
  }
  assert.equal(log.byEvent('runner_registry_fallback').length, 1);
});

test('cycle: a non-empty registry with no usable descriptor falls back and says so', async () => {
  const log = createLogSink();
  const bad = cycleAdapters([{ ...todo('PAN-9102'), project_id: FIXTURE_PROJECT }], () => [{ id: 'no-agent', match: { labels_all: ['x'] } }]);
  await cycle({ backlog: bad.backlog, spawn: bad.spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP, laneMapLogState: {} });
  assert.deepEqual(bad.assigned.map((a) => a.agentName), [PLANNING_AGENT]);
  const [fallback] = log.byEvent('runner_registry_fallback');
  assert.equal(fallback.error, 'no usable runner descriptors');
});
