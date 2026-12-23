// PANT-3357: one owner per board for review dispatch and changes-requested
// hand-backs. Live on PANT, the autopilot sweep assigned auriga-review-gemini to
// PANT-2847 at 17:52:24 and Auriga assigned auriga-review at 17:52:25 (two
// reviewer runs); later Auriga handed the ticket to auriga-build-codex while the
// sweep was holding it for its sticky builder. With REVIEW_ROUTING_OWNER
// 'autopilot' Auriga leaves both to the sweep.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cycle } from '../auriga-router.mjs';
import * as cfg from '../lib/config.mjs';
import * as core from '../lib/core.mjs';
import { loadTenantConfigs } from '../lib/tenant-configs.mjs';
import { createLogSink } from './support/mock-mca.mjs';
import { linkedOpenPr } from './support/linked-pr.mjs';

const NOOP_SLEEP = async () => {};
const BUILDER_ID = cfg.AGENTS['auriga-dev'].id;
const REVIEWER_ID = cfg.AGENTS['auriga-review'].id;

function fixtureCfg(project, owner) {
  return {
    ...cfg,
    PROJECT_IDS: [...cfg.PROJECT_IDS, project],
    PROJECT_LANE: { ...cfg.PROJECT_LANE, [project]: ['auriga-dev'] },
    REVIEW_LANE: ['auriga-review'],
    CAPS: { ...cfg.CAPS, reviewMaxAttempts: 10, reviewFairnessMaxAttempts: 10, perCycleReview: 5 },
    ...(owner ? { REVIEW_ROUTING_OWNER: owner } : {}),
  };
}

let seq = 33570;
function makeIssue(overrides = {}) {
  const n = seq++;
  return {
    id: `apo-${n}`, identifier: `APO-${n}`, number: n, title: `story ${n}`, description: '',
    labels: ['not-a-seed'], status: 'todo', assignee_id: null, parent_issue_id: 'some-epic', metadata: {},
    ...overrides,
  };
}

// In-memory board, same shape as review-gate.test.mjs. `sweep` lets a test act
// as the autopilot sweep between Auriga cycles.
function board(issues, prs = {}) {
  const calls = { assign: [], rerun: [] };
  const runs = {};
  const find = (id) => issues.find((i) => i.identifier === id);
  const live = () => ({ status: 'in_progress', created_at: new Date().toISOString(), dispatched_at: new Date().toISOString() });
  const backlog = {
    listAllProjectIds: () => [],
    listAllIssues: (ids) => issues.filter((i) => ids.includes(i.project_id)),
    getIssueRuns: (id) => runs[id] || [],
    getIssuePullRequests: (id) => prs[id] || [],
    listIssueComments: () => [],
    setIssueStatus: (id, status) => { const i = find(id); if (i) i.status = status; },
    commentOnIssue: () => {},
    setIssueMetadata: (id, md) => { const i = find(id); if (i) i.metadata = { ...i.metadata, ...md }; },
  };
  const spawn = {
    assignIssue: (id, agent) => { calls.assign.push({ identifier: id, agent }); const i = find(id); if (i) i.assignee_id = cfg.AGENTS[agent]?.id; runs[id] = [...(runs[id] || []), live()]; },
    rerunIssue: (id) => { calls.rerun.push({ identifier: id }); runs[id] = [...(runs[id] || []), live()]; },
    unassignIssue: (id) => { const i = find(id); if (i) i.assignee_id = null; },
    describeLanes: () => ({}),
  };
  const sweep = (id, agent) => { const i = find(id); i.assignee_id = cfg.AGENTS[agent].id; i.metadata = { ...i.metadata, autopilot_routed: 'APO' }; runs[id] = [...(runs[id] || []), live()]; };
  return { backlog, spawn, calls, runs, sweep };
}

const run = (b, c) => cycle({ backlog: b.backlog, spawn: b.spawn, cfg: c, log: createLogSink(), sleep: NOOP_SLEEP });
const reviewAssigns = (b, id) => b.calls.assign.filter((a) => a.identifier === id && cfg.REVIEW_LANE.concat(['auriga-review']).includes(a.agent));

test('PANT-3357: on a sweep-owned board an in_review ticket gets exactly one reviewer run per cycle, the sweep\'s', async () => {
  const P = 'apo-review-proj';
  const c = fixtureCfg(P, 'autopilot');
  const story = makeIssue({ project_id: P, status: 'in_review', assignee_id: BUILDER_ID });
  const b = board([story], { [story.identifier]: [linkedOpenPr(story.identifier)] });

  // Same race as PANT-2847: Auriga's cycle runs on a snapshot from before the sweep's write...
  await run(b, c);
  // ...the sweep dispatches its reviewer...
  b.sweep(story.identifier, 'auriga-review');
  // ...and Auriga's next cycles see it.
  await run(b, c);
  await run(b, c);

  assert.equal(b.calls.assign.filter((a) => a.identifier === story.identifier).length, 0, 'Auriga never assigns the ticket');
  assert.equal(b.calls.rerun.filter((r) => r.identifier === story.identifier).length, 0, 'Auriga never re-runs it either');
  const live = b.runs[story.identifier].filter((r) => r.status === 'in_progress');
  assert.equal(live.length, 1, 'one reviewer run in total');
  assert.equal(story.assignee_id, REVIEWER_ID);
});

test('PANT-3357: without the switch Auriga still dispatches review (default owner is auriga)', async () => {
  const P = 'apo-default-proj';
  const story = makeIssue({ project_id: P, status: 'in_review', assignee_id: BUILDER_ID });
  const b = board([story], { [story.identifier]: [linkedOpenPr(story.identifier)] });
  await run(b, fixtureCfg(P));
  await run(b, fixtureCfg(P));
  assert.equal(reviewAssigns(b, story.identifier).length, 1, 'exactly one dispatch, no duplicate on the next cycle');
});

test('PANT-3357: a changes-requested ticket the sweep is holding for its sticky builder is not handed to another builder', async () => {
  const P = 'apo-handback-proj';
  const c = fixtureCfg(P, 'autopilot');
  const held = makeIssue({ project_id: P, status: 'todo', metadata: { autopilot_routed: 'APO' } });
  const fresh = makeIssue({ project_id: P, status: 'todo' });
  const b = board([held, fresh]);
  await run(b, c);
  await run(b, c);
  assert.equal(b.calls.assign.filter((a) => a.identifier === held.identifier).length, 0, 'held ticket waits for the sweep');
  assert.equal(b.calls.assign.filter((a) => a.identifier === fresh.identifier).length, 1, 'an unmarked todo still routes');
});

test('PANT-3357: selectReviewDispatch returns nothing on a sweep-owned board', () => {
  const P = 'apo-pure-proj';
  const i = makeIssue({ project_id: P, status: 'in_review', assignee_id: BUILDER_ID });
  assert.deepEqual(core.selectReviewDispatch([i], { [i.identifier]: [] }, fixtureCfg(P, 'autopilot'), {}, {}), []);
  assert.equal(core.reviewRoutedByAutopilot(fixtureCfg(P)), false);
  assert.equal(core.reviewRoutedByAutopilot(fixtureCfg(P, 'autopilot')), true);
});

test('PANT-3357: the autopilot_routed marker only counts on a sweep-owned board', () => {
  const P = 'apo-marker-proj';
  const marked = makeIssue({ project_id: P, metadata: { autopilot_routed: 'PANT' } });
  const blank = makeIssue({ project_id: P, metadata: { autopilot_routed: '' } });
  assert.equal(core.isAutopilotRouted(marked, fixtureCfg(P, 'autopilot')), true);
  assert.equal(core.isAutopilotRouted(blank, fixtureCfg(P, 'autopilot')), false);
  assert.equal(core.isAutopilotRouted(marked, fixtureCfg(P)), false, 'ignored when Auriga owns review');

  const picks = core.selectAssignments([marked], fixtureCfg(P, 'autopilot'), {}, {});
  assert.equal(picks.length, 0);
  assert.deepEqual(picks.candidateSkips, [{ identifier: marked.identifier, issueId: marked.id, reason: 'autopilot-routed' }]);
});

test('PANT-3357: a tenant board never inherits the base board\'s review owner', async () => {
  const fetchImpl = async () => ({ ok: true, json: async () => ({ tenants: [
    { tenant_id: 'other', config: { PROJECT_IDS: ['X'] } },
    { tenant_id: 'swept', config: { PROJECT_IDS: ['Y'], REVIEW_ROUTING_OWNER: 'autopilot' } },
  ] }) });
  const baseCfg = { ...cfg, REVIEW_ROUTING_OWNER: 'autopilot' };
  const [other, swept] = await loadTenantConfigs({ pantheonApiBaseUrl: 'http://x', baseCfg, fetchImpl });
  assert.equal(other.cfg.REVIEW_ROUTING_OWNER, 'auriga');
  assert.equal(swept.cfg.REVIEW_ROUTING_OWNER, 'autopilot');
});
