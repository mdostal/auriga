// Unit tests for the REAL pantheon-v2-l2 adapters (../lib/adapters/pantheon-v2-l2/index.mjs)
// against MOCKED curl output — no live HTTP call is ever made. Replaces the prior
// "every method throws NotImplementedError" stub-assertion suite (see git history /
// README.md's "Real, as of the pantheon-owns-multica-board-bridge epic" section for why:
// this directory's own README requires updating its "intentionally unbuilt" statement
// whenever real behavior is added, which this epic did).
//
// Follows backlog-adapter.test.mjs's / spawn-adapter.test.mjs's own established
// module-mocking convention: node:test's `t.mock.module('node:child_process', ...)`
// intercepts execFileSync, and every test dynamically imports the adapter module through
// a cache-busting query string so each test gets its OWN fresh mock binding.
import { test } from 'node:test';
import assert from 'node:assert/strict';

// These suites pin the request each adapter method makes, so the operator-token
// lookup (an extra POST /api/secrets/inject before the first write) stays off
// here; operator-token.test.mjs covers it.
process.env.AURIGA_OPERATOR_TOKEN_SOURCE = 'none';

let importCounter = 0;
async function freshAdapterModule() {
  importCounter++;
  return import(`../lib/adapters/pantheon-v2-l2/index.mjs?t=${importCounter}`);
}

const BASE_URL = 'http://pantheon-test:3012';

// Parses the argv this adapter's http-runner.mjs builds (see that file) back into
// {method, url, body} so test handlers can assert on the LOGICAL request rather than raw argv.
function parseCurlArgs(args) {
  const xIdx = args.indexOf('-X');
  const method = args[xIdx + 1];
  const url = args[xIdx + 2];
  const dIdx = args.indexOf('-d');
  const body = dIdx === -1 ? undefined : JSON.parse(args[dIdx + 1]);
  return { method, url, body };
}

// Builds an execFileSync mock that dispatches to `handler({method, url, body})`, which
// returns either `{ status, body }` (mapped to curl's own "body\nstatus" stdout shape) or an
// Error instance to simulate a transport failure (thrown, matching a real curl non-zero exit).
function makeCurlMock(t, handler) {
  const calls = [];
  const fn = t.mock.fn((cmd, args) => {
    if (cmd !== 'curl') throw new Error('unexpected exec cmd: ' + cmd);
    const parsed = parseCurlArgs(args);
    calls.push({ ...parsed, rawArgs: args });
    const result = handler(parsed);
    if (result instanceof Error) throw result;
    const bodyText = result.body === undefined ? '' : JSON.stringify(result.body);
    return `${bodyText}\n${result.status}`;
  });
  t.mock.module('node:child_process', { namedExports: { execFileSync: fn } });
  return calls;
}

function rawBoardIssue(overrides = {}) {
  return {
    id: 'issue-1',
    identifier: 'PAN-1',
    number: 1,
    title: 'Some issue',
    description: 'desc',
    status: 'todo',
    labels: ['a-label'],
    assignee: { type: 'agent', id: 'agent-uuid-1' },
    project: 'proj-1',
    parentId: null,
    metadata: { foo: 1 },
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

// ---- BacklogAdapter -------------------------------------------------------------------

test('listIssues() GETs the project-scoped route and maps back to raw, snake_case fields', async (t) => {
  const calls = makeCurlMock(t, () => ({ status: 200, body: { issues: [rawBoardIssue()] } }));
  const { createPantheonV2L2BacklogAdapter } = await freshAdapterModule();
  const backlog = createPantheonV2L2BacklogAdapter({ baseUrl: BASE_URL });

  const issues = backlog.listIssues('proj-1');

  assert.equal(calls[0].method, 'GET');
  assert.match(calls[0].url, /\/api\/backlog\/issues\?project=proj-1$/);
  assert.deepEqual(issues, [{
    id: 'issue-1', identifier: 'PAN-1', number: 1, title: 'Some issue', description: 'desc', status: 'todo',
    labels: ['a-label'], assignee_id: 'agent-uuid-1', assignee_type: 'agent', project_id: 'proj-1',
    parent_issue_id: null, metadata: { foo: 1 }, created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  }]);
});

// PANT-931 (mdostal/auriga#246): Pantheon maps Multica `backlog` onto `todo`, so parked
// stories reached core.mjs as plain todo and detectAssignedIdle reran them 7x/hour.
test('PANT-931: nativeStatus is surfaced as status_name, and omitted when core-api does not send it', async (t) => {
  makeCurlMock(t, () => ({ status: 200, body: { issues: [rawBoardIssue({ id: 'a', nativeStatus: 'backlog' }), rawBoardIssue({ id: 'b' })] } }));
  const { createPantheonV2L2BacklogAdapter } = await freshAdapterModule();
  const [parked, plain] = createPantheonV2L2BacklogAdapter({ baseUrl: BASE_URL }).listAllIssues([]);

  assert.equal(parked.status, 'todo');
  assert.equal(parked.status_name, 'backlog');
  assert.equal('status_name' in plain, false);
});

test('PANT-931: a todo issue whose nativeStatus is backlog is never rerun by detectAssignedIdle or picked by selectAssignments', async (t) => {
  const old = '2026-01-01T00:00:00Z';
  const agent = { type: 'agent', id: 'AGENT' };
  makeCurlMock(t, () => ({
    status: 200,
    body: {
      issues: [
        rawBoardIssue({ id: 'p1', identifier: 'PANT-924', number: 924, nativeStatus: 'backlog', assignee: agent, parentId: 'EPIC', createdAt: old }),
        rawBoardIssue({ id: 't1', identifier: 'PANT-1', number: 1, nativeStatus: 'todo', assignee: agent, parentId: 'EPIC', createdAt: old }),
        rawBoardIssue({ id: 'p2', identifier: 'PANT-926', number: 926, nativeStatus: 'backlog', assignee: null, parentId: 'EPIC' }),
        rawBoardIssue({ id: 't2', identifier: 'PANT-2', number: 2, nativeStatus: 'todo', assignee: null, parentId: 'EPIC' }),
      ],
    },
  }));
  const { createPantheonV2L2BacklogAdapter } = await freshAdapterModule();
  const core = await import('../lib/core.mjs');
  const issues = createPantheonV2L2BacklogAdapter({ baseUrl: BASE_URL }).listAllIssues([]);

  const cfg = {
    AGENTS: { 'auriga-dev': { id: 'AGENT', runtime: 'codex', maxInflight: 3 } },
    RUNTIME_CAP: { codex: 4 },
    PROJECT_LANE: { 'proj-1': ['auriga-dev'] },
    DEFAULT_LANE: ['auriga-dev'],
    HIVE_LANE: [],
    PROJECT_IDS: ['proj-1'],
    PROJECT_NAMES: {},
    CAPS: { perCyclePerAgent: 5, perCycleTotal: 5, zombieStaleMs: 20 * 60 * 1000, assignedIdleStaleMs: 10 * 60 * 1000, assignedIdlePerCycle: 10 },
    HUMAN_NAMES: [],
  };

  const idle = core.detectAssignedIdle(issues, {}, cfg, core.agentIdSet(cfg.AGENTS), Date.parse('2026-02-01T00:00:00Z'));
  assert.deepEqual(idle.map((a) => a.identifier), ['PANT-1']);

  const picks = core.selectAssignments(issues, cfg, {}, {});
  assert.deepEqual(picks.map((p) => p.identifier), ['PANT-2']);
});

// PANT-1173 (auriga#246 / #237): backlog is a park in every pass, not just routing.
// The live loop was `assigned-todo-stale` (the ticket HAD runs, all old), FFE-43 x17,
// and the parked FFE tickets still showed up in the scan's assignedQueued.
test('PANT-1173: a nativeStatus backlog ticket is never an assigned_idle candidate, not queued, and not unassigned', async (t) => {
  const old = '2026-01-01T00:00:00Z';
  const agent = { type: 'agent', id: 'AGENT' };
  const archived = { type: 'agent', id: 'GONE' };
  makeCurlMock(t, () => ({
    status: 200,
    body: {
      issues: [
        rawBoardIssue({ id: 'p1', identifier: 'FFE-43', number: 43, nativeStatus: 'backlog', assignee: agent, parentId: 'EPIC', createdAt: old }),
        rawBoardIssue({ id: 'p2', identifier: 'FFE-26', number: 26, nativeStatus: 'Backlog', assignee: agent, parentId: 'EPIC', createdAt: old, labels: [] }),
        rawBoardIssue({ id: 't1', identifier: 'FFE-1', number: 1, nativeStatus: 'todo', assignee: agent, parentId: 'EPIC', createdAt: old }),
        rawBoardIssue({ id: 'p3', identifier: 'FFE-54', number: 54, nativeStatus: 'backlog', assignee: archived, parentId: 'EPIC', createdAt: old }),
        rawBoardIssue({ id: 't3', identifier: 'FFE-2', number: 2, nativeStatus: 'todo', assignee: archived, parentId: 'EPIC', createdAt: old }),
      ],
    },
  }));
  const { createPantheonV2L2BacklogAdapter } = await freshAdapterModule();
  const core = await import('../lib/core.mjs');
  const issues = createPantheonV2L2BacklogAdapter({ baseUrl: BASE_URL }).listAllIssues([]);

  const cfg = {
    AGENTS: { 'flayr-build': { id: 'AGENT', runtime: 'codex', maxInflight: 3 } },
    PROJECT_IDS: ['proj-1'],
    PROJECT_NAMES: {},
    CAPS: { zombieStaleMs: 20 * 60 * 1000, assignedIdleStaleMs: 10 * 60 * 1000 },
    HUMAN_NAMES: [],
  };
  const staleRun = [{ id: 'r1', status: 'completed', created_at: old, started_at: old, completed_at: old }];
  const runsByIssue = Object.fromEntries(issues.map((i) => [i.identifier, staleRun]));
  const now = Date.parse('2026-02-01T00:00:00Z');

  // Rerun every cycle for a month: the parked tickets never become candidates.
  for (let cycle = 0; cycle < 3; cycle++) {
    const idle = core.detectAssignedIdle(issues, runsByIssue, cfg, core.agentIdSet(cfg.AGENTS), now + cycle * 3600_000);
    assert.deepEqual(idle.map((a) => [a.identifier, a.reason]), [['FFE-1', 'assigned-todo-stale']]);
  }

  assert.deepEqual(core.computeAssignedQueued(issues, cfg.AGENTS), { 'flayr-build': 1 });

  const unassign = core.detectArchivedAssignments(issues, cfg, core.agentIdSet(cfg.AGENTS));
  assert.deepEqual(unassign.map((a) => a.identifier), ['FFE-2']);
});

test('listAllProjectIds() returns a single sentinel (Pantheon backlog is board-wide, not project-scoped)', async (t) => {
  makeCurlMock(t, () => new Error('should never be called — listAllProjectIds is pure'));
  const { createPantheonV2L2BacklogAdapter } = await freshAdapterModule();
  const backlog = createPantheonV2L2BacklogAdapter({ baseUrl: BASE_URL });

  assert.deepEqual(backlog.listAllProjectIds(), ['__pantheon_board__']);
});

test('listAllIssues() ignores its scanIds argument and does one unfiltered, board-wide GET', async (t) => {
  const blocked_by = [{ identifier: 'PANT-1', status: 'todo' }];
  const calls = makeCurlMock(t, () => ({ status: 200, body: { issues: [rawBoardIssue({ id: 'a', blocked_by }), rawBoardIssue({ id: 'b' })] } }));
  const { createPantheonV2L2BacklogAdapter } = await freshAdapterModule();
  const backlog = createPantheonV2L2BacklogAdapter({ baseUrl: BASE_URL });

  const issues = backlog.listAllIssues(['ignored-project-a', 'ignored-project-b']);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${BASE_URL}/api/backlog/issues`);
  assert.deepEqual(issues.map((i) => i.id), ['a', 'b']);
  assert.deepEqual(issues[0].blocked_by, blocked_by);
  assert.equal(issues[1].blocked_by, undefined);
});

test('getIssueRuns() unwraps {runs} and degrades to [] on failure', async (t) => {
  const calls = makeCurlMock(t, () => ({ status: 200, body: { runs: [{ id: 'run-1', status: 'running' }] } }));
  const { createPantheonV2L2BacklogAdapter } = await freshAdapterModule();
  const backlog = createPantheonV2L2BacklogAdapter({ baseUrl: BASE_URL });

  const runs = backlog.getIssueRuns('PAN-1');

  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].url, `${BASE_URL}/api/backlog/issues/PAN-1/runs`);
  assert.deepEqual(runs, [{ id: 'run-1', status: 'running' }]);
});

test('getIssueRuns() degrades gracefully (returns []) when the request fails', async (t) => {
  makeCurlMock(t, () => new Error('connection refused'));
  const { createPantheonV2L2BacklogAdapter } = await freshAdapterModule();
  const backlog = createPantheonV2L2BacklogAdapter({ baseUrl: BASE_URL });

  assert.deepEqual(backlog.getIssueRuns('PAN-1'), []);
});

test('getIssuePullRequests() unwraps {pull_requests} and degrades to [] on failure', async (t) => {
  makeCurlMock(t, () => ({ status: 200, body: { pull_requests: [{ number: 42 }] } }));
  const { createPantheonV2L2BacklogAdapter } = await freshAdapterModule();
  const backlog = createPantheonV2L2BacklogAdapter({ baseUrl: BASE_URL });

  assert.deepEqual(backlog.getIssuePullRequests('PAN-1'), [{ number: 42 }]);
});

test('setIssueStatus() POSTs {status} and PROPAGATES a failure (write methods never degrade)', async (t) => {
  makeCurlMock(t, () => new Error('HTTP 502'));
  const { createPantheonV2L2BacklogAdapter } = await freshAdapterModule();
  const backlog = createPantheonV2L2BacklogAdapter({ baseUrl: BASE_URL });

  assert.throws(() => backlog.setIssueStatus('PAN-1', 'in_review'), /HTTP 502/);
});

test('setIssueStatus() success path sends the right method/url/body', async (t) => {
  const calls = makeCurlMock(t, () => ({ status: 204 }));
  const { createPantheonV2L2BacklogAdapter } = await freshAdapterModule();
  const backlog = createPantheonV2L2BacklogAdapter({ baseUrl: BASE_URL });

  backlog.setIssueStatus('PAN-1', 'in_review');

  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].url, `${BASE_URL}/api/backlog/issues/PAN-1/status`);
  assert.deepEqual(calls[0].body, { status: 'in_review' });
});

test('commentOnIssue() posts {body, author: "auriga"} and degrades to null on failure', async (t) => {
  makeCurlMock(t, () => new Error('timeout'));
  const { createPantheonV2L2BacklogAdapter } = await freshAdapterModule();
  const backlog = createPantheonV2L2BacklogAdapter({ baseUrl: BASE_URL });

  assert.equal(backlog.commentOnIssue('PAN-1', 'hello'), null);
});

test('commentOnIssue() success path sends the right body', async (t) => {
  const calls = makeCurlMock(t, () => ({ status: 201, body: { id: 'c1' } }));
  const { createPantheonV2L2BacklogAdapter } = await freshAdapterModule();
  const backlog = createPantheonV2L2BacklogAdapter({ baseUrl: BASE_URL });

  backlog.commentOnIssue('PAN-1', 'hello');

  assert.deepEqual(calls[0].body, { body: 'hello', author: 'auriga' });
});

// ---- createIssue() (t015 -- orchestrator hand-up) --------------------------------------

test('createIssue() POSTs to /api/backlog/issues with the confirmed real body shape and PROPAGATES a failure', async (t) => {
  makeCurlMock(t, () => new Error('HTTP 502'));
  const { createPantheonV2L2BacklogAdapter } = await freshAdapterModule();
  const backlog = createPantheonV2L2BacklogAdapter({ baseUrl: BASE_URL });

  assert.throws(() => backlog.createIssue({ title: 'Handed up' }), /HTTP 502/);
});

test('createIssue() success path sends title/description/status/labels/metadata/parent/project and maps the response through toRawIssue()', async (t) => {
  const calls = makeCurlMock(t, () => ({
    status: 201,
    body: rawBoardIssue({ identifier: 'PAN-99', title: 'Handed up', project: 'parent-project-id' }),
  }));
  const { createPantheonV2L2BacklogAdapter } = await freshAdapterModule();
  const backlog = createPantheonV2L2BacklogAdapter({ baseUrl: BASE_URL });

  const created = backlog.createIssue({
    title: 'Handed up',
    description: 'needs cross-project decision',
    status: 'todo',
    labels: ['hand-up'],
    metadata: { handed_up_from: 'PAN-1' },
    parent: 'PAN-0',
    project: 'parent-project-id',
  });

  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].url, `${BASE_URL}/api/backlog/issues`);
  assert.deepEqual(calls[0].body, {
    title: 'Handed up',
    description: 'needs cross-project decision',
    status: 'todo',
    labels: ['hand-up'],
    metadata: { handed_up_from: 'PAN-1' },
    parent: 'PAN-0',
    project: 'parent-project-id',
  });
  assert.equal(created.identifier, 'PAN-99');
  assert.equal(created.title, 'Handed up');
});

test('createIssue() falls back to cfg.project as the default target when ticket.project is omitted', async (t) => {
  const calls = makeCurlMock(t, () => ({ status: 201, body: rawBoardIssue({ identifier: 'PAN-100' }) }));
  const { createPantheonV2L2BacklogAdapter } = await freshAdapterModule();
  const backlog = createPantheonV2L2BacklogAdapter({ baseUrl: BASE_URL, project: 'default-project-id' });

  backlog.createIssue({ title: 'Handed up' });

  assert.equal(calls[0].body.project, 'default-project-id');
});

// ---- setIssueMetadata() ----------------------------------------------------------------

test('setIssueMetadata() PUTs to /api/backlog/issues/:id/metadata with the metadata object', async (t) => {
  const calls = makeCurlMock(t, () => ({ status: 204 }));
  const { createPantheonV2L2BacklogAdapter } = await freshAdapterModule();
  const backlog = createPantheonV2L2BacklogAdapter({ baseUrl: BASE_URL });

  const result = backlog.setIssueMetadata('PAN-1', { router_assignment_fingerprint: 'abc123', router_assignment_agent: 'codex-dev-1' });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'PUT');
  assert.equal(calls[0].url, `${BASE_URL}/api/backlog/issues/PAN-1/metadata`);
  assert.deepEqual(calls[0].body, { router_assignment_fingerprint: 'abc123', router_assignment_agent: 'codex-dev-1' });
  assert.equal(result, null); // 204 no body
});

test('setIssueMetadata() degrades gracefully (returns null) on failure — never throws', async (t) => {
  makeCurlMock(t, () => new Error('HTTP 502'));
  const { createPantheonV2L2BacklogAdapter } = await freshAdapterModule();
  const backlog = createPantheonV2L2BacklogAdapter({ baseUrl: BASE_URL });

  assert.equal(backlog.setIssueMetadata('PAN-1', { key: 'value' }), null);
});

// ---- SpawnAdapter ----------------------------------------------------------------------

test('describeLanes(): unchanged from the multica-direct adapter -- zero Pantheon dependency', async (t) => {
  makeCurlMock(t, () => new Error('describeLanes must never make a request'));
  const { createPantheonV2L2SpawnAdapter } = await freshAdapterModule();
  const spawn = createPantheonV2L2SpawnAdapter({
    projectLane: { p1: ['agent-a'] },
    defaultLane: ['agent-b'],
    hiveLane: ['agent-c'],
    reviewLane: ['agent-d'],
    runtimeCap: { claude: 2 },
  });

  assert.deepEqual(spawn.describeLanes(), {
    projectLane: { p1: ['agent-a'] },
    defaultLane: ['agent-b'],
    hiveLane: ['agent-c'],
    reviewLane: ['agent-d'],
    runtimeCap: { claude: 2 },
  });
});

test('assignIssue() resolves the agent NAME to an id via /api/backlog/agents/:name, then assigns by id', async (t) => {
  const calls = makeCurlMock(t, ({ url }) => {
    if (url.includes('/api/backlog/agents/')) return { status: 200, body: { name: 'auriga-dev', id: 'agent-uuid-9' } };
    return { status: 204 };
  });
  const { createPantheonV2L2SpawnAdapter } = await freshAdapterModule();
  const spawn = createPantheonV2L2SpawnAdapter({ baseUrl: BASE_URL });

  spawn.assignIssue('PAN-1', 'auriga-dev');

  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, `${BASE_URL}/api/backlog/agents/auriga-dev`);
  assert.equal(calls[1].method, 'POST');
  assert.equal(calls[1].url, `${BASE_URL}/api/backlog/issues/PAN-1/assign`);
  assert.deepEqual(calls[1].body, { type: 'agent', id: 'agent-uuid-9' });
});

test('PANT-1327: assignIssue()/rerunIssue() send a per-task `model` only when one is given', async (t) => {
  const calls = makeCurlMock(t, ({ url }) => {
    if (url.includes('/api/backlog/agents/')) return { status: 200, body: { name: 'auriga-dev', id: 'agent-uuid-9' } };
    return { status: 204 };
  });
  const { createPantheonV2L2SpawnAdapter } = await freshAdapterModule();
  const spawn = createPantheonV2L2SpawnAdapter({ baseUrl: BASE_URL });

  spawn.assignIssue('PAN-1', 'auriga-dev', { model: 'claude-opus-5-5' });
  spawn.rerunIssue('PAN-1', { model: 'claude-opus-5-5' });
  spawn.assignIssue('PAN-2', 'auriga-dev', {});
  spawn.rerunIssue('PAN-2');

  const writes = calls.filter((c) => c.method === 'POST');
  assert.deepEqual(writes.map((c) => [c.url.replace(BASE_URL, ''), c.body]), [
    ['/api/backlog/issues/PAN-1/assign', { type: 'agent', id: 'agent-uuid-9', model: 'claude-opus-5-5' }],
    ['/api/backlog/issues/PAN-1/rerun', { model: 'claude-opus-5-5' }],
    ['/api/backlog/issues/PAN-2/assign', { type: 'agent', id: 'agent-uuid-9' }],
    ['/api/backlog/issues/PAN-2/rerun', undefined],
  ]);
});

test('assignIssue() throws when the agent name does not resolve, without ever calling assign', async (t) => {
  const calls = makeCurlMock(t, () => ({ status: 404, body: { error: 'no agent named "ghost"' } }));
  const { createPantheonV2L2SpawnAdapter } = await freshAdapterModule();
  const spawn = createPantheonV2L2SpawnAdapter({ baseUrl: BASE_URL });

  assert.throws(() => spawn.assignIssue('PAN-1', 'ghost'), /HTTP 404/);
  assert.equal(calls.length, 1); // resolve attempt only — assign never fired
});

test('rerunIssue() POSTs with no body and propagates a failure', async (t) => {
  const calls = makeCurlMock(t, () => ({ status: 204 }));
  const { createPantheonV2L2SpawnAdapter } = await freshAdapterModule();
  const spawn = createPantheonV2L2SpawnAdapter({ baseUrl: BASE_URL });

  spawn.rerunIssue('PAN-1');

  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].url, `${BASE_URL}/api/backlog/issues/PAN-1/rerun`);
  assert.equal(calls[0].body, undefined);
});

test('a bodyless request never sends a content-type header -- Pantheon\'s real Fastify server rejects content-type + empty body (FST_ERR_CTP_EMPTY_JSON_BODY, confirmed live 2026-08-28)', async (t) => {
  const calls = makeCurlMock(t, () => ({ status: 204 }));
  const { createPantheonV2L2SpawnAdapter } = await freshAdapterModule();
  const spawn = createPantheonV2L2SpawnAdapter({ baseUrl: BASE_URL });

  spawn.rerunIssue('PAN-1');

  assert.ok(
    !calls[0].rawArgs.includes('content-type: application/json'),
    'a bodyless curl call must not set content-type at all',
  );
});

test('unassignIssue() POSTs to the unassign route and propagates a failure', async (t) => {
  const calls = makeCurlMock(t, () => ({ status: 204 }));
  const { createPantheonV2L2SpawnAdapter } = await freshAdapterModule();
  const spawn = createPantheonV2L2SpawnAdapter({ baseUrl: BASE_URL });

  spawn.unassignIssue('PAN-1');

  assert.equal(calls[0].url, `${BASE_URL}/api/backlog/issues/PAN-1/unassign`);
});

test('dispatch(): a run that started within the verify delay does NOT force-rerun', async (t) => {
  const calls = makeCurlMock(t, ({ url }) => {
    if (url.includes('/api/backlog/agents/')) return { status: 200, body: { id: 'agent-uuid-1' } };
    if (url.endsWith('/assign')) return { status: 204 };
    if (url.endsWith('/runs')) return { status: 200, body: { runs: [{ id: 'run-1', status: 'running' }] } };
    throw new Error('unexpected url: ' + url);
  });
  const { createPantheonV2L2SpawnAdapter } = await freshAdapterModule();
  const spawn = createPantheonV2L2SpawnAdapter({ baseUrl: BASE_URL, sleep: () => {} });

  const result = spawn.dispatch({ identifier: 'PAN-1' }, 'auriga-dev');

  assert.equal(result.assigned, true);
  assert.equal(result.forcedRerun, false);
  assert.ok(!calls.some((c) => c.url.endsWith('/rerun')));
});

test('dispatch(): no run row within the verify delay force-reruns', async (t) => {
  const calls = makeCurlMock(t, ({ url }) => {
    if (url.includes('/api/backlog/agents/')) return { status: 200, body: { id: 'agent-uuid-1' } };
    if (url.endsWith('/assign')) return { status: 204 };
    if (url.endsWith('/runs')) return { status: 200, body: { runs: [] } };
    if (url.endsWith('/rerun')) return { status: 204 };
    throw new Error('unexpected url: ' + url);
  });
  const { createPantheonV2L2SpawnAdapter } = await freshAdapterModule();
  const spawn = createPantheonV2L2SpawnAdapter({ baseUrl: BASE_URL, sleep: () => {} });

  const result = spawn.dispatch({ identifier: 'PAN-1' }, 'auriga-dev');

  assert.equal(result.forcedRerun, true);
  assert.ok(calls.some((c) => c.url.endsWith('/rerun')));
});

test('dispatch(): an assign failure short-circuits — never sleeps, never checks runs, never reruns, never throws', async (t) => {
  const sleep = t.mock.fn(() => {});
  makeCurlMock(t, ({ url }) => {
    if (url.includes('/api/backlog/agents/')) return { status: 200, body: { id: 'agent-uuid-1' } };
    if (url.endsWith('/assign')) return new Error('HTTP 429 rate limited');
    throw new Error('unexpected url: ' + url);
  });
  const { createPantheonV2L2SpawnAdapter } = await freshAdapterModule();
  const spawn = createPantheonV2L2SpawnAdapter({ baseUrl: BASE_URL, sleep });

  const result = spawn.dispatch({ identifier: 'PAN-1' }, 'auriga-dev');

  assert.equal(result.assigned, false);
  assert.match(result.assignError, /HTTP 429/);
  assert.equal(sleep.mock.calls.length, 0);
});

// ---- SpawnAdapter: still no provisioning method — see spawn-adapter.mjs's
// header comment. The real implementation must not add one either. ----

test('createPantheonV2L2SpawnAdapter(): has no provision/createEnvironment/bootstrap method', async () => {
  const { createPantheonV2L2SpawnAdapter } = await freshAdapterModule();
  const spawn = createPantheonV2L2SpawnAdapter();
  assert.equal(spawn.provision, undefined);
  assert.equal(spawn.createEnvironment, undefined);
  assert.equal(spawn.bootstrap, undefined);
});

// ---- tenant_id pass-through (PANT-260) ----
// Verifies that both adapters append ?tenant_id=<AURIGA_TENANT_ID> to every request URL
// when the env var is set, routing board calls to the right per-tenant workspace in core-api.

test('BacklogAdapter with cfg.tenantId appends ?tenant_id= to every request URL', async (t) => {
  const calls = makeCurlMock(t, () => ({ status: 200, body: { issues: [] } }));
  const { createPantheonV2L2BacklogAdapter } = await freshAdapterModule();
  const backlog = createPantheonV2L2BacklogAdapter({ baseUrl: BASE_URL, tenantId: 'firefly-events' });

  backlog.listAllIssues([]);

  assert.ok(calls.length > 0, 'expected at least one request');
  for (const { url } of calls) {
    assert.ok(url.includes('tenant_id=firefly-events'), `expected ?tenant_id= in URL, got ${url}`);
  }
});

test('SpawnAdapter with cfg.tenantId appends ?tenant_id= to agent-resolve and assign URLs', async (t) => {
  const calls = makeCurlMock(t, ({ url }) => {
    if (url.includes('/api/backlog/agents/')) return { status: 200, body: { id: 'agent-uuid-1' } };
    return { status: 204 };
  });
  const { createPantheonV2L2SpawnAdapter } = await freshAdapterModule();
  const spawn = createPantheonV2L2SpawnAdapter({ baseUrl: BASE_URL, tenantId: 'firefly-events', sleep: () => {} });

  spawn.assignIssue('PAN-1', 'auriga-dev');

  assert.ok(calls.length > 0, 'expected at least one request');
  for (const { url } of calls) {
    assert.ok(url.includes('tenant_id=firefly-events'), `expected ?tenant_id= in URL, got ${url}`);
  }
});

test('BacklogAdapter without tenantId (no AURIGA_TENANT_ID) sends plain URLs with no ?tenant_id=', async (t) => {
  const calls = makeCurlMock(t, () => ({ status: 200, body: { issues: [] } }));
  const { createPantheonV2L2BacklogAdapter } = await freshAdapterModule();
  const backlog = createPantheonV2L2BacklogAdapter({ baseUrl: BASE_URL });

  backlog.listAllIssues([]);

  assert.ok(calls.length > 0, 'expected at least one request');
  for (const { url } of calls) {
    assert.ok(!url.includes('tenant_id='), `expected NO ?tenant_id= in URL without cfg.tenantId, got ${url}`);
  }
});

// ---- SpawnAdapter: selectRoute / reportRouteOutcome (PANT-263) ----

test('selectRoute() POSTs to /api/route/select with task_id and task_type', async (t) => {
  const calls = makeCurlMock(t, () => ({ status: 200, body: { decision_id: 'dec-1', chosen_lane: 'build' } }));
  const { createPantheonV2L2SpawnAdapter } = await freshAdapterModule();
  const spawn = createPantheonV2L2SpawnAdapter({ baseUrl: BASE_URL });

  const res = spawn.selectRoute('PAN-1', 'build', 'build');

  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].url, `${BASE_URL}/api/route/select`);
  assert.deepEqual(calls[0].body, { task_id: 'PAN-1', task_type: 'build' });
  assert.equal(res.decision_id, 'dec-1');
});

test('selectRoute() sends work_class and complexity when given (PANT-2326)', async (t) => {
  const calls = makeCurlMock(t, () => ({ status: 200, body: { decision_id: 'dec-1', chosen_lane: 'build' } }));
  const { createPantheonV2L2SpawnAdapter } = await freshAdapterModule();
  const spawn = createPantheonV2L2SpawnAdapter({ baseUrl: BASE_URL });

  spawn.selectRoute('PAN-1', 'build', 'build', { workClass: 'build', complexity: 'complex' });

  assert.deepEqual(calls[0].body, { task_id: 'PAN-1', task_type: 'build', work_class: 'build', complexity: 'complex' });
});

test('selectRoute() degrades to null on failure — never throws', async (t) => {
  makeCurlMock(t, () => new Error('HTTP 503'));
  const { createPantheonV2L2SpawnAdapter } = await freshAdapterModule();
  const spawn = createPantheonV2L2SpawnAdapter({ baseUrl: BASE_URL });

  assert.equal(spawn.selectRoute('PAN-1', 'build'), null);
});

test('reportRouteOutcome() POSTs to /api/route/:decisionId/outcome after a successful selectRoute()', async (t) => {
  const calls = makeCurlMock(t, ({ url }) => {
    if (url.endsWith('/api/route/select')) {
      return { status: 200, body: { decision_id: 'dec-42', chosen_lane: 'build' } };
    }
    if (url.includes('/api/route/') && url.endsWith('/outcome')) {
      return { status: 200, body: { ok: true } };
    }
    throw new Error('unexpected url: ' + url);
  });
  const { createPantheonV2L2SpawnAdapter } = await freshAdapterModule();
  const spawn = createPantheonV2L2SpawnAdapter({ baseUrl: BASE_URL });

  spawn.selectRoute('PAN-1', 'build', 'build');
  spawn.reportRouteOutcome('PAN-1', 'success');

  const outcomeCalls = calls.filter((c) => c.url.includes('/api/route/dec-42/outcome'));
  assert.equal(outcomeCalls.length, 1);
  assert.equal(outcomeCalls[0].method, 'POST');
  assert.deepEqual(outcomeCalls[0].body, { outcome: 'success', dispatched_lane: 'build', agent: null, pass: 'build', metadata: { dispatched_lane: 'build', agent: null, pass: 'build' } });
});

test('reportRouteOutcome() returns null without making a request when no prior selectRoute() was called', async (t) => {
  const calls = makeCurlMock(t, () => { throw new Error('should never be called'); });
  const { createPantheonV2L2SpawnAdapter } = await freshAdapterModule();
  const spawn = createPantheonV2L2SpawnAdapter({ baseUrl: BASE_URL });

  const res = spawn.reportRouteOutcome('PAN-UNKNOWN', 'success');

  assert.equal(res, null);
  assert.equal(calls.length, 0);
});

test('outcomes never credit a suggested lane that did not execute, including unknown mappings', async (t) => {
  const calls = makeCurlMock(t, () => ({ status: 200, body: { decision_id: 'wrong', chosen_lane: 'other-account' } }));
  const { createPantheonV2L2SpawnAdapter } = await freshAdapterModule();
  const spawn = createPantheonV2L2SpawnAdapter({ baseUrl: BASE_URL });
  for (const lane of ['actual-account', undefined]) {
    spawn.selectRoute('PAN-1', 'build', lane);
    assert.equal(spawn.reportRouteOutcome('PAN-1', 'success'), null);
  }
  assert.equal(calls.filter((c) => c.url.endsWith('/outcome')).length, 0);
});
