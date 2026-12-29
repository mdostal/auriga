// PANT-3987: per-project in-flight (WIP) limit. Pure tests on lib/project-wip.mjs,
// selectAssignments' use of it, the registry/tenant config plumbing, and a full
// router cycle showing a capped project gets nothing while another does, and that
// the disk hold still wins over an uncapped project.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as core from '../lib/core.mjs';
import * as cfg from '../lib/config.mjs';
import { cycle } from '../auriga-router.mjs';
import {
  projectWipLimit, computeProjectInflight, projectWipReason, PROJECT_WIP_SKIP_REASON,
} from '../lib/project-wip.mjs';
import { deriveProjectWipLimit } from '../lib/project-registry.mjs';
import { loadTenantConfigs } from '../lib/tenant-configs.mjs';
import { createLogSink } from './support/mock-mca.mjs';
import { linkedOpenPrs } from './support/linked-pr.mjs';

const NOW = Date.parse('2026-12-29T12:00:00Z');

const CFG = {
  AGENTS: { 'auriga-dev': { id: 'A', runtime: 'codex', maxInflight: 50 } },
  RUNTIME_CAP: { codex: 50 },
  PROJECT_LANE: { AURIGA: ['auriga-dev'], HEIMDALL: ['auriga-dev'] },
  DEFAULT_LANE: ['auriga-dev'],
  HIVE_LANE: [],
  REVIEW_LANE: [],
  PROJECT_IDS: ['AURIGA', 'HEIMDALL'],
  PROJECT_NAMES: { AURIGA: 'Auriga', HEIMDALL: 'Heimdall' },
  CAPS: { perCyclePerAgent: 50, perCycleTotal: 50 },
  HUMAN_NAMES: [],
};

let n = 0;
// A planned story (parent set, so not a seed).
const story = (project_id, extra = {}) => {
  n += 1;
  return {
    id: `u-${n}`, identifier: `T-${n}`, project_id, number: n, status: 'todo',
    assignee_id: null, title: 'work', parent_issue_id: 'EPIC', created_at: new Date(NOW - 3600e3).toISOString(), ...extra,
  };
};
const select = (issues, c, opts = {}) => core.selectAssignments(issues, c, {}, { now: NOW, ...opts });

test('projectWipLimit: unset or malformed is unlimited; numbers are floored; 0 is a real limit', () => {
  assert.equal(projectWipLimit('P', {}), null);
  assert.equal(projectWipLimit('P', { PROJECT_WIP_LIMIT: {} }), null);
  for (const bad of [null, undefined, '', -1, 'x', NaN, Infinity]) {
    assert.equal(projectWipLimit('P', { PROJECT_WIP_LIMIT: { P: bad } }), null, `bad=${String(bad)}`);
  }
  assert.equal(projectWipLimit('P', { PROJECT_WIP_LIMIT: { P: 0 } }), 0);
  assert.equal(projectWipLimit('P', { PROJECT_WIP_LIMIT: { P: 3 } }), 3);
  assert.equal(projectWipLimit('P', { PROJECT_WIP_LIMIT: { P: '2' } }), 2);
  assert.equal(projectWipLimit('P', { PROJECT_WIP_LIMIT: { P: 2.9 } }), 2);
});

test('computeProjectInflight: counts in_progress + in_review per project; skips waiting parents and other statuses', () => {
  const issues = [
    { id: 'a', project_id: 'P', status: 'in_progress' },
    { id: 'b', project_id: 'P', status: 'in_review' },
    { id: 'c', project_id: 'P', status: 'in progress' },
    { id: 'd', project_id: 'P', status: 'running' },
    { id: 'e', project_id: 'P', status: 'todo' },
    { id: 'f', project_id: 'P', status: 'done' },
    { id: 'g', project_id: 'P', status: 'blocked' },
    { id: 'h', project_id: 'Q', status: 'in_review' },
    // A parent waiting on an open child does not count; the child does.
    { id: 'parent', project_id: 'Q', status: 'in_progress' },
    { id: 'child', project_id: 'Q', status: 'in_progress', parent_issue_id: 'parent' },
    // A parent whose children are all done counts again.
    { id: 'p2', project_id: 'Q', status: 'in_review' },
    { id: 'c2', project_id: 'Q', status: 'done', parent_issue_id: 'p2' },
    { id: 'nop', status: 'in_progress' },
  ];
  assert.deepEqual(computeProjectInflight(issues), { P: 4, Q: 3 });
});

test('projectWipReason: blocks at the limit counting this cycle\'s projected dispatches', () => {
  const c = { PROJECT_WIP_LIMIT: { P: 2 } };
  assert.equal(projectWipReason('P', c, { P: 1 }, {}), null);
  assert.equal(projectWipReason('P', c, { P: 1 }, { P: 1 }), PROJECT_WIP_SKIP_REASON);
  assert.equal(projectWipReason('P', c, { P: 2 }, {}), PROJECT_WIP_SKIP_REASON);
  assert.equal(projectWipReason('Q', c, { Q: 99 }, {}), null, 'no entry = unlimited');
});

test('selectAssignments: a project at its cap gets no dispatch while another project does', () => {
  const issues = [
    story('AURIGA', { status: 'in_progress', assignee_id: 'A' }),
    story('AURIGA', { status: 'in_review', assignee_id: 'A' }),
    story('AURIGA'),
    story('AURIGA'),
    story('HEIMDALL'),
    story('HEIMDALL'),
  ];
  const capped = { ...CFG, PROJECT_WIP_LIMIT: { AURIGA: 2 } };
  const picks = select(issues, capped);
  const projects = picks.map((p) => issues.find((i) => i.identifier === p.identifier).project_id);
  assert.deepEqual([...new Set(projects)], ['HEIMDALL']);
  assert.equal(picks.length, 2);
  const wipSkips = picks.candidateSkips.filter((s) => s.reason === PROJECT_WIP_SKIP_REASON).map((s) => s.identifier);
  assert.deepEqual(wipSkips.sort(), [issues[2].identifier, issues[3].identifier].sort());
});

test('selectAssignments: dispatches in the same cycle count against the cap', () => {
  const issues = [story('AURIGA'), story('AURIGA'), story('AURIGA'), story('HEIMDALL')];
  const picks = select(issues, { ...CFG, PROJECT_WIP_LIMIT: { AURIGA: 1 } });
  const auriga = picks.filter((p) => issues.find((i) => i.identifier === p.identifier).project_id === 'AURIGA');
  assert.equal(auriga.length, 1);
  assert.equal(picks.length, 2, 'one AURIGA + the HEIMDALL story');
});

test('selectAssignments: priorProjectCycleAssigns (cascade dispatches) count against the cap', () => {
  const issues = [story('AURIGA'), story('HEIMDALL')];
  const picks = select(issues, { ...CFG, PROJECT_WIP_LIMIT: { AURIGA: 1 } }, { priorProjectCycleAssigns: { AURIGA: 1 } });
  assert.deepEqual(picks.map((p) => p.identifier), [issues[1].identifier]);
});

test('selectAssignments: limit 0 dispatches nothing new into the project, seeds included', () => {
  const seed = story('AURIGA', { parent_issue_id: null });
  const issues = [seed, story('AURIGA'), story('HEIMDALL')];
  const picks = select(issues, { ...CFG, PROJECT_WIP_LIMIT: { AURIGA: 0 } });
  assert.deepEqual(picks.map((p) => p.identifier), [issues[2].identifier]);
});

test('selectAssignments: no PROJECT_WIP_LIMIT = unlimited (default behaviour unchanged)', () => {
  const issues = [
    story('AURIGA', { status: 'in_progress', assignee_id: 'A' }),
    story('AURIGA', { status: 'in_review', assignee_id: 'A' }),
    story('AURIGA'), story('AURIGA'), story('HEIMDALL'),
  ];
  const withCap = select(issues, { ...CFG, PROJECT_WIP_LIMIT: {} });
  const without = select(issues, CFG);
  assert.equal(without.length, 3);
  assert.deepEqual(withCap.map((p) => p.identifier), without.map((p) => p.identifier));
  assert.equal(without.candidateSkips.filter((s) => s.reason === PROJECT_WIP_SKIP_REASON).length, 0);
});

test('deriveProjectWipLimit: reads wip_limit per project from projects.json, ignores bad values', () => {
  const data = {
    projects: [
      { id: 'p1', name: 'One', wip_limit: 3 },
      { id: 'p2', name: 'Two', wip_limit: 0 },
      { id: 'p3', name: 'Three' },
      { id: 'p4', name: 'Four', wip_limit: -2 },
      { id: 'p5', name: 'Five', wip_limit: 'lots' },
      { id: 'p6', name: 'Six', wip_limit: 4.5 },
    ],
  };
  assert.deepEqual(deriveProjectWipLimit(data), { p1: 3, p2: 0, p6: 4 });
  assert.deepEqual(deriveProjectWipLimit({}), {});
});

test('config: PROJECT_WIP_LIMIT is exported and defaults to unlimited (empty map)', () => {
  assert.equal(typeof cfg.PROJECT_WIP_LIMIT, 'object');
  assert.ok(cfg.PROJECT_WIP_LIMIT);
});

test('loadTenantConfigs: a tenant\'s PROJECT_WIP_LIMIT (from intake.wip_limit) overrides the base map', async () => {
  const baseCfg = { PROJECT_IDS: ['B'], PROJECT_WIP_LIMIT: { B: 5 } };
  const fetchImpl = async () => ({
    ok: true,
    json: async () => ({
      tenants: [
        { tenant_id: 't1', config: { PROJECT_IDS: ['T1'], PROJECT_WIP_LIMIT: { T1: 2 } } },
        { tenant_id: 't2', config: { PROJECT_IDS: ['T2'] } },
      ],
    }),
  });
  const [t1, t2] = await loadTenantConfigs({ pantheonApiBaseUrl: 'http://x', baseCfg, fetchImpl });
  assert.deepEqual(t1.cfg.PROJECT_WIP_LIMIT, { T1: 2 });
  assert.deepEqual(t2.cfg.PROJECT_WIP_LIMIT, { B: 5 }, 'absent -> base map');
});

// ---- full router cycle --------------------------------------------------------

const NOOP_SLEEP = async () => {};
function projectId(name) {
  const id = Object.entries(cfg.PROJECT_NAMES).find(([, nm]) => nm === name)?.[0];
  if (!id) throw new Error(`no project id for ${name}`);
  return id;
}
let seq = 39870;
function makeIssue(overrides = {}) {
  const k = seq++;
  return {
    id: `id-${k}`, identifier: `PAN-${k}`, number: k, title: `story ${k}`,
    description: '', labels: [], status: 'todo', assignee_id: null,
    parent_issue_id: 'not-a-seed', metadata: {}, ...overrides,
  };
}
function createMockAdapters(boardIssues, runStatus = 'in_progress') {
  const calls = { assign: [] };
  const runs = {};
  const find = (identifier) => boardIssues.find((i) => i.identifier === identifier);
  const backlog = {
    listAllProjectIds: () => [],
    listAllIssues: (ids) => boardIssues.filter((i) => ids.includes(i.project_id)),
    getIssueRuns: (identifier) => runs[identifier] || [],
    getIssuePullRequests: linkedOpenPrs,
    setIssueStatus: () => {},
    commentOnIssue: () => {},
    setIssueMetadata: (identifier, md) => { const i = find(identifier); if (i) i.metadata = { ...i.metadata, ...md }; },
  };
  const spawn = {
    assignIssue: (identifier, agentName) => {
      calls.assign.push({ identifier, agentName });
      const i = find(identifier);
      if (i) i.assignee_id = cfg.AGENTS[agentName]?.id;
      runs[identifier] = [{ status: runStatus, created_at: new Date().toISOString(), dispatched_at: new Date().toISOString() }];
    },
    rerunIssue: () => {},
    unassignIssue: (identifier) => { const i = find(identifier); if (i) i.assignee_id = null; },
    describeLanes: () => ({}),
  };
  return { backlog, spawn, calls };
}

test('cycle: a project at its WIP cap gets no new assignment while another project does', async () => {
  const capped = projectId('Pantheon Core');
  const open = projectId('Auriga (god)');
  // One in-flight ticket in the capped project (a running in_progress, owned by
  // a build agent) fills its cap of 1.
  const busy = makeIssue({ project_id: capped, status: 'in_progress', assignee_id: Object.values(cfg.AGENTS)[0].id });
  const cappedTodo = makeIssue({ project_id: capped });
  const openTodo = makeIssue({ project_id: open });
  const { backlog, spawn, calls } = createMockAdapters([busy, cappedTodo, openTodo]);
  const log = createLogSink();
  await cycle({
    backlog, spawn, cfg: { ...cfg, PROJECT_WIP_LIMIT: { [capped]: 1 } }, log, sleep: NOOP_SLEEP,
    readDiskBackoff: async () => ({ backoff: false, status: 200 }),
  });
  const assigned = calls.assign.map((a) => a.identifier);
  assert.ok(!assigned.includes(cappedTodo.identifier), 'capped project gets no dispatch');
  assert.ok(assigned.includes(openTodo.identifier), 'other project still dispatches');
});

test('cycle: the disk hold still wins over an uncapped project', async () => {
  const open = projectId('Auriga (god)');
  const todo = makeIssue({ project_id: open });
  const { backlog, spawn, calls } = createMockAdapters([todo]);
  const log = createLogSink();
  await cycle({
    backlog, spawn, cfg: { ...cfg, PROJECT_WIP_LIMIT: { [open]: 10 } }, log, sleep: NOOP_SLEEP,
    readDiskBackoff: async () => ({ backoff: true, status: 503 }),
  });
  assert.equal(calls.assign.filter((a) => a.identifier === todo.identifier).length, 0);
});

test('cycle: a queued assignment still occupies its project slot on the next cycle', async () => {
  const project_id = projectId('Pantheon Core');
  const board = Array.from({ length: 3 }, () => makeIssue({ project_id }));
  const { backlog, spawn, calls } = createMockAdapters(board, 'queued');
  const options = {
    backlog, spawn, cfg: { ...cfg, PROJECT_WIP_LIMIT: { [project_id]: 1 } },
    log: createLogSink(), sleep: NOOP_SLEEP,
    readDiskBackoff: async () => ({ backoff: false, status: 200 }),
  };
  await cycle(options);
  assert.equal(calls.assign.length, 1);
  const queued = board.find((i) => i.assignee_id);
  assert.equal(queued.status, 'todo');
  assert.equal(backlog.getIssueRuns(queued.identifier)[0].status, 'queued');
  await cycle(options);
  assert.equal(calls.assign.length, 1, 'no second assignment before the agent starts');
});

test('selectAssignments: moving a router-owned todo reuses exactly one slot', () => {
  const moving = story('AURIGA', {
    assignee_id: 'old', assignee_type: 'agent', priority: 'urgent',
    metadata: { router_assignment_fingerprint: 'stale' },
  });
  const next = story('AURIGA');
  const issues = [moving, next];
  const picks = (limit) => select(issues, { ...CFG, PROJECT_WIP_LIMIT: { AURIGA: limit } })
    .map((p) => p.identifier);
  assert.deepEqual(picks(0), []);
  assert.deepEqual(picks(1), [moving.identifier]);
  assert.deepEqual(picks(2), [moving.identifier, next.identifier]);
});

test('project slots exclude human, parked and waiting parent todos', () => {
  const assigned = { assignee_id: 'A', assignee_type: 'agent' };
  const parent = story('AURIGA', assigned);
  assert.deepEqual(computeProjectInflight([
    parent, story('AURIGA', { parent_issue_id: parent.id }),
    story('AURIGA', { ...assigned, assignee_type: 'member' }),
    story('AURIGA', { ...assigned, status_name: 'backlog' }),
    story('HEIMDALL', assigned),
  ]), { HEIMDALL: 1 });
});
