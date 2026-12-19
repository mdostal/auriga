// PANT-1603 (pantheon-v2#527): an agent archived in Multica leaves dispatch even
// though config still lists it. withAgentRoster() marks it unavailable with a
// `multica:` reason; the next agent in the lane list gets the work; a todo still
// assigned to it is unassigned and re-routed; an unreadable roster changes nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cycle } from '../auriga-router.mjs';
import * as cfg from '../lib/config.mjs';
import { withAgentRoster } from '../lib/lane-state.mjs';
import { agentIdSet, chooseAgentForProject, laneUnavailable } from '../lib/core.mjs';
import { createPantheonV2L2BacklogAdapter } from '../lib/adapters/pantheon-v2-l2/index.mjs';
import { createLogSink } from './support/mock-mca.mjs';

const unit = {
  AGENTS: { a: { id: 'id-a', runtime: 'r1', maxInflight: 5 }, b: { id: 'id-b', runtime: 'r2', maxInflight: 5 } },
  PROJECT_LANE: { p: ['a', 'b'] }, RUNTIME_CAP: {},
};
const projected = { perAgent: {}, perRuntime: {}, perAgentCycle: {} };
const choose = (c) => chooseAgentForProject('p', c, {}, {}, projected);

test('an agent Multica archived (matched by ID) is skipped with a multica: reason', () => {
  const c = withAgentRoster(unit, [{ id: 'id-a', name: 'a', archived: true }, { id: 'id-b', name: 'b', archived: false }]);
  assert.equal(choose(c), 'b');
  assert.equal(c.AGENTS.a.available, false);
  assert.match(c.AGENTS.a.availabilityReason, /^multica:a:agent archived/);
  assert.ok(laneUnavailable(c.AGENTS.a), 'existing work moves off it like a dead lane');
  assert.deepEqual(c.archivedAgents, ['a']);
  assert.deepEqual([...agentIdSet(c.AGENTS)], ['id-b'], 'no longer router-managed');
  assert.equal(unit.AGENTS.a.available, undefined, 'input cfg untouched');
});

test('an ID roster never matches by name; a name roster needs every same-name entry archived', () => {
  // Another workspace's archived agent with the same name, different ID: still eligible.
  assert.equal(withAgentRoster(unit, [{ id: 'other', name: 'a', archived: true }]).AGENTS.a.available, undefined);
  // No IDs in the roster: name match, only when no live entry shares the name.
  assert.equal(withAgentRoster(unit, [{ name: 'a', archived: true }]).AGENTS.a.available, false);
  assert.equal(withAgentRoster(unit, [{ name: 'a', archived: true }, { name: 'a', archived: false }]).AGENTS.a.available, undefined);
});

test('an unreadable or empty roster changes nothing', () => {
  for (const roster of [null, undefined, []]) {
    const c = withAgentRoster(unit, roster);
    assert.equal(choose(c), 'a');
    assert.deepEqual(c.archivedAgents, []);
  }
});

const noToken = { tokenFor: () => null };
test('the adapter reads GET /api/substrate/roster and answers null when it cannot', () => {
  const urls = [];
  const execOk = (_bin, args) => {
    urls.push(args.find((a) => a.includes('/api/')));
    return `${JSON.stringify({ agents: [{ id: 'x', name: 'x', archived: true }], reachable: true })}\n200`;
  };
  const ok = createPantheonV2L2BacklogAdapter({ exec: execOk, baseUrl: 'http://core-api.test', operatorToken: noToken });
  assert.deepEqual(ok.listAgents(), [{ id: 'x', name: 'x', archived: true }]);
  assert.match(urls[0], /\/api\/substrate\/roster/);
  const unreachable = createPantheonV2L2BacklogAdapter({ exec: () => `${JSON.stringify({ agents: [], reachable: false })}\n200`, baseUrl: 'http://core-api.test', operatorToken: noToken });
  assert.equal(unreachable.listAgents(), null);
  const write = process.stderr.write;
  process.stderr.write = () => true;
  try {
    const failing = createPantheonV2L2BacklogAdapter({ exec: () => { throw new Error('connection refused'); }, baseUrl: 'http://core-api.test', operatorToken: noToken });
    assert.equal(failing.listAgents(), null);
  } finally { process.stderr.write = write; }
});

// ---- whole cycle -------------------------------------------------------------
const NOOP_SLEEP = async () => {};
const FIXTURE_PROJECT = 'fixture-roster-project';
const fixtureCfg = {
  ...cfg,
  PROJECT_IDS: [...cfg.PROJECT_IDS, FIXTURE_PROJECT],
  PROJECT_LANE: { ...cfg.PROJECT_LANE, [FIXTURE_PROJECT]: ['consus-dev', 'auriga-build'] },
  AGENT_LANES: {},
};
let seq = 7000;
const issue = (o = {}) => ({
  id: `id-${seq}`, identifier: `PAN-${seq++}`, title: 't', description: '', labels: [], status: 'todo',
  assignee_id: null, parent_issue_id: 'fake-parent', project_id: FIXTURE_PROJECT, metadata: {}, ...o,
});

function adapters(board, roster) {
  const calls = { assign: [], unassign: [] };
  const runs = {};
  const find = (id) => board.find((i) => i.identifier === id);
  const backlog = {
    listAllProjectIds: () => [],
    listAllIssues: (ids) => board.filter((i) => ids.includes(i.project_id)),
    getIssueRuns: (id) => runs[id] || [],
    getIssuePullRequests: () => [],
    setIssueStatus: () => {}, commentOnIssue: () => {}, setIssueMetadata: () => {},
    listAgents: () => roster,
  };
  const spawn = {
    assignIssue: (id, agentName) => {
      calls.assign.push({ identifier: id, agentName });
      find(id).assignee_id = fixtureCfg.AGENTS[agentName].id;
      runs[id] = [{ status: 'in_progress', created_at: new Date().toISOString(), dispatched_at: new Date().toISOString() }];
    },
    rerunIssue: () => {},
    unassignIssue: (id) => { calls.unassign.push({ identifier: id }); find(id).assignee_id = null; },
    describeLanes: () => ({}),
  };
  return { backlog, spawn, calls };
}

test('cycle: work goes to the next agent in the lane list, the decision record says why', async () => {
  const story = issue();
  const archivedId = fixtureCfg.AGENTS['consus-dev'].id;
  const { backlog, spawn, calls } = adapters([story], [{ id: archivedId, name: 'consus-dev', archived: true }]);
  const log = createLogSink();
  await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP });

  assert.deepEqual(calls.assign.map((a) => a.agentName), ['auriga-build']);
  const [d] = log.byEvent('decision').filter((r) => r.identifier === story.identifier);
  const skipped = d.candidates.find((c) => c.agent === 'consus-dev');
  assert.match(skipped.skip, /^multica:consus-dev:agent archived/);
  assert.deepEqual(log.byEvent('scan')[0].agentsArchived, ['consus-dev']);
});

test('cycle: a todo still assigned to the archived agent is unassigned so it can be re-routed', async () => {
  const archivedId = fixtureCfg.AGENTS['consus-dev'].id;
  const stuck = issue({ assignee_id: archivedId, assignee_type: 'agent' });
  const { backlog, spawn, calls } = adapters([stuck], [{ id: archivedId, name: 'consus-dev', archived: true }]);
  await cycle({ backlog, spawn, cfg: fixtureCfg, log: createLogSink(), sleep: NOOP_SLEEP });
  assert.deepEqual(calls.unassign.map((u) => u.identifier), [stuck.identifier]);
});

test('cycle: an unreadable roster leaves the configured lane as is', async () => {
  const story = issue();
  const { backlog, spawn, calls } = adapters([story], null);
  await cycle({ backlog, spawn, cfg: fixtureCfg, log: createLogSink(), sleep: NOOP_SLEEP });
  assert.deepEqual(calls.assign.map((a) => a.agentName), ['consus-dev']);
});
