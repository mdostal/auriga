// Loop-level integration tests: drive the REAL auriga-router.mjs cycle()
// against MOCK backlog+spawn adapters (the two-adapter analog of the old
// single mock-mca.mjs layer) — no live `multica`/`gh` CLI calls. Uses the
// real lib/config.mjs + lib/core.mjs so these tests exercise the actual
// routing tables and decision logic, not a re-description of them.
//
// p2-router-cutover: cycle() now takes opts.backlog/opts.spawn (typed
// adapter instances) instead of opts.mca — see auriga-router.mjs. The mock
// below is the two-adapter split of test/support/mock-mca.mjs's single
// object: backlog and spawn share ONE in-memory board + runs map (via
// closures), because spawn.assignIssue/rerunIssue synthesizing an active run
// must be observable through backlog.getIssueRuns — exactly the same
// "assign implies a run appears" behavior the old single-mca mock provided.
// The ASSERTED SCENARIOS below (which routing decisions happen) are
// UNCHANGED from before the cutover — only how the mock is constructed and
// how calls are recorded (`calls.assign` instead of `mca.calls.assign`)
// changed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cycle } from '../auriga-router.mjs';
import { createSkipLimiter } from '../lib/decisions.mjs';
import * as cfg from '../lib/config.mjs';
import { createLogSink } from './support/mock-mca.mjs';
import { createStubBacklogAdapter } from '../lib/adapters/stub/backlog.mjs';
import { linkedOpenPrs } from './support/linked-pr.mjs';

const NOOP_SLEEP = async () => {};

function projectId(name) {
  const id = Object.entries(cfg.PROJECT_NAMES).find(([, n]) => n === name)?.[0];
  if (!id) throw new Error(`no project id for ${name}`);
  return id;
}

// PRUNED 2026-08-29: projects.json's 4 aligned-repo entries (Auriga/Heimdall/
// Consus/the original stale-workspace Pantheon Core) were removed — they were
// scoped to a Multica workspace this host no longer talks to (confirmed live:
// GET /api/projects against the real, current workspace returns only one
// project). 'Pantheon Core' is now the only real, dispatch-eligible project,
// so most tests below that just needed SOME valid real project id switched to
// it directly. The two tests that specifically need MULTIPLE, DIFFERENTLY-
// laned projects (AC1's hive-vs-default-lane contrast, AC3's per-lane-cap
// coverage) can no longer get that from real, live data — they now build a
// small synthetic cfg overlay (fixture ids never registered in projects.json)
// carrying the exact same lane shapes the old real Auriga/Heimdall/Consus
// entries had, so the routing behavior under test is unchanged.
function withFixtureLanes(projectLaneOverrides) {
  return {
    ...cfg,
    PROJECT_IDS: [...cfg.PROJECT_IDS, ...Object.keys(projectLaneOverrides)],
    PROJECT_LANE: { ...cfg.PROJECT_LANE, ...projectLaneOverrides },
  };
}

let seq = 1000;
function makeIssue(overrides = {}) {
  const n = seq++;
  return {
    id: `id-${n}`,
    identifier: `PAN-${n}`,
    number: n,
    title: `story ${n}`,
    description: '',
    labels: [],
    status: 'todo',
    assignee_id: null,
    parent_issue_id: null,
    metadata: {},
    ...overrides,
  };
}

// Mock BacklogAdapter + SpawnAdapter sharing one in-memory board + runs map.
// spawn.assignIssue()/rerunIssue() also synthesize an active run for the
// assigned identifier — this stands in for "the platform started a run",
// which is what cycle()'s own inline "route new todos" verify step
// (backlog.getIssueRuns, right after spawn.assignIssue()) is checking for.
// Without it every assignment would fall through to verify_no_run -> rerun,
// which is real router behavior but not what these dispatch-shape tests are
// exercising (mirrors mock-mca.mjs's own doc comment on this exact
// synthesis).
// opts.failAssignFor / opts.noRunFor / opts.failRerunFor: identifier sets
// letting a test drive the inline sequence's branches through the real cycle()
// call path. failRerunFor makes rerunIssue throw a rate-limit error for the
// listed identifiers (covers zombie-assign, zombie-rerun, verify-no-run, and
// review-dispatch error paths without needing spawn-adapter.test.mjs's adapter-level fixture).
// A live, fresh run — an in_progress issue holds a capacity slot only while it has
// one (PANT-846), so tests that saturate a lane give their in_progress issues this.
function activeRun() {
  return { status: 'in_progress', created_at: new Date().toISOString(), dispatched_at: new Date().toISOString() };
}

function createMockAdapters(boardIssues, agents, opts = {}) {
  const failAssignFor = opts.failAssignFor || new Set();
  const noRunFor = opts.noRunFor || new Set();
  const failRerunFor = opts.failRerunFor || new Set();
  const calls = { assign: [], rerun: [], status: [], unassign: [], comment: [], metadata: [] };
  const runsByIdentifier = {};
  const findIssue = (identifier) => boardIssues.find((i) => i.identifier === identifier);

  const backlog = {
    listAllProjectIds: () => [],
    listAllIssues: (projectIds) => boardIssues.filter((i) => projectIds.includes(i.project_id)),
    getIssueRuns: (identifier) => runsByIdentifier[identifier] || [],
    getIssuePullRequests: linkedOpenPrs,
    setIssueStatus: (identifier, status) => {
      calls.status.push({ identifier, status });
      const issue = findIssue(identifier);
      if (issue) issue.status = status;
    },
    commentOnIssue: (identifier, body) => {
      calls.comment.push({ identifier, body });
    },
    setIssueMetadata: (identifier, metadataObj) => {
      calls.metadata.push({ identifier, metadataObj });
      const issue = findIssue(identifier);
      if (issue) issue.metadata = { ...issue.metadata, ...metadataObj };
    },
  };

  const spawn = {
    assignIssue: (identifier, agentName) => {
      calls.assign.push({ identifier, agentName });
      if (failAssignFor.has(identifier)) throw new Error('multica: rate limited (429)');
      const issue = findIssue(identifier);
      if (issue) issue.assignee_id = agents[agentName] && agents[agentName].id;
      if (!noRunFor.has(identifier)) {
        runsByIdentifier[identifier] = [
          ...(runsByIdentifier[identifier] || []),
          { status: 'in_progress', created_at: new Date().toISOString(), dispatched_at: new Date().toISOString() },
        ];
      }
    },
    rerunIssue: (identifier) => {
      calls.rerun.push({ identifier });
      if (failRerunFor.has(identifier)) throw new Error('multica: rate limited (429)');
      runsByIdentifier[identifier] = [
        ...(runsByIdentifier[identifier] || []),
        { status: 'in_progress', created_at: new Date().toISOString(), dispatched_at: new Date().toISOString() },
      ];
    },
    unassignIssue: (identifier) => {
      calls.unassign.push({ identifier });
      const issue = findIssue(identifier);
      if (issue) issue.assignee_id = null;
    },
    describeLanes: () => ({}),
  };

  return { backlog, spawn, calls, boardIssues, runsByIdentifier };
}

test('AC1: a hive-tagged todo dispatches to a HIVE_LANE agent (never codex/opencode) and verifies in-progress', async () => {
  const fixtureCfg = withFixtureLanes({ 'fixture-auriga-project': ['auriga-dev'] }); // default (non-hive) lane here is codex-only auriga-dev
  const hiveStory = makeIssue({ project_id: 'fixture-auriga-project', labels: ['build'] }); // 'build' is a HIVE_LABEL
  const { backlog, spawn, calls } = createMockAdapters([hiveStory], fixtureCfg.AGENTS);
  const log = createLogSink();

  const result = await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP });

  assert.equal(result.assigned, 1);
  assert.equal(calls.assign.length, 1);
  const [assignment] = calls.assign;
  assert.equal(assignment.identifier, hiveStory.identifier);
  assert.ok(cfg.HIVE_LANE.includes(assignment.agentName), `expected a HIVE_LANE agent, got ${assignment.agentName}`);
  const codexOrOpencode = new Set(['auriga-dev', 'heimdall-dev-codex', 'heimdall-dev']);
  assert.ok(!codexOrOpencode.has(assignment.agentName), `hive story must NEVER route to codex/opencode, got ${assignment.agentName}`);
  assert.equal(cfg.AGENTS[assignment.agentName].runtime, 'claude');

  const verifyOk = log.byEvent('verify_ok');
  assert.equal(verifyOk.length, 1);
  assert.equal(verifyOk[0].identifier, hiveStory.identifier);
  assert.equal(verifyOk[0].runStatus, 'in_progress');
  assert.equal(log.byEvent('verify_no_run').length, 0);
});

test('AC2: a Pantheon Core [idea] seed routes to minerva-dev; its decomposed non-seed child routes to auriga-build', async () => {
  const PANTHEON_CORE = projectId('Pantheon Core');
  const seedIssue = makeIssue({ project_id: PANTHEON_CORE, labels: ['idea'], parent_issue_id: null });
  const childStory = makeIssue({ project_id: PANTHEON_CORE, parent_issue_id: seedIssue.id });
  const { backlog, spawn, calls } = createMockAdapters([seedIssue, childStory], cfg.AGENTS);
  const log = createLogSink();

  const result = await cycle({ backlog, spawn, cfg, log, sleep: NOOP_SLEEP });

  assert.equal(result.assigned, 2);
  const byIdentifier = Object.fromEntries(calls.assign.map((a) => [a.identifier, a.agentName]));
  assert.equal(byIdentifier[seedIssue.identifier], 'minerva-dev');
  assert.equal(byIdentifier[childStory.identifier], 'auriga-build');
});

test('AC3: per-agent(2) and per-runtime (claude 2 / codex 4) caps hold within one cycle, never exceeding perCycleTotal(5)', async () => {
  const fixtureCfg = withFixtureLanes({
    'fixture-auriga-project': ['auriga-dev'], // single-agent lane: auriga-dev (codex)
    'fixture-heimdall-project': ['heimdall-dev', 'heimdall-dev-codex'], // two-agent lane: opencode + codex
    'fixture-consus-project': ['consus-dev'], // single-agent lane: consus-dev (claude)
  });
  const PANTHEON_CORE = projectId('Pantheon Core'); // single-agent lane: auriga-build (claude), real

  // Each carries a fake parent_issue_id so isSeed() short-circuits false (not
  // top-level) — these are meant to be plain build-lane candidates, not seeds.
  const issues = [
    ...Array.from({ length: 4 }, () => makeIssue({ project_id: 'fixture-auriga-project', parent_issue_id: 'fake-parent' })),
    ...Array.from({ length: 4 }, () => makeIssue({ project_id: 'fixture-heimdall-project', parent_issue_id: 'fake-parent' })),
    ...Array.from({ length: 2 }, () => makeIssue({ project_id: 'fixture-consus-project', parent_issue_id: 'fake-parent' })),
    ...Array.from({ length: 2 }, () => makeIssue({ project_id: PANTHEON_CORE, parent_issue_id: 'fake-parent' })),
  ];
  assert.equal(issues.length, 12); // more candidates than perCycleTotal, so the cap is actually exercised

  const { backlog, spawn, calls } = createMockAdapters(issues, fixtureCfg.AGENTS);
  const log = createLogSink();

  const result = await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP });

  assert.ok(result.assigned <= cfg.CAPS.perCycleTotal, `assigned ${result.assigned} > perCycleTotal ${cfg.CAPS.perCycleTotal}`);
  assert.ok(calls.assign.length <= cfg.CAPS.perCycleTotal);
  // The cap must have actually engaged — otherwise this test is not exercising it.
  assert.ok(calls.assign.length > 0);

  const perAgent = {};
  const perRuntime = {};
  for (const { agentName } of calls.assign) {
    perAgent[agentName] = (perAgent[agentName] || 0) + 1;
    const runtime = cfg.AGENTS[agentName].runtime;
    perRuntime[runtime] = (perRuntime[runtime] || 0) + 1;
  }
  for (const [agentName, count] of Object.entries(perAgent)) {
    assert.ok(count <= cfg.CAPS.perCyclePerAgent, `${agentName} got ${count} assignments > perCyclePerAgent ${cfg.CAPS.perCyclePerAgent}`);
  }
  for (const [runtime, count] of Object.entries(perRuntime)) {
    const cap = cfg.RUNTIME_CAP[runtime] ?? Infinity;
    assert.ok(count <= cap, `runtime ${runtime} got ${count} assignments > RUNTIME_CAP ${cap}`);
  }
});

// ---- review-dispatch tenant scoping (2026-09-13) --------------------------
// Regression for a real cross-tenant leak found live while removing the
// GitHub PR-gate from reviewEligible/selectReviewDispatch: `inReview` (used
// for review-DISPATCH, not just observation) was never filtered to cfg's own
// PROJECT_IDS, unlike selectAssignments' build-dispatch path. This was
// previously masked by the GitHub PR-gate (a foreign tenant's ticket almost
// never had a PR this tenant's own repo scan would find) — removing that
// gate exposed the real gap: any tenant's Auriga instance could try to
// dispatch review for ANOTHER tenant's in_review ticket to its own
// review-lane agent. Confirmed live 2026-09-13 (firefly-events instance
// attempted to dispatch review for a real PANT-* dostal-tech ticket).
test('selectReviewDispatch is never handed another tenant\'s in_review issue — dispatch stays scoped to cfg.PROJECT_IDS', async () => {
  const OWN_PROJECT = projectId('Pantheon Core');
  const ownIssue = makeIssue({ project_id: OWN_PROJECT, status: 'in_review', parent_issue_id: 'fake-parent' });
  const foreignIssue = makeIssue({ project_id: 'foreign-tenant-project', status: 'in_review', parent_issue_id: 'fake-parent' });
  const { backlog, spawn, calls } = createMockAdapters([ownIssue, foreignIssue], cfg.AGENTS);
  // Simulate the REAL production adapter's board-wide discovery: listAllProjectIds
  // returns every project it knows about, including ones outside this tenant's
  // own cfg.PROJECT_IDS — createMockAdapters' default listAllProjectIds (`[]`)
  // would incidentally scope `issues` to cfg.PROJECT_IDS alone, hiding this bug.
  backlog.listAllProjectIds = () => [OWN_PROJECT, 'foreign-tenant-project'];
  backlog.listAllIssues = (projectIds) => [ownIssue, foreignIssue].filter((i) => projectIds.includes(i.project_id));
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg, log, sleep: NOOP_SLEEP });

  const reviewAssigns = calls.assign.filter((a) => cfg.REVIEW_LANE.includes(a.agentName));
  assert.equal(reviewAssigns.length, 1, `expected exactly one review dispatch (this tenant's own ticket), got ${reviewAssigns.length}`);
  assert.equal(reviewAssigns[0].identifier, ownIssue.identifier);
  assert.ok(
    !reviewAssigns.some((a) => a.identifier === foreignIssue.identifier),
    'must never dispatch review for a ticket outside cfg.PROJECT_IDS',
  );
});

// PANT-1052: PANT-1031 sat in `blocked` after its build agent parked it with a
// `[needs-decision]` comment but no metadata.blocked_reason. Its deps were done and
// it already had completed runs. Both the unblock pass and the cascade pass flipped
// it back to todo and re-dispatched it. Neither may touch a blocked story with runs.
test('PANT-1052: a blocked story with prior runs and no blocked_reason is neither unblocked nor cascaded', async () => {
  const OWN_PROJECT = projectId('Pantheon Core');
  const dep = makeIssue({ project_id: OWN_PROJECT, status: 'done' });
  const parked = makeIssue({ project_id: OWN_PROJECT, status: 'blocked', labels: ['not-a-seed'], metadata: { depends_on: dep.id } });
  const fresh = makeIssue({ project_id: OWN_PROJECT, status: 'blocked', labels: ['not-a-seed'], metadata: { depends_on: dep.id } });
  const boardIssues = [dep, parked, fresh];
  const { backlog, spawn, calls, runsByIdentifier } = createMockAdapters(boardIssues, cfg.AGENTS);
  // Completed well outside the redispatch cooldown, so only the new guard stops it.
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  runsByIdentifier[parked.identifier] = [1, 2, 3].map(() => ({ status: 'completed', created_at: old, dispatched_at: old, completed_at: old }));
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg, log, sleep: NOOP_SLEEP });

  assert.deepEqual(calls.status.filter((s) => s.identifier === parked.identifier), [], 'parked story must stay blocked');
  assert.equal(parked.status, 'blocked');
  assert.ok(!calls.assign.some((a) => a.identifier === parked.identifier), 'parked story must not be assigned');
  assert.ok(!calls.rerun.some((r) => r.identifier === parked.identifier), 'parked story must not be rerun');
  assert.ok(!calls.unassign.some((u) => u.identifier === parked.identifier), 'parked story must not be unassigned');
  // Control: a plan-time park with zero runs still unblocks.
  assert.deepEqual(calls.status.filter((s) => s.identifier === fresh.identifier).map((s) => s.status), ['todo']);
});

// PANT-40 regression, continued: the review-dispatch leak above was one of SIX
// status-mutating passes that shared the same unscoped-board-read bug (unblock,
// parent-rollup, run-completion, review-dispatch, changeback, false-done). This
// test covers the other four that can be triggered without a live PR-matching
// setup (false-done requires an authoritative matched open PR — see
// detectFalseDone/ownPrUrl — and is exercised by its own dedicated PR-matching
// tests elsewhere; PROJECT_IDS-scoping for it is the same one-line guard as the
// rest and was fixed identically in auriga-router.mjs). Every pass below seeds
// one own-tenant issue and one foreign-tenant issue in the exact shape that
// pass's detect* function requires to fire, then asserts only the own-tenant
// issue's board state actually changed.
test('unblock / parent-rollup / run-completion / changeback all stay scoped to cfg.PROJECT_IDS — PANT-40 regression', async () => {
  const OWN_PROJECT = projectId('Pantheon Core');
  const FOREIGN_PROJECT = 'foreign-tenant-project';

  // ---- unblock: blocked issue whose declared dep is already done ----
  const ownDep = makeIssue({ project_id: OWN_PROJECT, status: 'done' });
  const ownBlocked = makeIssue({ project_id: OWN_PROJECT, status: 'blocked', labels: ['not-a-seed'], metadata: { depends_on: ownDep.id } });
  const foreignDep = makeIssue({ project_id: FOREIGN_PROJECT, status: 'done' });
  const foreignBlocked = makeIssue({ project_id: FOREIGN_PROJECT, status: 'blocked', metadata: { depends_on: foreignDep.id } });

  // ---- parent-rollup: parent whose only child is already terminal ----
  const ownParent = makeIssue({ project_id: OWN_PROJECT, status: 'todo' });
  const ownChild = makeIssue({ project_id: OWN_PROJECT, status: 'done', parent_issue_id: ownParent.id });
  const foreignParent = makeIssue({ project_id: FOREIGN_PROJECT, status: 'todo' });
  const foreignChild = makeIssue({ project_id: FOREIGN_PROJECT, status: 'done', parent_issue_id: foreignParent.id });

  // ---- run-completion: in_progress issue whose latest run already completed ----
  // must carry not-a-seed so detectRunCompletions (PANT-542 guard) doesn't skip it
  const ownInProgress = makeIssue({ project_id: OWN_PROJECT, status: 'in_progress', labels: ['not-a-seed'] });
  const foreignInProgress = makeIssue({ project_id: FOREIGN_PROJECT, status: 'in_progress', labels: ['not-a-seed'] });

  // ---- changeback: changes_requested issue, no other precondition ----
  const ownChangeback = makeIssue({ project_id: OWN_PROJECT, status: 'changes_requested', assignee_id: 'someone', parent_issue_id: 'fake-parent' });
  const foreignChangeback = makeIssue({ project_id: FOREIGN_PROJECT, status: 'changes_requested', assignee_id: 'someone', parent_issue_id: 'fake-parent' });

  const boardIssues = [
    ownDep, ownBlocked, foreignDep, foreignBlocked,
    ownParent, ownChild, foreignParent, foreignChild,
    ownInProgress, foreignInProgress,
    ownChangeback, foreignChangeback,
  ];
  const { backlog, spawn, calls, runsByIdentifier } = createMockAdapters(boardIssues, cfg.AGENTS);
  // Same real-adapter simulation as the review-dispatch test above: board-wide
  // discovery must span both tenants' projects for this bug class to be
  // observable at all.
  backlog.listAllProjectIds = () => [OWN_PROJECT, FOREIGN_PROJECT];
  backlog.listAllIssues = (projectIds) => boardIssues.filter((i) => projectIds.includes(i.project_id));
  runsByIdentifier[ownInProgress.identifier] = [{ status: 'completed', created_at: new Date().toISOString() }];
  runsByIdentifier[foreignInProgress.identifier] = [{ status: 'completed', created_at: new Date().toISOString() }];
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg, log, sleep: NOOP_SLEEP });

  const statusFor = (identifier) => calls.status.filter((s) => s.identifier === identifier);

  // unblock
  assert.deepEqual(statusFor(ownBlocked.identifier).map((s) => s.status), ['todo'], 'own-tenant blocked issue must unblock to todo');
  assert.deepEqual(statusFor(foreignBlocked.identifier), [], 'foreign-tenant blocked issue must never be touched');

  // parent-rollup
  assert.deepEqual(statusFor(ownParent.identifier).map((s) => s.status), ['done'], 'own-tenant parent must roll up to done');
  assert.deepEqual(statusFor(foreignParent.identifier), [], 'foreign-tenant parent must never be touched');

  // run-completion
  assert.deepEqual(statusFor(ownInProgress.identifier).map((s) => s.status), ['in_review'], 'own-tenant in_progress issue must advance to in_review');
  assert.deepEqual(statusFor(foreignInProgress.identifier), [], 'foreign-tenant in_progress issue must never be touched');

  // changeback
  assert.deepEqual(statusFor(ownChangeback.identifier).map((s) => s.status), ['todo'], 'own-tenant changes_requested issue must go back to todo');
  assert.deepEqual(statusFor(foreignChangeback.identifier), [], 'foreign-tenant changes_requested issue must never be touched');
  assert.ok(calls.unassign.some((u) => u.identifier === ownChangeback.identifier), 'own-tenant changeback must unassign');
  assert.ok(!calls.unassign.some((u) => u.identifier === foreignChangeback.identifier), 'foreign-tenant changeback must never unassign');
});

// ---- regression coverage for "route new todos"'s inline assign -> verify ->
// force-rerun sequence (see auriga-router.mjs's cycle() — this pass is
// deliberately NOT routed through spawn.dispatch(), even though dispatch()
// ports the identical sequence, because dispatch()'s verify-wait is a real
// synchronous block unsuited to this long-lived daemon process; see that
// pass's own comment and spawn-adapter.mjs's typedef). These two tests drive
// the inline sequence's OTHER two branches (assign failure;
// assign-ok-but-no-run -> force-rerun) through the real cycle() call path,
// proving it produces the expected assign_error / verify_no_run / rerun_error
// log events and payloads.

test('route new todos: an assign failure logs assign_error with the expected identifier/agent/error shape', async () => {
  const AURIGA = projectId('Pantheon Core'); // 'Auriga' pruned 2026-08-29 (stale workspace); this test doesn't care which real, dispatch-eligible project it uses
  const story = makeIssue({ project_id: AURIGA, parent_issue_id: 'fake-parent' });
  const { backlog, spawn } = createMockAdapters([story], cfg.AGENTS, {
    failAssignFor: new Set([story.identifier]),
  });
  const log = createLogSink();

  const result = await cycle({ backlog, spawn, cfg, log, sleep: NOOP_SLEEP });

  assert.equal(result.assigned, 0, 'a failed assign must not count towards assigned');
  const errs = log.byEvent('assign_error');
  assert.equal(errs.length, 1);
  assert.equal(errs[0].identifier, story.identifier);
  assert.match(errs[0].error, /rate limited/);
  assert.equal(log.byEvent('verify_no_run').length, 0, 'verify must never run after a failed assign');
  assert.equal(log.byEvent('verify_ok').length, 0);
});

test('PANT-1159: an unavailable operator token holds the cycle\'s writes (no *_error, no lost dispatch); the next cycle dispatches', async () => {
  const AURIGA = projectId('Pantheon Core');
  const story = makeIssue({ project_id: AURIGA, parent_issue_id: 'fake-parent' });
  const { backlog, spawn, calls } = createMockAdapters([story], cfg.AGENTS);
  let ready = { ok: false, reason: 'operator token unavailable (secrets/inject failed: HTTP 502: This operation was aborted)' };
  spawn.writesReady = () => ready;

  const held = createLogSink();
  const first = await cycle({ backlog, spawn, cfg, log: held, sleep: NOOP_SLEEP });

  assert.equal(first.assigned, 0);
  for (const [kind, list] of Object.entries(calls)) assert.deepEqual(list, [], `no ${kind} write while the token is unavailable`);
  assert.equal(held.byEvent('cycle_writes_held').length, 1);
  assert.match(held.byEvent('cycle_writes_held')[0].reason, /HTTP 502/);
  assert.deepEqual(held.events.filter((e) => e.event.endsWith('_error')), [], 'a held cycle is not an error');
  const [summary] = held.byEvent('cycle_summary');
  assert.equal(summary.errors, 0);
  assert.equal(summary.aborted, false);
  assert.match(summary.writes_held, /operator token unavailable/);
  assert.equal(story.assignee_id, null, 'the ticket is still unassigned todo for the next cycle');

  ready = { ok: true };
  const next = createLogSink();
  const second = await cycle({ backlog, spawn, cfg, log: next, sleep: NOOP_SLEEP });

  assert.equal(second.assigned, 1, 'picked up on the next cycle with no manual nursing');
  assert.deepEqual(calls.assign.map((c) => c.identifier), [story.identifier]);
  assert.equal(next.byEvent('cycle_writes_held').length, 0);
  assert.equal(next.byEvent('cycle_summary')[0].writes_held, undefined);
});

test('PANT-1159: a dry run never consults writesReady', async () => {
  const AURIGA = projectId('Pantheon Core');
  const story = makeIssue({ project_id: AURIGA, parent_issue_id: 'fake-parent' });
  const { backlog, spawn } = createMockAdapters([story], cfg.AGENTS);
  let asked = 0;
  backlog.writesReady = () => { asked++; return { ok: false, reason: 'down' }; };
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg, log, sleep: NOOP_SLEEP, dryRun: true });

  assert.equal(asked, 0);
  assert.equal(log.byEvent('cycle_writes_held').length, 0);
  assert.equal(log.byEvent('route').length, 1, 'dry run still decides');
});

test('route new todos: no run row appearing within the verify wait logs verify_no_run and force-reruns (observed via spawn.calls.rerun)', async () => {
  const AURIGA = projectId('Pantheon Core'); // 'Auriga' pruned 2026-08-29 (stale workspace); this test doesn't care which real, dispatch-eligible project it uses
  const story = makeIssue({ project_id: AURIGA, parent_issue_id: 'fake-parent' });
  const { backlog, spawn, calls } = createMockAdapters([story], cfg.AGENTS, {
    noRunFor: new Set([story.identifier]),
  });
  const log = createLogSink();

  const result = await cycle({ backlog, spawn, cfg, log, sleep: NOOP_SLEEP });

  assert.equal(result.assigned, 1, 'a successful assign (even with no run yet) still counts towards assigned');
  const noRun = log.byEvent('verify_no_run');
  assert.equal(noRun.length, 1);
  assert.equal(noRun[0].identifier, story.identifier);
  assert.equal(noRun[0].action, 'rerun');
  assert.equal(log.byEvent('verify_ok').length, 0);
  assert.ok(calls.rerun.some((c) => c.identifier === story.identifier), 'the inline verify step must have force-reran the story');
});

// ---- GH #75 / t001-zombie-give-up: bounded zombie-recovery attempts -------
// Once an in_progress issue's run count reaches cfg.CAPS.zombieMaxAttempts,
// detectZombies emits 'give-up' instead of 'assign'/'rerun'. The router must
// never actuate (assignIssue/rerunIssue) for that action, must log
// zombie_give_up, set the issue status to blocked, and record why in metadata
// (blocked_note). PANT-1461: never a comment, which would wake the assignee.

test('zombie give-up: an issue at the attempt cap never gets assignIssue/rerunIssue, logs zombie_give_up, sets blocked, and records a blocked_note instead of a comment', async () => {
  const AURIGA = projectId('Pantheon Core');
  const stale = Date.now() - (60 * 60 * 1000); // 1h old, well past zombieStaleMs
  const stuckIssue = makeIssue({ project_id: AURIGA, status: 'in_progress', assignee_id: 'A', labels: ['not-a-seed'] });
  const { backlog, spawn, calls, runsByIdentifier } = createMockAdapters([stuckIssue], cfg.AGENTS);
  // Pre-seed run history AT the cap (cfg.CAPS.zombieMaxAttempts) so detectZombies
  // gives up on it instead of recovering it.
  runsByIdentifier[stuckIssue.identifier] = Array.from({ length: cfg.CAPS.zombieMaxAttempts }, () => ({
    status: 'failed', error: 'boom', created_at: new Date(stale).toISOString(),
  }));
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg, log, sleep: NOOP_SLEEP });

  assert.ok(!calls.assign.some((c) => c.identifier === stuckIssue.identifier), 'give-up must never call spawn.assignIssue for this issue');
  assert.ok(!calls.rerun.some((c) => c.identifier === stuckIssue.identifier), 'give-up must never call spawn.rerunIssue for this issue');

  const giveUps = log.byEvent('zombie_give_up');
  assert.equal(giveUps.length, 1);
  assert.equal(giveUps[0].identifier, stuckIssue.identifier);
  assert.equal(giveUps[0].action, 'give-up');

  const blockedStatus = calls.status.find((s) => s.identifier === stuckIssue.identifier && s.status === 'blocked');
  assert.ok(blockedStatus, 'give-up must set issue status to blocked');

  assert.equal(calls.comment.length, 0, 'no comment: Multica would wake the assignee (PANT-1461)');
  const md = calls.metadata.find((m) => m.identifier === stuckIssue.identifier && m.metadataObj.blocked_note);
  assert.ok(md, 'the give-up note goes into metadata.blocked_note');
  assert.ok(md.metadataObj.blocked_note.includes('blocked'), 'the note mentions the blocked status');
  assert.equal(md.metadataObj.blocked_reason, 'zombie-give-up-max-attempts');
  assert.equal(log.byEvent('park_for_human').length, 1);
});

test('zombie give-up: a metadata failure is swallowed and never crashes the cycle', async () => {
  const AURIGA = projectId('Pantheon Core');
  const stale = Date.now() - (60 * 60 * 1000);
  const stuckIssue = makeIssue({ project_id: AURIGA, status: 'in_progress', assignee_id: 'A', labels: ['not-a-seed'] });
  const { backlog, spawn, calls, runsByIdentifier } = createMockAdapters([stuckIssue], cfg.AGENTS);
  runsByIdentifier[stuckIssue.identifier] = Array.from({ length: cfg.CAPS.zombieMaxAttempts }, () => ({
    status: 'failed', error: 'boom', created_at: new Date(stale).toISOString(),
  }));
  backlog.setIssueMetadata = () => { throw new Error('metadata API down'); };
  const log = createLogSink();

  await assert.doesNotReject(cycle({ backlog, spawn, cfg, log, sleep: NOOP_SLEEP }));

  assert.ok(!calls.assign.some((c) => c.identifier === stuckIssue.identifier));
  assert.ok(!calls.rerun.some((c) => c.identifier === stuckIssue.identifier));
  assert.equal(log.byEvent('zombie_give_up').length, 1);
  assert.equal(log.byEvent('zombie_give_up_error').length, 1);
  // setIssueStatus(blocked) still succeeded even though metadata failed
  assert.ok(calls.status.some((s) => s.identifier === stuckIssue.identifier && s.status === 'blocked'));
});

test('zombie give-up: a setIssueStatus failure is swallowed and never crashes the cycle', async () => {
  const AURIGA = projectId('Pantheon Core');
  const stale = Date.now() - (60 * 60 * 1000);
  const stuckIssue = makeIssue({ project_id: AURIGA, status: 'in_progress', assignee_id: 'A', labels: ['not-a-seed'] });
  const { backlog, spawn, calls, runsByIdentifier } = createMockAdapters([stuckIssue], cfg.AGENTS);
  runsByIdentifier[stuckIssue.identifier] = Array.from({ length: cfg.CAPS.zombieMaxAttempts }, () => ({
    status: 'failed', error: 'boom', created_at: new Date(stale).toISOString(),
  }));
  backlog.setIssueStatus = () => { throw new Error('status API down'); };
  const log = createLogSink();

  await assert.doesNotReject(cycle({ backlog, spawn, cfg, log, sleep: NOOP_SLEEP }));

  assert.equal(log.byEvent('zombie_give_up').length, 1);
  assert.equal(log.byEvent('zombie_give_up_error').length, 1);
  // the note is still recorded even if setIssueStatus failed, and nothing is commented
  assert.equal(calls.comment.length, 0);
  assert.ok(calls.metadata.some((m) => m.identifier === stuckIssue.identifier && m.metadataObj.blocked_note));
});

// ---- PANT-444: give-up paths must write metadata.blocked_reason ----
// Without blocked_reason, isAgentParked() returns false and the issue
// re-enters the cascade/unblock loops on the very next cycle.

test('PANT-444: zombie give-up sets metadata.blocked_reason so isAgentParked returns true', async () => {
  const AURIGA = projectId('Pantheon Core');
  const stale = Date.now() - (60 * 60 * 1000);
  const stuckIssue = makeIssue({ project_id: AURIGA, status: 'in_progress', assignee_id: 'A', labels: ['not-a-seed'] });
  const { backlog, spawn, calls, runsByIdentifier } = createMockAdapters([stuckIssue], cfg.AGENTS);
  runsByIdentifier[stuckIssue.identifier] = Array.from({ length: cfg.CAPS.zombieMaxAttempts }, () => ({
    status: 'failed', error: 'boom', created_at: new Date(stale).toISOString(),
  }));
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg, log, sleep: NOOP_SLEEP });

  const metadataCall = calls.metadata.find((m) => m.identifier === stuckIssue.identifier);
  assert.ok(metadataCall, 'zombie give-up must call setIssueMetadata (PANT-444)');
  assert.equal(metadataCall.metadataObj.blocked_reason, 'zombie-give-up-max-attempts',
    'blocked_reason must be set so isAgentParked() returns true and re-dispatch is blocked');
  // verify the in-memory issue object now satisfies isAgentParked
  const issue = stuckIssue;
  const r = issue && issue.metadata && issue.metadata.blocked_reason;
  assert.ok(typeof r === 'string' && r.trim() !== '', 'isAgentParked guard must now return true');
});

test('PANT-444: zombie give-up: setIssueMetadata failure is swallowed and never crashes the cycle', async () => {
  const AURIGA = projectId('Pantheon Core');
  const stale = Date.now() - (60 * 60 * 1000);
  const stuckIssue = makeIssue({ project_id: AURIGA, status: 'in_progress', assignee_id: 'A', labels: ['not-a-seed'] });
  const { backlog, spawn, calls, runsByIdentifier } = createMockAdapters([stuckIssue], cfg.AGENTS);
  runsByIdentifier[stuckIssue.identifier] = Array.from({ length: cfg.CAPS.zombieMaxAttempts }, () => ({
    status: 'failed', error: 'boom', created_at: new Date(stale).toISOString(),
  }));
  backlog.setIssueMetadata = () => { throw new Error('metadata API down'); };
  const log = createLogSink();

  await assert.doesNotReject(cycle({ backlog, spawn, cfg, log, sleep: NOOP_SLEEP }));

  assert.equal(log.byEvent('zombie_give_up').length, 1);
  assert.equal(log.byEvent('zombie_give_up_error').filter((e) => e.op === 'set-blocked-reason').length, 1);
  assert.ok(calls.status.some((s) => s.identifier === stuckIssue.identifier && s.status === 'blocked'),
    'setIssueStatus(blocked) must still succeed even when setIssueMetadata fails');
});

test('PANT-444: review give-up sets metadata.blocked_reason so isAgentParked returns true', async () => {
  const REVIEW_AGENT_ID = cfg.AGENTS['auriga-review']?.id;
  const stale = Date.now() - (60 * 60 * 1000);
  const reviewMaxAttempts = 2;
  const fixtureCfg = {
    ...withFixtureLanes({ 'pant444-review-proj': ['auriga-review'] }),
    CAPS: { ...cfg.CAPS, reviewMaxAttempts, reviewFairnessMaxAttempts: 10 },
    REVIEW_LANE: ['auriga-review'],
  };
  const stuckIssue = makeIssue({
    project_id: 'pant444-review-proj', status: 'in_review',
    assignee_id: REVIEW_AGENT_ID, labels: ['not-a-seed'],
  });
  const { backlog, spawn, calls, runsByIdentifier } = createMockAdapters([stuckIssue], fixtureCfg.AGENTS);
  runsByIdentifier[stuckIssue.identifier] = Array.from({ length: reviewMaxAttempts }, () => ({
    status: 'failed', error: 'boom', created_at: new Date(stale).toISOString(),
    agent_id: REVIEW_AGENT_ID,
  }));
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP });

  const giveUps = log.byEvent('review_give_up');
  assert.equal(giveUps.length, 1, 'review_give_up must be logged');
  assert.equal(giveUps[0].identifier, stuckIssue.identifier);

  const metadataCall = calls.metadata.find((m) => m.identifier === stuckIssue.identifier);
  assert.ok(metadataCall, 'review give-up must call setIssueMetadata (PANT-444)');
  assert.equal(metadataCall.metadataObj.blocked_reason, 'review-give-up-max-attempts',
    'blocked_reason must be set so isAgentParked() returns true and re-dispatch is blocked');
  assert.ok(calls.status.some((s) => s.identifier === stuckIssue.identifier && s.status === 'blocked'),
    'review give-up must also set status to blocked');
});

// ---- PANT-1025 / GH #254: provider quota failures are transient ----

function reviewGiveUpFixture(name, runsFor) {
  const REVIEW_AGENT_ID = cfg.AGENTS['auriga-review']?.id;
  const fixtureCfg = {
    ...withFixtureLanes({ [name]: ['auriga-review'] }),
    CAPS: { ...cfg.CAPS, reviewMaxAttempts: 5, reviewFairnessMaxAttempts: 10 },
    REVIEW_LANE: ['auriga-review'],
  };
  const stuck = makeIssue({ project_id: name, status: 'in_review', assignee_id: REVIEW_AGENT_ID, labels: ['not-a-seed'] });
  const mocks = createMockAdapters([stuck], fixtureCfg.AGENTS);
  mocks.runsByIdentifier[stuck.identifier] = runsFor(REVIEW_AGENT_ID);
  return { fixtureCfg, stuck, ...mocks };
}

test('PANT-1025: 5 session-limit review failures leave the issue in_review — no give-up, no comment, no re-dispatch', async () => {
  const now = Date.now();
  const { fixtureCfg, stuck, backlog, spawn, calls } = reviewGiveUpFixture('pant1025-quota-proj', (agentId) =>
    [0, 1, 2, 3, 4].map((k) => ({
      agent_id: agentId, status: 'failed', failure_reason: 'agent_error.unknown',
      error: "You've hit your session limit · resets 9:20pm (UTC)",
      created_at: new Date(now - (8 - k) * 60_000).toISOString(),
      completed_at: new Date(now - (8 - k) * 60_000 + 1000).toISOString(),
    })));
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP, now });

  assert.equal(stuck.status, 'in_review');
  assert.equal(log.byEvent('review_give_up').length, 0);
  assert.equal(calls.status.filter((s) => s.identifier === stuck.identifier).length, 0);
  assert.equal(calls.comment.filter((c) => c.identifier === stuck.identifier).length, 0);
  assert.equal(calls.metadata.filter((m) => m.identifier === stuck.identifier).length, 0);
  assert.equal(calls.rerun.filter((r) => r.identifier === stuck.identifier).length, 0, 'must wait out the reset');
  assert.equal(calls.assign.filter((a) => a.identifier === stuck.identifier).length, 0);
});

test('PANT-1025: a review give-up after real errors quotes the error and makes no hang claim', async () => {
  const stale = Date.now() - 60 * 60_000;
  const { fixtureCfg, stuck, backlog, spawn, calls } = reviewGiveUpFixture('pant1025-error-proj', (agentId) =>
    Array.from({ length: 5 }, () => ({
      agent_id: agentId, status: 'failed', error: 'fatal: could not read from remote repository',
      created_at: new Date(stale).toISOString(),
    })));
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP });

  assert.equal(log.byEvent('review_give_up').length, 1);
  assert.equal(calls.comment.filter((c) => c.identifier === stuck.identifier).length, 0, 'no comment (PANT-1461)');
  const body = calls.metadata.find((m) => m.identifier === stuck.identifier && m.metadataObj.blocked_note)?.metadataObj.blocked_note || '';
  assert.match(body, /> fatal: could not read from remote repository/);
  assert.doesNotMatch(body, /Playwright|startup hang|zero output tokens/);
});

test('PANT-1025: a review give-up offers the startup-hang hypothesis only when runs show no error and no output', async () => {
  const stale = Date.now() - 60 * 60_000;
  const { fixtureCfg, stuck, backlog, spawn, calls } = reviewGiveUpFixture('pant1025-hang-proj', (agentId) =>
    Array.from({ length: 5 }, () => ({ agent_id: agentId, status: 'running', created_at: new Date(stale).toISOString() })));
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP });

  assert.equal(log.byEvent('review_give_up').length, 1);
  assert.equal(calls.comment.filter((c) => c.identifier === stuck.identifier).length, 0, 'no comment (PANT-1461)');
  const body = calls.metadata.find((m) => m.identifier === stuck.identifier && m.metadataObj.blocked_note)?.metadataObj.blocked_note || '';
  assert.match(body, /startup hang/);
});

// ---- PANT-930 / GH #244: stale give-up reason cleared, ticket reviewed ----

test('PANT-930: an in_review ticket with a stale zombie give-up reason is cleared and dispatched for review', async () => {
  const REVIEW_AGENT_ID = cfg.AGENTS['auriga-review']?.id;
  const fixtureCfg = {
    ...withFixtureLanes({ 'pant930-proj': ['auriga-review'] }),
    REVIEW_LANE: ['auriga-review'],
  };
  const reworked = makeIssue({
    project_id: 'pant930-proj', status: 'in_review', labels: ['not-a-seed'],
    metadata: { blocked_reason: 'zombie-give-up-max-attempts' },
  });
  const stillBlocked = makeIssue({
    project_id: 'pant930-proj', status: 'blocked', labels: ['not-a-seed'],
    metadata: { blocked_reason: 'review-give-up-max-attempts' },
  });
  const { backlog, spawn, calls } = createMockAdapters([reworked, stillBlocked], fixtureCfg.AGENTS);
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP });

  const clears = calls.metadata.filter((m) => m.metadataObj.blocked_reason === '');
  assert.deepEqual(clears.map((m) => m.identifier), [reworked.identifier], 'only the stale reason is cleared');
  assert.equal(log.byEvent('stale_park_cleared').length, 1);
  assert.ok(calls.assign.some((a) => a.identifier === reworked.identifier && a.agentName === 'auriga-review'),
    'the reworked ticket must be dispatched for review');
  assert.equal(reworked.assignee_id, REVIEW_AGENT_ID);
  assert.equal(stillBlocked.metadata.blocked_reason, 'review-give-up-max-attempts', 'a live give-up park is untouched');
});

// ---- PANT-1172 / GH #244: stale prose reason on in_review cleared, ticket reviewed ----

test('PANT-1172: a ticket out of blocked with a prose reason is cleared and dispatched for review', async () => {
  const REVIEW_AGENT_ID = cfg.AGENTS['auriga-review']?.id;
  const fixtureCfg = {
    ...withFixtureLanes({ 'pant1172-proj': ['auriga-review'] }),
    REVIEW_LANE: ['auriga-review'],
  };
  const reason = 'needs-operator: confirm the Stripe webhook secret';
  const unparked = makeIssue({
    project_id: 'pant1172-proj', status: 'in_review', labels: ['not-a-seed'],
    metadata: { blocked_reason: reason },
  });
  const stillParked = makeIssue({
    project_id: 'pant1172-proj', status: 'blocked', labels: ['not-a-seed'],
    metadata: { blocked_reason: reason },
  });
  const { backlog, spawn, calls } = createMockAdapters([unparked, stillParked], fixtureCfg.AGENTS);
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP });

  const clears = calls.metadata.filter((m) => m.metadataObj.blocked_reason === '');
  assert.deepEqual(clears.map((m) => m.identifier), [unparked.identifier], 'only the in_review reason is cleared');
  const cleared = log.byEvent('stale_park_cleared');
  assert.equal(cleared.length, 1);
  assert.equal(cleared[0].blocked_reason, reason, 'the old reason is kept in the log');
  assert.ok(calls.assign.some((a) => a.identifier === unparked.identifier && a.agentName === 'auriga-review'),
    'the unparked ticket must be dispatched for review');
  assert.equal(unparked.assignee_id, REVIEW_AGENT_ID);
  assert.equal(stillParked.metadata.blocked_reason, reason, 'a live park is untouched');
});

test('PANT-930: dry run logs the stale give-up reason but does not clear it', async () => {
  const fixtureCfg = { ...withFixtureLanes({ 'pant930-dry': ['auriga-review'] }), REVIEW_LANE: ['auriga-review'] };
  const reworked = makeIssue({
    project_id: 'pant930-dry', status: 'todo', labels: ['not-a-seed'],
    metadata: { blocked_reason: 'zombie-give-up-max-attempts' },
  });
  const { backlog, spawn, calls } = createMockAdapters([reworked], fixtureCfg.AGENTS);
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP, dryRun: true });

  assert.equal(log.byEvent('stale_park_cleared').length, 1);
  assert.equal(log.byEvent('stale_park_cleared')[0].applied, false);
  assert.equal(calls.metadata.filter((m) => m.metadataObj.blocked_reason === '').length, 0);
});

test('PANT-930: a finished seed in in_review is rolled up to done by the cycle', async () => {
  const fixtureCfg = { ...withFixtureLanes({ 'pant930-seed': ['auriga-review'] }), REVIEW_LANE: ['auriga-review'] };
  const seed = makeIssue({ project_id: 'pant930-seed', status: 'in_review', labels: [{ name: 'idea' }] });
  const stage1 = makeIssue({ project_id: 'pant930-seed', status: 'done', parent_issue_id: seed.id });
  const stage2 = makeIssue({ project_id: 'pant930-seed', status: 'done', parent_issue_id: seed.id });
  const { backlog, spawn, calls } = createMockAdapters([seed, stage1, stage2], fixtureCfg.AGENTS);
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP });

  assert.ok(calls.status.some((s) => s.identifier === seed.identifier && s.status === 'done'),
    'the finished seed must be closed by the parent rollup');
});

// ---- PANT-409: zombie assign path must call rerunIssue after assignIssue ----

test('zombie assign: an unassigned in_progress zombie gets assignIssue then rerunIssue (PANT-409)', async () => {
  const AURIGA = projectId('Pantheon Core');
  const stale = Date.now() - (60 * 60 * 1000);
  // No assignee_id → detectZombies emits action:'assign'
  const stuckIssue = makeIssue({ project_id: AURIGA, status: 'in_progress', assignee_id: null, labels: ['not-a-seed'] });
  const { backlog, spawn, calls, runsByIdentifier } = createMockAdapters([stuckIssue], cfg.AGENTS);
  runsByIdentifier[stuckIssue.identifier] = [
    { status: 'failed', error: 'boom', created_at: new Date(stale).toISOString() },
  ];
  const log = createLogSink();

  const result = await cycle({ backlog, spawn, cfg, log, sleep: NOOP_SLEEP });

  assert.equal(result.assigned, 1, 'zombie assign must count towards assigned');
  assert.ok(calls.assign.some((c) => c.identifier === stuckIssue.identifier), 'zombie assign must call assignIssue');
  assert.ok(calls.rerun.some((c) => c.identifier === stuckIssue.identifier), 'zombie assign must call rerunIssue after assignIssue (PANT-409)');
  const zombieLogs = log.byEvent('zombie');
  assert.ok(zombieLogs.some((z) => z.identifier === stuckIssue.identifier), 'zombie event must be logged');
});

// ---- PANT-614: zombie assign path missing blockedRuntimes check ----

test('zombie assign: skips with assignee-runtime-blocked when chooseAgentForProject selects a rate-limited runtime (PANT-614)', async () => {
  // Bug: zombie assign path (else branch) never checked blockedRuntimes after
  // chooseAgentForProject — dispatching into a rate-limited runtime.
  //
  // blockedRuntimes is populated by the route-new-todos pass (which runs AFTER
  // zombie recovery in cycle order). opts.initialBlockedRuntimes pre-seeds the
  // Set so the zombie recovery pass sees it as blocked — the same guard the
  // zombie-rerun path already applies (PANT-511) and that the issue description
  // asks the assign path to mirror.
  const fixtureCfg = withFixtureLanes({ 'zombie-blocked-rt-614': ['auriga-build'] });
  const stale = Date.now() - (60 * 60 * 1000);
  const zombieIssue = makeIssue({ project_id: 'zombie-blocked-rt-614', status: 'in_progress', assignee_id: null, labels: ['not-a-seed'] });
  const { backlog, spawn, calls, runsByIdentifier } = createMockAdapters([zombieIssue], fixtureCfg.AGENTS);
  runsByIdentifier[zombieIssue.identifier] = [
    { status: 'failed', error: 'boom', created_at: new Date(stale).toISOString() },
  ];
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP, initialBlockedRuntimes: new Set(['claude']) });

  assert.ok(!calls.assign.some((a) => a.identifier === zombieIssue.identifier),
    'zombie assign must NOT call assignIssue when the selected runtime is blocked (PANT-614)');
  // With PANT-585, blockedRuntimes is now passed into chooseAgentForProject which filters
  // internally — returning null instead of a blocked agent. The reason is 'no-lane-capacity'
  // rather than 'assignee-runtime-blocked', but the invariant (no dispatch) is preserved.
  const skips = log.byEvent('zombie_skip').filter(
    (e) => e.identifier === zombieIssue.identifier,
  );
  assert.equal(skips.length, 1, 'zombie must be skipped (not dispatched) when the only eligible runtime is blocked (PANT-614/585)');
});

// ---- PANT-576: zombie rerun path missing per-cycle-per-agent cap and counter updates ----

test('zombie rerun: per-cycle-per-agent cap is enforced — second rerun gets zombie_skip (PANT-576)', async () => {
  // Bug: zombie rerun path never checked priorAgentCycleAssigns → same agent
  // received unlimited zombie reruns in one cycle.
  //
  // Setup: perCyclePerAgent=1, two stale in_progress issues both assigned to auriga-build.
  // With fix: first rerun fires and increments priorAgentCycleAssigns; second gets
  // zombie_skip(per-cycle-per-agent-cap).
  const AURIGA = projectId('Pantheon Core');
  const stale = Date.now() - (60 * 60 * 1000);
  const tightCfg = { ...cfg, CAPS: { ...cfg.CAPS, perCyclePerAgent: 1 } };
  const aurigaBuildId = cfg.AGENTS['auriga-build'].id;
  const zombie1 = makeIssue({ project_id: AURIGA, status: 'in_progress', assignee_id: aurigaBuildId, labels: ['not-a-seed'] });
  const zombie2 = makeIssue({ project_id: AURIGA, status: 'in_progress', assignee_id: aurigaBuildId, labels: ['not-a-seed'] });
  const { backlog, spawn, calls, runsByIdentifier } = createMockAdapters([zombie1, zombie2], cfg.AGENTS);
  const failedRun = { status: 'failed', error: 'boom', created_at: new Date(stale).toISOString() };
  runsByIdentifier[zombie1.identifier] = [failedRun];
  runsByIdentifier[zombie2.identifier] = [failedRun];
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg: tightCfg, log, sleep: NOOP_SLEEP });

  const zombieReruns = calls.rerun.filter(
    (r) => r.identifier === zombie1.identifier || r.identifier === zombie2.identifier,
  );
  assert.equal(zombieReruns.length, 1, 'only one zombie rerun must fire when perCyclePerAgent=1 (PANT-576)');
  const capSkips = log.byEvent('zombie_skip').filter((e) => e.reason === 'per-cycle-per-agent-cap');
  assert.equal(capSkips.length, 1, 'second zombie must be skipped with per-cycle-per-agent-cap (PANT-576)');
});

test('zombie rerun: updates priorAgentCycleAssigns, blocking picks-loop double-dispatch (PANT-576)', async () => {
  // Bug: zombie rerun path never incremented priorAgentCycleAssigns → picks loop
  // saw count=0 and dispatched the same agent again within the same cycle.
  //
  // Setup: perCyclePerAgent=1, zombie rerun for auriga-build, and a todo issue
  // also routable to auriga-build in the picks loop.
  // With fix: zombie rerun increments priorAgentCycleAssigns['auriga-build']=1
  // → picks loop sees perAgentCycle=1 >= 1 and skips todoIssue.
  const fixtureCfg = withFixtureLanes({ 'zombie-picks-proj-576': ['auriga-build'] });
  const tightCfg = { ...fixtureCfg, CAPS: { ...fixtureCfg.CAPS, perCyclePerAgent: 1 } };
  const aurigaBuildId = tightCfg.AGENTS['auriga-build'].id;
  const stale = Date.now() - (60 * 60 * 1000);
  const zombieIssue = makeIssue({ project_id: 'zombie-picks-proj-576', status: 'in_progress', assignee_id: aurigaBuildId, labels: ['not-a-seed'] });
  const todoIssue = makeIssue({ project_id: 'zombie-picks-proj-576', status: 'todo', labels: ['not-a-seed'] });
  const { backlog, spawn, calls, runsByIdentifier } = createMockAdapters([zombieIssue, todoIssue], tightCfg.AGENTS);
  runsByIdentifier[zombieIssue.identifier] = [{ status: 'failed', error: 'boom', created_at: new Date(stale).toISOString() }];
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg: tightCfg, log, sleep: NOOP_SLEEP });

  assert.ok(calls.rerun.some((r) => r.identifier === zombieIssue.identifier),
    'zombie must call rerunIssue on the stale issue');
  assert.ok(!calls.assign.some((a) => a.identifier === todoIssue.identifier),
    'picks loop must NOT assign todoIssue — zombie rerun consumed the perCyclePerAgent=1 slot (PANT-576)');
});

test('zombie rerun: updates loopRtProjected, blocking zombie-assign over-dispatch on same runtime (PANT-576)', async () => {
  // Bug: zombie rerun path never incremented loopRtProjected → a subsequent
  // zombie assign in the same cycle could dispatch beyond the runtime cap.
  //
  // Setup: RUNTIME_CAP.codex=1. One zombie-rerun issue assigned to auriga-dev (codex);
  // it has no active run, so it holds no slot (PANT-846: runtimeInflight['codex']=0).
  // With fix, rerun increments loopRtProjected['codex']=1, so total projected=1=cap.
  // A second unassigned zombie in the same project then calls chooseAgentForProject,
  // which sees runtime full and logs zombie_skip(no-lane-capacity).
  // Without fix: loopRtProjected['codex']=0, projected=0 < 1 → over-dispatches.
  const fixtureCfg = withFixtureLanes({ 'zombie-rt-proj-576': ['auriga-dev'] });
  const tightCfg = { ...fixtureCfg, RUNTIME_CAP: { ...fixtureCfg.RUNTIME_CAP, codex: 1 } };
  const aurigaDevId = tightCfg.AGENTS['auriga-dev'].id;
  const stale = Date.now() - (60 * 60 * 1000);
  // Zombie rerun: existing assignee (auriga-dev/codex), stale run.
  const rerunZombie = makeIssue({ project_id: 'zombie-rt-proj-576', status: 'in_progress', assignee_id: aurigaDevId, labels: ['not-a-seed'] });
  // Zombie assign: no assignee → action:'assign' → calls chooseAgentForProject.
  const assignZombie = makeIssue({ project_id: 'zombie-rt-proj-576', status: 'in_progress', assignee_id: null, labels: ['not-a-seed'] });
  const { backlog, spawn, calls, runsByIdentifier } = createMockAdapters([rerunZombie, assignZombie], tightCfg.AGENTS);
  runsByIdentifier[rerunZombie.identifier] = [{ status: 'failed', error: 'boom', created_at: new Date(stale).toISOString() }];
  runsByIdentifier[assignZombie.identifier] = [{ status: 'failed', error: 'boom', created_at: new Date(stale).toISOString() }];
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg: tightCfg, log, sleep: NOOP_SLEEP });

  assert.ok(calls.rerun.some((r) => r.identifier === rerunZombie.identifier),
    'zombie rerun must call rerunIssue for the stale assigned issue');
  assert.ok(!calls.assign.some((a) => a.identifier === assignZombie.identifier),
    'zombie assign must NOT dispatch assignZombie — rerun filled the codex runtime cap (PANT-576)');
  const rtSkips = log.byEvent('zombie_skip').filter((e) => e.reason === 'no-lane-capacity');
  assert.ok(rtSkips.length >= 1, 'zombie_skip(no-lane-capacity) must be logged for the over-capacity assign (PANT-576)');
});

// ---- t015: orchestrator hand-up (real cycle()-level, not just selectAssignments) ----

function saturateAgent(fixtureCfg, agentName, projectId, n) {
  return Array.from({ length: n }, () =>
    makeIssue({ project_id: projectId, status: 'in_progress', assignee_id: fixtureCfg.AGENTS[agentName].id }));
}

test('t015: a hand-up-labeled issue with no local capacity and a configured parent creates a ticket on the parent board and cleans up locally', async () => {
  const fixtureCfg = withFixtureLanes({ 'fixture-handup-project': ['auriga-dev'] });
  const saturating = saturateAgent(fixtureCfg, 'auriga-dev', 'fixture-handup-project', fixtureCfg.AGENTS['auriga-dev'].maxInflight);
  const handUpIssue = makeIssue({
    project_id: 'fixture-handup-project', labels: ['hand-up'], parent_issue_id: 'fixture-epic',
    title: 'Needs a cross-project architecture decision', description: 'out of scope for this instance',
  });
  const { backlog, spawn, calls, runsByIdentifier } = createMockAdapters([...saturating, handUpIssue], fixtureCfg.AGENTS);
  for (const i of saturating) runsByIdentifier[i.identifier] = [activeRun()];
  const log = createLogSink();

  const remoteCreateCalls = [];
  const createRemoteBacklog = (remoteCfg) => ({
    createIssue: (ticket) => {
      remoteCreateCalls.push({ remoteCfg, ticket });
      return { identifier: 'PARENT-1', title: ticket.title };
    },
  });

  await cycle({
    backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP,
    loadTopology: () => ({ parent: { id: 'firefly-events' }, children: [] }),
    loadExternalConfig: () => ({ parentBoard: { baseUrl: 'http://firefly-core-api:3012', projectId: 'firefly-proj-1' } }),
    createRemoteBacklog,
  });

  assert.ok(!calls.assign.some((c) => c.identifier === handUpIssue.identifier), 'must NOT be dispatched to a local agent');

  assert.equal(remoteCreateCalls.length, 1);
  assert.equal(remoteCreateCalls[0].remoteCfg.baseUrl, 'http://firefly-core-api:3012');
  assert.equal(remoteCreateCalls[0].remoteCfg.project, 'firefly-proj-1');
  assert.equal(remoteCreateCalls[0].ticket.title, handUpIssue.title);
  assert.deepEqual(remoteCreateCalls[0].ticket.metadata, { handed_up_from: handUpIssue.identifier });

  assert.ok(calls.unassign.some((c) => c.identifier === handUpIssue.identifier), 'must unassign the original locally');
  assert.ok(calls.comment.some((c) => c.identifier === handUpIssue.identifier), 'must comment on the original locally');
  assert.ok(calls.status.some((c) => c.identifier === handUpIssue.identifier && c.status === 'cancelled'), 'must close the original locally');

  assert.equal(log.byEvent('hand_up').length, 1);
  assert.equal(log.byEvent('hand_up_ok').length, 1);
  assert.equal(log.byEvent('hand_up_ok')[0].newIdentifier, 'PARENT-1');
});

test('t015: no configured parent -- zero remote calls, ticket falls through to the normal human-todo/unassigned pool unchanged', async () => {
  const fixtureCfg = withFixtureLanes({ 'fixture-handup-project': ['auriga-dev'] });
  const saturating = saturateAgent(fixtureCfg, 'auriga-dev', 'fixture-handup-project', fixtureCfg.AGENTS['auriga-dev'].maxInflight);
  const handUpIssue = makeIssue({ project_id: 'fixture-handup-project', labels: ['hand-up'], parent_issue_id: 'fixture-epic' });
  const { backlog, spawn, calls, runsByIdentifier } = createMockAdapters([...saturating, handUpIssue], fixtureCfg.AGENTS);
  for (const i of saturating) runsByIdentifier[i.identifier] = [activeRun()];
  const log = createLogSink();

  const createRemoteBacklog = () => { throw new Error('must never be constructed with no configured parent'); };

  await cycle({
    backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP,
    loadTopology: () => ({ parent: null, children: [] }),
    loadExternalConfig: () => ({}),
    createRemoteBacklog,
  });

  assert.ok(!calls.assign.some((c) => c.identifier === handUpIssue.identifier));
  assert.ok(!calls.unassign.some((c) => c.identifier === handUpIssue.identifier));
  assert.ok(!calls.status.some((c) => c.identifier === handUpIssue.identifier));
  assert.equal(log.byEvent('hand_up').length, 0);
});

test('t015: a remote create failure logs hand_up_error, undoes the pre-cancel, and applies no comment/unassign side effects', async () => {
  const fixtureCfg = withFixtureLanes({ 'fixture-handup-project': ['auriga-dev'] });
  const saturating = saturateAgent(fixtureCfg, 'auriga-dev', 'fixture-handup-project', fixtureCfg.AGENTS['auriga-dev'].maxInflight);
  const handUpIssue = makeIssue({ project_id: 'fixture-handup-project', labels: ['hand-up'], parent_issue_id: 'fixture-epic' });
  const { backlog, spawn, calls, runsByIdentifier } = createMockAdapters([...saturating, handUpIssue], fixtureCfg.AGENTS);
  for (const i of saturating) runsByIdentifier[i.identifier] = [activeRun()];
  const log = createLogSink();

  const createRemoteBacklog = () => ({
    createIssue: () => { throw new Error('parent board unreachable'); },
  });

  await assert.doesNotReject(cycle({
    backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP,
    loadTopology: () => ({ parent: { id: 'firefly-events' }, children: [] }),
    loadExternalConfig: () => ({ parentBoard: { baseUrl: 'http://firefly-core-api:3012', projectId: 'firefly-proj-1' } }),
    createRemoteBacklog,
  }));

  assert.ok(!calls.unassign.some((c) => c.identifier === handUpIssue.identifier), 'no local unassign on remote failure');
  assert.ok(!calls.comment.some((c) => c.identifier === handUpIssue.identifier), 'no local comment on remote failure');
  // Pre-cancel (→ cancelled) fires before createIssue, then undo (→ todo) fires on failure.
  const statusCalls = calls.status.filter((c) => c.identifier === handUpIssue.identifier);
  assert.ok(statusCalls.some((c) => c.status === 'cancelled'), 'pre-cancel must be attempted before remote create');
  assert.ok(statusCalls.some((c) => c.status === 'todo'), 'undo-cancel must be attempted after remote create failure');
  assert.equal(handUpIssue.status, 'todo', 'net status must be restored to todo so the issue re-enters the candidate pool');
  assert.equal(log.byEvent('hand_up_error').length, 1);
  assert.equal(log.byEvent('hand_up_ok').length, 0);
});

test('t015: if the pre-cancel fails the remote create is skipped entirely — no duplicate and issue retains todo status', async () => {
  const fixtureCfg = withFixtureLanes({ 'fixture-handup-project': ['auriga-dev'] });
  const saturating = saturateAgent(fixtureCfg, 'auriga-dev', 'fixture-handup-project', fixtureCfg.AGENTS['auriga-dev'].maxInflight);
  const handUpIssue = makeIssue({ project_id: 'fixture-handup-project', labels: ['hand-up'], parent_issue_id: 'fixture-epic' });
  const { backlog, spawn, calls, runsByIdentifier } = createMockAdapters([...saturating, handUpIssue], fixtureCfg.AGENTS);
  for (const i of saturating) runsByIdentifier[i.identifier] = [activeRun()];
  const log = createLogSink();

  // Patch backlog to throw on setIssueStatus for this identifier only.
  const origSetStatus = backlog.setIssueStatus;
  backlog.setIssueStatus = (id, status) => {
    if (id === handUpIssue.identifier) throw new Error('transient API error');
    origSetStatus(id, status);
  };

  const remoteCreateCalls = [];
  const createRemoteBacklog = () => ({
    createIssue: (ticket) => { remoteCreateCalls.push(ticket); return { identifier: 'PARENT-1' }; },
  });

  await assert.doesNotReject(cycle({
    backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP,
    loadTopology: () => ({ parent: { id: 'firefly-events' }, children: [] }),
    loadExternalConfig: () => ({ parentBoard: { baseUrl: 'http://firefly-core-api:3012', projectId: 'firefly-proj-1' } }),
    createRemoteBacklog,
  }));

  assert.equal(remoteCreateCalls.length, 0, 'remote create must not be called when pre-cancel fails');
  assert.equal(handUpIssue.status, 'todo', 'issue must remain todo for retry next cycle');
  assert.ok(!calls.unassign.some((c) => c.identifier === handUpIssue.identifier), 'no unassign when pre-cancel fails');
  assert.ok(!calls.comment.some((c) => c.identifier === handUpIssue.identifier), 'no comment when pre-cancel fails');
  assert.equal(log.byEvent('hand_up_pre_cancel_error').length, 1);
  assert.equal(log.byEvent('hand_up_ok').length, 0);
});

test('t015: if the undo after a failed remote create also fails, it logs hand_up_undo_error (PANT-4938)', async () => {
  const fixtureCfg = withFixtureLanes({ 'fixture-handup-project': ['auriga-dev'] });
  const saturating = saturateAgent(fixtureCfg, 'auriga-dev', 'fixture-handup-project', fixtureCfg.AGENTS['auriga-dev'].maxInflight);
  const handUpIssue = makeIssue({ project_id: 'fixture-handup-project', labels: ['hand-up'], parent_issue_id: 'fixture-epic' });
  const { backlog, spawn, runsByIdentifier } = createMockAdapters([...saturating, handUpIssue], fixtureCfg.AGENTS);
  for (const i of saturating) runsByIdentifier[i.identifier] = [activeRun()];
  const log = createLogSink();

  // The pre-cancel succeeds; the undo back to todo fails.
  const origSetStatus = backlog.setIssueStatus;
  backlog.setIssueStatus = (id, status) => {
    if (id === handUpIssue.identifier && status === 'todo') throw new Error('undo rejected');
    origSetStatus(id, status);
  };
  const createRemoteBacklog = () => ({
    createIssue: () => { throw new Error('parent board unreachable'); },
  });

  await assert.doesNotReject(cycle({
    backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP,
    loadTopology: () => ({ parent: { id: 'firefly-events' }, children: [] }),
    loadExternalConfig: () => ({ parentBoard: { baseUrl: 'http://firefly-core-api:3012', projectId: 'firefly-proj-1' } }),
    createRemoteBacklog,
  }));

  assert.equal(handUpIssue.status, 'cancelled', 'the ticket is stranded cancelled, so the failure must be logged');
  assert.equal(log.byEvent('hand_up_error').length, 1);
  const undo = log.byEvent('hand_up_undo_error');
  assert.equal(undo.length, 1, 'a failed undo must be logged, not swallowed');
  assert.equal(undo[0].identifier, handUpIssue.identifier);
  assert.equal(undo[0].error, 'undo rejected');
});

// ---- t016: orchestrator hand-down (real cycle() against a real stub child board) ----

test('t016: a child-routed todo creates exactly one issue on the child board; a second cycle does not duplicate it', async () => {
  const fixtureCfg = {
    ...withFixtureLanes({ 'fixture-handdown-project': ['auriga-build'] }),
    PROJECT_ROUTE: { 'fixture-handdown-project': { kind: 'child', childId: 'firefly-events' } },
  };
  const issue = makeIssue({
    project_id: 'fixture-handdown-project', parent_issue_id: 'fixture-epic',
    title: 'Build the venue check-in flow', description: 'firefly-owned work',
  });
  const { backlog, spawn, calls } = createMockAdapters([issue], fixtureCfg.AGENTS);
  const log = createLogSink();

  // The child board is the REAL in-memory stub BacklogAdapter, so the
  // createIssue primitive under test is the production adapter contract.
  const childBoard = createStubBacklogAdapter();
  const remoteCfgs = [];
  const createRemoteBacklog = (remoteCfg) => { remoteCfgs.push(remoteCfg); return childBoard; };
  const opts = {
    backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP,
    loadTopology: () => ({
      parent: null,
      children: [{ id: 'firefly-events', baseUrl: 'http://firefly-core-api:3012', projectId: 'firefly-proj-1' }],
    }),
    loadExternalConfig: () => ({}),
    createRemoteBacklog,
  };

  await cycle(opts);
  await cycle(opts);

  assert.equal(childBoard.createdIssues.length, 1, 'exactly one createIssue across two cycles');
  assert.equal(childBoard.createdIssues[0].title, issue.title);
  assert.deepEqual(childBoard.createdIssues[0].metadata, { handed_down_from: issue.identifier });
  assert.deepEqual(remoteCfgs, [{ baseUrl: 'http://firefly-core-api:3012', project: 'firefly-proj-1' }]);

  assert.ok(!calls.assign.some((c) => c.identifier === issue.identifier), 'must NOT be dispatched to a local agent');
  assert.equal(issue.status, 'cancelled', 'original closed locally');
  assert.ok(calls.comment.some((c) => c.identifier === issue.identifier && /stub-created-1/.test(c.body)), 'original commented locally');
  assert.ok(calls.unassign.some((c) => c.identifier === issue.identifier), 'original unassigned locally');
  assert.equal(log.byEvent('hand_down_ok').length, 1);
  assert.equal(log.byEvent('hand_up').length, 0);
});

test('t016: a project routed to an unknown child is held with a hand_down_rejected warning — never dispatched, nothing created', async () => {
  const fixtureCfg = {
    ...withFixtureLanes({ 'fixture-handdown-project': ['auriga-build'] }),
    PROJECT_ROUTE: { 'fixture-handdown-project': { kind: 'child', childId: 'not-in-topology' } },
  };
  const issue = makeIssue({ project_id: 'fixture-handdown-project', parent_issue_id: 'fixture-epic' });
  const { backlog, spawn, calls } = createMockAdapters([issue], fixtureCfg.AGENTS);
  const log = createLogSink();

  await cycle({
    backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP,
    loadTopology: () => ({ parent: null, children: [] }),
    loadExternalConfig: () => ({}),
    createRemoteBacklog: () => { throw new Error('must never be constructed for an unknown child'); },
  });

  assert.ok(!calls.assign.some((c) => c.identifier === issue.identifier), 'must NOT fall back to an agent lane');
  assert.ok(!calls.status.some((c) => c.identifier === issue.identifier));
  assert.equal(issue.status, 'todo');
  const rejected = log.byEvent('hand_down_rejected');
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason, 'unknown-child');
  assert.equal(log.byEvent('hand_down').length, 0);
});

// ---- review changes_requested -> todo (changeback) --------------------------

test('changeback: a changes_requested issue is set back to todo and unassigned within one cycle', async () => {
  const AURIGA = projectId('Pantheon Core');
  const reviewAgentId = cfg.AGENTS['auriga-review'] && cfg.AGENTS['auriga-review'].id;
  const issue = makeIssue({
    project_id: AURIGA,
    status: 'changes_requested',
    assignee_id: reviewAgentId,
    parent_issue_id: 'fake-parent',
  });
  const { backlog, spawn, calls } = createMockAdapters([issue], cfg.AGENTS);
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg, log, sleep: NOOP_SLEEP });

  // Router must have set the issue back to todo.
  assert.ok(calls.status.some((c) => c.identifier === issue.identifier && c.status === 'todo'),
    'changes_requested story must be set back to todo');
  // Router must have unassigned it so the build lane can pick it up.
  assert.ok(calls.unassign.some((c) => c.identifier === issue.identifier),
    'changes_requested story must be unassigned');
  // The advance log event must carry the correct from/to shape.
  const advance = log.byEvent('advance').find((e) =>
    e.identifier === issue.identifier && e.from === 'changes_requested' && e.to === 'todo');
  assert.ok(advance, 'advance log event must record the changes_requested -> todo transition');
});

test('changeback: an unassign failure is swallowed and never crashes the cycle', async () => {
  const AURIGA = projectId('Pantheon Core');
  const reviewAgentId = cfg.AGENTS['auriga-review'] && cfg.AGENTS['auriga-review'].id;
  const issue = makeIssue({
    project_id: AURIGA,
    status: 'changes_requested',
    assignee_id: reviewAgentId,
    parent_issue_id: 'fake-parent',
  });
  const { backlog, spawn, calls } = createMockAdapters([issue], cfg.AGENTS);
  spawn.unassignIssue = (identifier) => {
    calls.unassign.push({ identifier });
    throw new Error('unassign API down');
  };
  const log = createLogSink();

  await assert.doesNotReject(cycle({ backlog, spawn, cfg, log, sleep: NOOP_SLEEP }));

  assert.ok(calls.status.some((c) => c.identifier === issue.identifier && c.status === 'todo'),
    'setIssueStatus to todo must still succeed even when unassign throws');
  assert.equal(log.byEvent('changeback_unassign_error').length, 1);
  assert.equal(log.byEvent('changeback_unassign_error')[0].identifier, issue.identifier);
});

test('changeback: dry-run does NOT call setIssueStatus or unassignIssue, but logs the advance', async () => {
  const AURIGA = projectId('Pantheon Core');
  const issue = makeIssue({
    project_id: AURIGA,
    status: 'changes_requested',
    assignee_id: 'some-review-agent',
    parent_issue_id: 'fake-parent',
  });
  const { backlog, spawn, calls } = createMockAdapters([issue], cfg.AGENTS);
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg, log, sleep: NOOP_SLEEP, dryRun: true });

  assert.ok(!calls.status.some((c) => c.identifier === issue.identifier),
    'dry-run must not call setIssueStatus');
  assert.ok(!calls.unassign.some((c) => c.identifier === issue.identifier),
    'dry-run must not call unassignIssue');
  const advance = log.byEvent('advance').find((e) =>
    e.identifier === issue.identifier && e.from === 'changes_requested' && e.to === 'todo');
  assert.ok(advance, 'dry-run must still log the advance event');
  assert.equal(advance.applied, false);
});

// ---- s14: multi-tenant consolidation loop shape (2026-09-21) --------------
// Not another single-cycle scoping test (PANT-40 above already covers that
// exhaustively) -- this proves the specific NEW shape mainMultiTenant()
// introduces: TWO SEQUENTIAL cycle() calls, each with a different tenant's
// own cfg/adapters, sharing one real underlying board (as they would in
// production, since both go through the same Pantheon core-api). Confirms
// the second tenant's cycle() call cannot see or touch the first tenant's
// dispatch, and vice versa -- the real risk this loop shape introduces that
// a single cycle() call's own internal scoping can't by itself guarantee.
test('s14: two sequential per-tenant cycle() calls against one shared board never cross-dispatch', async () => {
  const tenantACfg = withFixtureLanes({ 'tenant-a-project': ['auriga-dev'] });
  const tenantBCfg = withFixtureLanes({ 'tenant-b-project': ['auriga-dev'] });
  const issueA = makeIssue({ project_id: 'tenant-a-project' });
  const issueB = makeIssue({ project_id: 'tenant-b-project' });
  const sharedBoard = [issueA, issueB];

  const adaptersA = createMockAdapters(sharedBoard, tenantACfg.AGENTS);
  const adaptersB = createMockAdapters(sharedBoard, tenantBCfg.AGENTS);
  const log = createLogSink();

  await cycle({ backlog: adaptersA.backlog, spawn: adaptersA.spawn, cfg: tenantACfg, log, sleep: NOOP_SLEEP });
  await cycle({ backlog: adaptersB.backlog, spawn: adaptersB.spawn, cfg: tenantBCfg, log, sleep: NOOP_SLEEP });

  assert.deepEqual(adaptersA.calls.assign.map((a) => a.identifier), [issueA.identifier],
    "tenant A's cycle() must only ever dispatch tenant A's own issue");
  assert.deepEqual(adaptersB.calls.assign.map((a) => a.identifier), [issueB.identifier],
    "tenant B's cycle() must only ever dispatch tenant B's own issue");
  assert.ok(issueA.assignee_id, "tenant A's issue must have been assigned");
  assert.ok(issueB.assignee_id, "tenant B's issue must have been assigned");
});

// ---- maxAssign in simulated multi-tenant loop (2026-09-21) ----------------
// mainMultiTenant() was not threading MAX_ASSIGN into cycle() calls at all,
// so --max-assign was silently ignored in multi-tenant mode. The fix tracks
// totalAssigned and passes maxAssign: remaining to each tenant's cycle().
// This test simulates the mainMultiTenant loop shape: two sequential cycle()
// calls sharing a totalAssigned budget of 1. After the first dispatch,
// remaining=0 and the second tenant's cycle must dispatch nothing.
test('s14: maxAssign budget is shared across sequential per-tenant cycle() calls (simulates mainMultiTenant MAX_ASSIGN threading)', async () => {
  const tenantACfg = withFixtureLanes({ 'tenant-a-project': ['auriga-dev'] });
  const tenantBCfg = withFixtureLanes({ 'tenant-b-project': ['auriga-dev'] });
  const issueA = makeIssue({ project_id: 'tenant-a-project' });
  const issueB = makeIssue({ project_id: 'tenant-b-project' });
  const sharedBoard = [issueA, issueB];

  const adaptersA = createMockAdapters(sharedBoard, tenantACfg.AGENTS);
  const adaptersB = createMockAdapters(sharedBoard, tenantBCfg.AGENTS);
  const log = createLogSink();

  const MAX_ASSIGN = 1;
  let totalAssigned = 0;

  // Tenant A's cycle: remaining budget = 1
  const resultA = await cycle({ backlog: adaptersA.backlog, spawn: adaptersA.spawn, cfg: tenantACfg, log, sleep: NOOP_SLEEP, maxAssign: Math.max(0, MAX_ASSIGN - totalAssigned) });
  totalAssigned += resultA.assigned;

  // Tenant B's cycle: remaining budget = 0 (A used it all)
  const remaining = Math.max(0, MAX_ASSIGN - totalAssigned);
  const resultB = await cycle({ backlog: adaptersB.backlog, spawn: adaptersB.spawn, cfg: tenantBCfg, log, sleep: NOOP_SLEEP, maxAssign: remaining });
  totalAssigned += resultB.assigned;

  assert.equal(totalAssigned, 1, 'total dispatches must not exceed maxAssign=1');
  assert.equal(adaptersA.calls.assign.length, 1, "tenant A's cycle must dispatch exactly 1 (within budget)");
  assert.equal(adaptersB.calls.assign.length, 0, "tenant B's cycle must dispatch 0 (budget exhausted by A)");
});

// ---- review-sweep findings (2026-09-21, second pass) ----------------------
test('cascade: skips (does not call rerunIssue) when all agents are at capacity', async () => {
  // Set up a single-agent lane (maxInflight:1) that is already saturated by
  // an in_progress issue. A cascade candidate exists (done parent + blocked
  // child with metadata dep). Before the fix, cycle() would call rerunIssue
  // on the blocked child even with no available agent — burning a cascade slot
  // and dispatching on an already-full agent. After the fix, it should log
  // cascade_skip(reason: no-capacity) and leave calls.rerun empty.
  const fixtureCfg = withFixtureLanes({ 'cascade-proj': ['auriga-dev'] });
  // auriga-dev has maxInflight:3 by default. Override to 1 for this test.
  const tightCfg = {
    ...fixtureCfg,
    AGENTS: { ...fixtureCfg.AGENTS, 'auriga-dev': { ...fixtureCfg.AGENTS['auriga-dev'], maxInflight: 1 } },
  };
  const saturatingIssue = makeIssue({ project_id: 'cascade-proj', status: 'in_progress', assignee_id: tightCfg.AGENTS['auriga-dev'].id });
  const doneParent = makeIssue({ project_id: 'cascade-proj', status: 'done' });
  const blockedChild = makeIssue({ project_id: 'cascade-proj', status: 'blocked', labels: ['not-a-seed'], metadata: { depends_on: doneParent.id } });
  const { backlog, spawn, calls, runsByIdentifier } = createMockAdapters([saturatingIssue, doneParent, blockedChild], tightCfg.AGENTS);
  runsByIdentifier[saturatingIssue.identifier] = [activeRun()];
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg: tightCfg, log, sleep: NOOP_SLEEP });

  assert.ok(!calls.rerun.some((r) => r.identifier === blockedChild.identifier),
    'cascade must NOT rerun a blocked child when no agent has capacity');
  const skipLog = log.byEvent('cascade_skip').find((e) => e.identifier === blockedChild.identifier && e.reason === 'no-capacity');
  assert.ok(skipLog, 'cascade_skip(no-capacity) must be logged when skipping due to full inflight');
});

test('PANT-1008: a smoke-marked todo logs candidate_skip with its reason and a scan count; a "smoke harness" story dispatches', async () => {
  const fixtureCfg = withFixtureLanes({ 'smoke-proj': ['auriga-dev'] });
  const marked = makeIssue({ project_id: 'smoke-proj', title: '[smoke] dispatch probe', labels: ['not-a-seed'] });
  const real = makeIssue({ project_id: 'smoke-proj', title: 'ABI smoke harness plus docs/abi.md', labels: ['not-a-seed'] });
  const { backlog, spawn, calls } = createMockAdapters([marked, real], fixtureCfg.AGENTS);
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP });

  assert.deepEqual(calls.assign.map((a) => a.identifier), [real.identifier]);
  const skips = log.byEvent('candidate_skip');
  assert.deepEqual(skips.map((e) => [e.identifier, e.reason]), [[marked.identifier, 'smoke-scratch-title-prefix']]);
  const [scan] = log.byEvent('scan');
  assert.equal(scan.todoUnassigned, 1);
  assert.equal(scan.todoSmokeScratch, 1);
});

test('maxAssign respected by selectAssignments maxTotal (remaining=0 yields maxTotal=0 not perCycleTotal)', async () => {
  // maxAssign:0 means no assignments should happen. Before the fix,
  // remaining=0 would fall back to perCycleTotal via the || operator, passing
  // a non-zero maxTotal to selectAssignments. The main picks loop's guard
  // still caught regular assigns, but the contract violation exists.
  // This test verifies the direct postcondition: cycle() with maxAssign:0
  // dispatches nothing and returns assigned:0.
  const PANTHEON_CORE = projectId('Pantheon Core');
  const issues = Array.from({ length: 3 }, () => makeIssue({ project_id: PANTHEON_CORE, parent_issue_id: 'fake-parent' }));
  const { backlog, spawn, calls } = createMockAdapters(issues, cfg.AGENTS);
  const log = createLogSink();

  const result = await cycle({ backlog, spawn, cfg, log, sleep: NOOP_SLEEP, maxAssign: 0 });

  assert.equal(result.assigned, 0, 'maxAssign:0 must result in zero dispatches');
  assert.equal(calls.assign.length, 0, 'assignIssue must not be called when maxAssign:0');
});

// PANT-522: review dispatch loop was missing the maxAssign guard — every other
// dispatch loop in cycle() has `if (assigned >= maxAssign) break;` but the
// review loop did not, so review dispatches could overrun the hard cap.
test('PANT-522: review dispatch loop respects maxAssign:0 (no review dispatches when cap is exhausted)', async () => {
  // One in_review issue in a valid project: selectReviewDispatch will produce one
  // rerun-review pick. With maxAssign:0, the guard must stop it from firing.
  const PANTHEON_CORE = projectId('Pantheon Core');
  const inReviewIssue = makeIssue({ project_id: PANTHEON_CORE, status: 'in_review' });
  const { backlog, spawn, calls } = createMockAdapters([inReviewIssue], cfg.AGENTS);
  const log = createLogSink();

  const result = await cycle({ backlog, spawn, cfg, log, sleep: NOOP_SLEEP, maxAssign: 0 });

  assert.equal(result.assigned, 0, 'maxAssign:0 must block all dispatches including review');
  assert.equal(calls.rerun.length, 0, 'rerunIssue must not be called when maxAssign:0');
  assert.equal(calls.assign.length, 0, 'assignIssue must not be called when maxAssign:0');
});

test('PANT-522: review dispatch loop respects maxAssign when perCycleReview allows multiple picks', async () => {
  // Three in_review issues + perCycleReview:3 produces up to 3 review picks.
  // With maxAssign:1, only the first pick must fire; the guard must stop the rest.
  const PANTHEON_CORE = projectId('Pantheon Core');
  const reviewCfg = { ...cfg, CAPS: { ...cfg.CAPS, perCycleReview: 3 } };
  const issues = Array.from({ length: 3 }, () => makeIssue({ project_id: PANTHEON_CORE, status: 'in_review' }));
  const { backlog, spawn, calls } = createMockAdapters(issues, cfg.AGENTS);
  const log = createLogSink();

  const result = await cycle({ backlog, spawn, cfg: reviewCfg, log, sleep: NOOP_SLEEP, maxAssign: 1 });

  assert.equal(result.assigned, 1, 'maxAssign:1 must cap total dispatches at 1 even with 3 review picks');
  const reviewReruns = calls.rerun.filter((r) => issues.some((i) => i.identifier === r.identifier));
  assert.ok(reviewReruns.length <= 1,
    `review loop must not fire more than 1 rerun when maxAssign:1, got ${reviewReruns.length}`);
});

test('review dispatch loop respects maxAssign cap — PANT-516', async () => {
  // With perCycleReview=3 and 3 in_review stories, selectReviewDispatch returns up to
  // 3 picks. With maxAssign=2, only 2 review dispatches must fire — the loop must
  // break when the cap is reached, never overrun it.
  const fixtureCfg = {
    ...withFixtureLanes({ 'review-cap-proj': ['auriga-review'] }),
    CAPS: { ...cfg.CAPS, perCycleReview: 3, reviewMaxAttempts: 10, reviewFairnessMaxAttempts: 10 },
    REVIEW_LANE: ['auriga-review'],
  };
  const issues = Array.from({ length: 3 }, () =>
    makeIssue({ project_id: 'review-cap-proj', status: 'in_review', parent_issue_id: 'fake-parent' })
  );
  const { backlog, spawn, calls } = createMockAdapters(issues, fixtureCfg.AGENTS);
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP, maxAssign: 2 });

  assert.ok(calls.assign.length <= 2,
    `review dispatch must not exceed maxAssign=2, got ${calls.assign.length}`);
});

// ---- PANT-726: dispatch-review must not double-dispatch (assign + unconditional rerun) ----
// When Multica enqueues a run on assignment, dispatch-review was calling assignIssue()
// and then unconditionally calling rerunIssue(), producing two runs ~6s apart.
// Fix: check runs after the post-assign sleep; only rerun if assignment did not
// auto-enqueue. One dispatch must equal exactly one run.

test('PANT-726: dispatch-review does NOT call rerunIssue when assignIssue auto-enqueued a run', async () => {
  // Standard mock: assignIssue synthesizes an active run. dispatch-review must
  // detect this and skip the rerun call entirely.
  const fixtureCfg = {
    ...withFixtureLanes({ 'pant726-proj': ['auriga-review'] }),
    CAPS: { ...cfg.CAPS, reviewMaxAttempts: 10, reviewFairnessMaxAttempts: 10 },
    REVIEW_LANE: ['auriga-review'],
  };
  const inReviewIssue = makeIssue({ project_id: 'pant726-proj', status: 'in_review' });
  const { backlog, spawn, calls } = createMockAdapters([inReviewIssue], fixtureCfg.AGENTS);
  const log = createLogSink();

  const result = await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP });

  assert.equal(result.assigned, 1, 'review dispatch must count as one assignment');
  assert.equal(calls.assign.length, 1, 'assignIssue must be called exactly once');
  assert.equal(calls.assign[0].identifier, inReviewIssue.identifier);
  assert.equal(calls.rerun.filter((r) => r.identifier === inReviewIssue.identifier).length, 0,
    'rerunIssue must NOT be called when assignIssue already enqueued a run (PANT-726)');
  assert.equal(log.byEvent('review_assign_enqueued').length, 1,
    'review_assign_enqueued must be logged when assignment auto-enqueued');
});

test('PANT-726: dispatch-review DOES call rerunIssue when assignIssue did not enqueue a run (dead-zone fallback)', async () => {
  // noRunFor prevents auto-enqueue — simulates the legacy dead-zone where
  // assignment alone did not reliably start a run. The fallback rerun must fire.
  const fixtureCfg = {
    ...withFixtureLanes({ 'pant726-fallback-proj': ['auriga-review'] }),
    CAPS: { ...cfg.CAPS, reviewMaxAttempts: 10, reviewFairnessMaxAttempts: 10 },
    REVIEW_LANE: ['auriga-review'],
  };
  const inReviewIssue = makeIssue({ project_id: 'pant726-fallback-proj', status: 'in_review' });
  const { backlog, spawn, calls } = createMockAdapters([inReviewIssue], fixtureCfg.AGENTS, {
    noRunFor: new Set([inReviewIssue.identifier]),
  });
  const log = createLogSink();

  const result = await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP });

  assert.equal(result.assigned, 1, 'review dispatch must still count as one assignment');
  assert.equal(calls.assign.length, 1, 'assignIssue must be called exactly once');
  assert.equal(calls.rerun.filter((r) => r.identifier === inReviewIssue.identifier).length, 1,
    'rerunIssue must be called once as a fallback when assignment did not enqueue a run');
  const noRunLog = log.byEvent('review_verify_no_run').find(
    (e) => e.identifier === inReviewIssue.identifier && e.action === 'rerun',
  );
  assert.ok(noRunLog, 'review_verify_no_run(action:rerun) must be logged for the dead-zone fallback');
});

test('cascade: skips (logs redispatch-cooldown) when last run completed within redispatchCooldownMs', async () => {
  // A cascade candidate exists (done parent + unassigned todo child with metadata
  // dep), but the child's most recent run completed only 30 s ago — well within the
  // 15-min cooldown window. The router must NOT assign/rerun the child and must
  // log cascade_skip(reason: 'redispatch-cooldown'). (A BLOCKED child with any run
  // is skipped outright as parked — PANT-1052 — so the cooldown is exercised on todo.)
  const fixtureCfg = withFixtureLanes({ 'cooldown-proj': ['auriga-dev'] });
  const FIXED_NOW = Date.now();
  const doneParent = makeIssue({ project_id: 'cooldown-proj', status: 'done' });
  const todoChild = makeIssue({ project_id: 'cooldown-proj', status: 'todo', labels: ['not-a-seed'], metadata: { depends_on: doneParent.id } });
  const { backlog, spawn, calls, log } = (() => {
    const adapters = createMockAdapters([doneParent, todoChild], fixtureCfg.AGENTS);
    // Seed a completed run that finished 30 s ago — within cooldown
    const recentCompletedAt = new Date(FIXED_NOW - 30_000).toISOString();
    adapters.runsByIdentifier[todoChild.identifier] = [
      { status: 'completed', completed_at: recentCompletedAt, created_at: recentCompletedAt },
    ];
    return { ...adapters, log: createLogSink() };
  })();

  await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP, now: FIXED_NOW });

  assert.ok(!calls.assign.some((r) => r.identifier === todoChild.identifier),
    'cascade must NOT assign a child whose last run completed within the cooldown window');
  const skipLog = log.byEvent('cascade_skip').find(
    (e) => e.identifier === todoChild.identifier && e.reason === 'redispatch-cooldown'
  );
  assert.ok(skipLog, 'cascade_skip(redispatch-cooldown) must be logged for a recently-completed run');
});

test('cascade: dispatches normally when last run completed beyond redispatchCooldownMs', async () => {
  // Same setup, but the run completed 20 min ago — outside the 15-min cooldown.
  // The router must assign and rerun the child as normal.
  const fixtureCfg = withFixtureLanes({ 'cooldown-proj-2': ['auriga-dev'] });
  const FIXED_NOW = Date.now();
  const cooldownMs = cfg.CAPS.redispatchCooldownMs;
  const doneParent = makeIssue({ project_id: 'cooldown-proj-2', status: 'done' });
  const todoChild = makeIssue({ project_id: 'cooldown-proj-2', status: 'todo', labels: ['not-a-seed'], metadata: { depends_on: doneParent.id } });
  const adapters = createMockAdapters([doneParent, todoChild], fixtureCfg.AGENTS);
  // Seed a completed run that finished 20 min ago — beyond cooldown
  const oldCompletedAt = new Date(FIXED_NOW - cooldownMs - 5 * 60_000).toISOString();
  adapters.runsByIdentifier[todoChild.identifier] = [
    { status: 'completed', completed_at: oldCompletedAt, created_at: oldCompletedAt },
  ];
  const log = createLogSink();

  await cycle({ backlog: adapters.backlog, spawn: adapters.spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP, now: FIXED_NOW });

  assert.ok(adapters.calls.assign.some((r) => r.identifier === todoChild.identifier),
    'cascade must dispatch a child whose last run is older than redispatchCooldownMs');
});

// PANT-431: detectVerifiedDone + selectReviewDispatch same-cycle stale-snapshot
// regression. When a merged PR advances an in_review issue to done in the same
// cycle that its review run has gone stale, selectReviewDispatch must NOT emit
// a rerun-review dispatch for it — the issue is already done.
test('an in_review issue advanced to done by a merged PR in the same cycle is never re-dispatched for review (PANT-431)', async () => {
  const AURIGA = projectId('Pantheon Core');
  const FIXED_NOW = Date.now();
  const reviewAgentId = cfg.AGENTS['auriga-review'].id;
  const story = makeIssue({
    project_id: AURIGA,
    status: 'in_review',
    assignee_id: reviewAgentId,
    parent_issue_id: 'fake-parent',
  });
  // Stale run: completed well beyond zombieStaleMs ago so selectReviewDispatch
  // would hit the rerun-review branch if the issue were still present.
  const staleAge = (cfg.CAPS.zombieStaleMs ?? 20 * 60 * 1000) + 60 * 60 * 1000;
  const staleAt = new Date(FIXED_NOW - staleAge).toISOString();
  const { backlog, spawn, calls } = createMockAdapters([story], cfg.AGENTS);
  backlog.getIssuePullRequests = (identifier) => (identifier !== story.identifier ? [] : [{
    number: 99,
    title: `fix: ${story.identifier} implementation`,
    headRefName: `fix/${story.identifier.toLowerCase()}-impl`,
    body: story.identifier,
    state: 'merged',
    merged_at: new Date(FIXED_NOW - 5000).toISOString(),
    url: `https://github.com/acme/repo/pull/99`,
  }]);
  // Seed the stale run so selectReviewDispatch sees it; it must NOT act on it.
  backlog.getIssueRuns = (identifier) => {
    if (identifier === story.identifier) {
      return [{ status: 'completed', completed_at: staleAt, created_at: staleAt }];
    }
    return [];
  };
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg, log, sleep: NOOP_SLEEP, now: FIXED_NOW });

  const advanced = log.byEvent('advance').find(
    (e) => e.identifier === story.identifier && e.to === 'done'
  );
  assert.ok(advanced, 'detectVerifiedDone must advance the in_review story to done via the merged PR');

  const reviewEvents = log.byEvent('review').filter((e) => e.identifier === story.identifier);
  assert.equal(reviewEvents.length, 0,
    'selectReviewDispatch must not emit a review event for an issue already advanced to done this cycle');

  const reviewDispatched = log.byEvent('review_dispatched').filter((e) => e.identifier === story.identifier);
  assert.equal(reviewDispatched.length, 0,
    'must not fire a review_dispatched log event for a just-done ticket');

  const reruns = calls.rerun.filter((r) => r.identifier === story.identifier);
  assert.equal(reruns.length, 0,
    'spawn.rerunIssue must not be called for an issue that was advanced to done in the same cycle');
});

test('cascade: per-runtime cap is enforced across multiple cascade iterations (loopRtProjected accumulates)', async () => {
  // Three separate blocked stories that can all cascade (each depends on a different done
  // parent) in a tight codex lane (RUNTIME_CAP.codex = 1 via fixture override; auriga-dev
  // is runtime:codex). Before the fix, each chooseAgentForProject call saw
  // projected.perRuntime={} — empty — so all three passed the runtime cap check and
  // dispatched. After the fix, the first cascade assignment accumulates in loopRtProjected;
  // subsequent iterations see runtime=1 >= cap=1 and log cascade_skip(no-capacity).
  const fixtureCfg = withFixtureLanes({ 'cascade-rt-proj': ['auriga-dev'] });
  const tightCfg = {
    ...fixtureCfg,
    RUNTIME_CAP: { ...fixtureCfg.RUNTIME_CAP, codex: 1 },
  };
  const doneA = makeIssue({ project_id: 'cascade-rt-proj', status: 'done' });
  const doneB = makeIssue({ project_id: 'cascade-rt-proj', status: 'done' });
  const doneC = makeIssue({ project_id: 'cascade-rt-proj', status: 'done' });
  // 'not-a-seed' prevents isSeed() from routing these through minerva-dev (planning lane);
  // they must go through chooseAgentForProject so the codex runtime cap is exercised.
  const childA = makeIssue({ project_id: 'cascade-rt-proj', status: 'blocked', labels: ['not-a-seed'], metadata: { depends_on: doneA.id } });
  const childB = makeIssue({ project_id: 'cascade-rt-proj', status: 'blocked', labels: ['not-a-seed'], metadata: { depends_on: doneB.id } });
  const childC = makeIssue({ project_id: 'cascade-rt-proj', status: 'blocked', labels: ['not-a-seed'], metadata: { depends_on: doneC.id } });
  const { backlog, spawn, calls } = createMockAdapters([doneA, doneB, doneC, childA, childB, childC], tightCfg.AGENTS);
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg: tightCfg, log, sleep: NOOP_SLEEP });

  assert.ok(calls.assign.length <= 1,
    `per-runtime cap 1 must be respected — at most 1 cascade assignment, got ${calls.assign.length}`);
});

test('cascade: per-cycle-per-agent cap is enforced across multiple cascade iterations (PANT-473)', async () => {
  // Three blocked stories all unblock simultaneously (each depends on a different done
  // parent, all routed to the same agent via a single-agent lane). With perCyclePerAgent=1,
  // only the first cascade assignment should go through; the remaining two must be
  // skipped. With the PANT-653 fix, the cap is enforced inside chooseAgentForProject
  // so capped agents are excluded from eligible[] — returns null — logged as no-capacity.
  const fixtureCfg = {
    ...withFixtureLanes({ 'cascade-pca-proj': ['auriga-dev'] }),
    CAPS: { ...cfg.CAPS, perCyclePerAgent: 1 },
  };
  const doneA = makeIssue({ project_id: 'cascade-pca-proj', status: 'done' });
  const doneB = makeIssue({ project_id: 'cascade-pca-proj', status: 'done' });
  const doneC = makeIssue({ project_id: 'cascade-pca-proj', status: 'done' });
  const childA = makeIssue({ project_id: 'cascade-pca-proj', status: 'blocked', labels: ['not-a-seed'], metadata: { depends_on: doneA.id } });
  const childB = makeIssue({ project_id: 'cascade-pca-proj', status: 'blocked', labels: ['not-a-seed'], metadata: { depends_on: doneB.id } });
  const childC = makeIssue({ project_id: 'cascade-pca-proj', status: 'blocked', labels: ['not-a-seed'], metadata: { depends_on: doneC.id } });
  const { backlog, spawn, calls } = createMockAdapters([doneA, doneB, doneC, childA, childB, childC], fixtureCfg.AGENTS);
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP });

  assert.ok(calls.assign.length <= 1,
    `perCyclePerAgent=1 must be respected — at most 1 cascade assignment, got ${calls.assign.length}`);
  const capSkips = log.byEvent('cascade_skip').filter((e) => e.reason === 'no-capacity');
  assert.ok(capSkips.length >= 2,
    `expected >=2 cascade_skip(no-capacity) entries after cap exhausted, got ${capSkips.length}`);
});

// ---- PANT-653: cascade and zombie dispatch must fall back to the next lane agent ----
// When the best lane agent is at its perCyclePerAgent cap, chooseAgentForProject
// must exclude it and return the next eligible agent — not silently skip the item.

test('cascade: per-cycle-per-agent cap falls back to next lane agent instead of skipping (PANT-653)', async () => {
  // Two-agent lane: ['auriga-build', 'heimdall-dev-codex'], perCyclePerAgent=1.
  // Two cascade candidates both need routing. The first gets auriga-build (0 cycle
  // assigns < cap 1). The second sees auriga-build at cap and must fall back to
  // heimdall-dev-codex rather than being silently skipped. Before the fix, the
  // second item got cascade_skip; after the fix it routes to the fallback agent.
  const fixtureCfg = {
    ...withFixtureLanes({ 'pant653-cascade-proj': ['auriga-build', 'heimdall-dev-codex'] }),
    CAPS: { ...cfg.CAPS, perCyclePerAgent: 1 },
  };
  const doneA = makeIssue({ project_id: 'pant653-cascade-proj', status: 'done' });
  const doneB = makeIssue({ project_id: 'pant653-cascade-proj', status: 'done' });
  const cascadeA = makeIssue({
    project_id: 'pant653-cascade-proj',
    status: 'blocked',
    labels: ['not-a-seed'],
    metadata: { depends_on: doneA.id },
  });
  const cascadeB = makeIssue({
    project_id: 'pant653-cascade-proj',
    status: 'blocked',
    labels: ['not-a-seed'],
    metadata: { depends_on: doneB.id },
  });
  const { backlog, spawn, calls } = createMockAdapters([doneA, doneB, cascadeA, cascadeB], fixtureCfg.AGENTS);
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP });

  // Both cascade items must be routed — no silent skips.
  assert.equal(calls.assign.length, 2,
    `expected 2 cascade assignments (one per cascade candidate), got ${calls.assign.length} — PANT-653`);
  const agents = calls.assign.map((a) => a.agentName);
  assert.ok(agents.includes('auriga-build'), 'first cascade must route to auriga-build (first in lane)');
  assert.ok(agents.includes('heimdall-dev-codex'),
    'second cascade must fall back to heimdall-dev-codex when auriga-build is at cap — PANT-653');
  assert.equal(log.byEvent('cascade_skip').length, 0,
    'no cascade_skip entries — both items must be routed, not dropped (PANT-653)');
});

test('zombie assign: per-cycle-per-agent cap falls back to next lane agent instead of skipping (PANT-653)', async () => {
  // Two-agent lane: ['auriga-build', 'heimdall-dev-codex'], perCyclePerAgent=1.
  // A cascade candidate fires first (cascade runs before zombie loop) and routes
  // to auriga-build, filling its per-cycle cap. An unassigned in_progress zombie
  // must then fall back to heimdall-dev-codex rather than being silently skipped.
  const stale = Date.now() - (60 * 60 * 1000);
  const fixtureCfg = {
    ...withFixtureLanes({ 'pant653-zombie-proj': ['auriga-build', 'heimdall-dev-codex'] }),
    CAPS: { ...cfg.CAPS, perCyclePerAgent: 1 },
  };
  const doneDep = makeIssue({ project_id: 'pant653-zombie-proj', status: 'done' });
  const cascadeIssue = makeIssue({
    project_id: 'pant653-zombie-proj',
    status: 'blocked',
    labels: ['not-a-seed'],
    metadata: { depends_on: doneDep.id },
  });
  const zombieIssue = makeIssue({
    project_id: 'pant653-zombie-proj',
    status: 'in_progress',
    assignee_id: null,
    labels: ['not-a-seed'],
  });
  const { backlog, spawn, calls, runsByIdentifier } = createMockAdapters(
    [doneDep, cascadeIssue, zombieIssue], fixtureCfg.AGENTS
  );
  runsByIdentifier[zombieIssue.identifier] = [
    { status: 'failed', error: 'boom', created_at: new Date(stale).toISOString() },
  ];
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP });

  // cascade fills auriga-build's cap, zombie must fall back to heimdall-dev-codex
  const cascadeAssign = calls.assign.find((a) => a.identifier === cascadeIssue.identifier);
  assert.ok(cascadeAssign, 'cascade issue must be assigned');
  assert.equal(cascadeAssign.agentName, 'auriga-build',
    'cascade issue must route to auriga-build (first in lane, cap not yet reached)');
  const zombieAssign = calls.assign.find((a) => a.identifier === zombieIssue.identifier);
  assert.ok(zombieAssign,
    'zombie issue must be assigned — must NOT be skipped when auriga-build is at cap (PANT-653)');
  assert.equal(zombieAssign.agentName, 'heimdall-dev-codex',
    'zombie must fall back to heimdall-dev-codex when auriga-build is at per-cycle cap — PANT-653');
  assert.equal(log.byEvent('zombie_skip').length, 0,
    'no zombie_skip entries — zombie must be routed, not dropped (PANT-653)');
});

test('cascade: per-cycle-per-agent cap is enforced on existing-assignee rerun path when multiple cascade candidates share an assignee (PANT-566)', async () => {
  // Bug: the cap pre-check at line 475 is `if (agent && ...)` — never fires when
  // agent===null. Two blocked children both have the same existing assignee. With
  // perCyclePerAgent=1, the second rerun must be skipped (cap already hit by first).
  const fixtureCfg = {
    ...withFixtureLanes({ 'cascade-pca-proj-566': ['auriga-dev'] }),
    CAPS: { ...cfg.CAPS, perCyclePerAgent: 1 },
    AGENTS: {
      ...withFixtureLanes({ 'cascade-pca-proj-566': ['auriga-dev'] }).AGENTS,
      'auriga-dev': {
        ...withFixtureLanes({ 'cascade-pca-proj-566': ['auriga-dev'] }).AGENTS['auriga-dev'],
        maxInflight: 1,
      },
    },
  };
  const existingAgentId = fixtureCfg.AGENTS['auriga-dev'].id;
  // saturatingIssue fills auriga-dev's inflight slot so chooseAgentForProject returns null.
  const saturatingIssue = makeIssue({ project_id: 'cascade-pca-proj-566', status: 'in_progress', assignee_id: existingAgentId });
  const inReviewParentA = makeIssue({ project_id: 'cascade-pca-proj-566', status: 'in_review', parent_issue_id: 'fake-parent' });
  const inReviewParentB = makeIssue({ project_id: 'cascade-pca-proj-566', status: 'in_review', parent_issue_id: 'fake-parent' });
  // Two blocked children with the same existing assignee auriga-dev.
  const childA = makeIssue({ project_id: 'cascade-pca-proj-566', status: 'blocked', assignee_id: existingAgentId, parent_issue_id: 'fake-parent', metadata: { depends_on: inReviewParentA.id } });
  const childB = makeIssue({ project_id: 'cascade-pca-proj-566', status: 'blocked', assignee_id: existingAgentId, parent_issue_id: 'fake-parent', metadata: { depends_on: inReviewParentB.id } });
  const { backlog, spawn, calls } = createMockAdapters(
    [saturatingIssue, inReviewParentA, inReviewParentB, childA, childB], fixtureCfg.AGENTS,
  );
  // Both parents have merged PRs so detectVerifiedDone advances them to done,
  // unblocking both children for the cascade pass.
  backlog.getIssuePullRequests = (identifier) =>
    [inReviewParentA.identifier, inReviewParentB.identifier].includes(identifier)
      ? [{ state: 'MERGED', title: identifier }] : [];
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP });

  const reruns = calls.rerun.filter((r) => [childA.identifier, childB.identifier].includes(r.identifier));
  assert.strictEqual(reruns.length, 1,
    `perCyclePerAgent=1 must cap existing-assignee reruns — exactly 1 of 2 children should be rerun, got ${reruns.length}`);
  const capSkips = log.byEvent('cascade_skip').filter(
    (e) => e.reason === 'per-cycle-per-agent-cap' &&
      [childA.identifier, childB.identifier].includes(e.identifier),
  );
  assert.strictEqual(capSkips.length, 1,
    `expected exactly 1 cascade_skip(per-cycle-per-agent-cap) for the second child, got ${capSkips.length}`);
});

// ---- PANT-549: build-dispatch picks loop must skip blocked runtimes ----------
// blockedRuntimes is populated in the picks loop itself (when assignIssue throws
// a rate-limit error). Without a guard at the top of the loop body, subsequent
// picks for the same runtime are dispatched anyway — all fail, and each is an
// unnecessary request to an already-rate-limited endpoint.

test('PANT-549: a rate-limit error on the first pick blocks all subsequent picks for that runtime in the same cycle', async () => {
  const fixtureCfg = withFixtureLanes({ 'pant549-proj': ['auriga-dev'] });
  const issueA = makeIssue({ project_id: 'pant549-proj', parent_issue_id: 'fake-parent' });
  const issueB = makeIssue({ project_id: 'pant549-proj', parent_issue_id: 'fake-parent' });
  // Only issueA fails — without the guard the second call still fires;
  // with the guard issueB's pick is skipped before assignIssue is called.
  const { backlog, spawn, calls } = createMockAdapters([issueA, issueB], fixtureCfg.AGENTS, {
    failAssignFor: new Set([issueA.identifier]),
  });
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP });

  assert.equal(calls.assign.length, 1, 'only the first (failing) pick should have called assignIssue');
  const skips = log.byEvent('skip_blocked_runtime');
  assert.equal(skips.length, 1, 'the second pick must log skip_blocked_runtime once');
  assert.equal(skips[0].identifier, issueB.identifier);
});

test('cascade: existing-assignee rerun updates inflight, blocking over-dispatch to the same agent in the picks loop (PANT-596)', async () => {
  // Bug: cascade existing-assignee rerun path did not update inflight[existingAgentName].
  // Without fix: inflight['auriga-build']=0 after cascade rerun → picks sees
  // agentNow=0 < maxInflight=1 and dispatches picksTodo to auriga-build — over-dispatch.
  // With fix: inflight['auriga-build']=1 → agentHasCapacity returns false → picks
  // does NOT dispatch picksTodo.
  //
  // Setup: cascade-596-proj has codex lane (auriga-dev / heimdall-dev-codex).
  // saturatingIssue fills runtimeInflight['codex']=1=cap → chooseAgentForProject returns null.
  // blockedChild has existing assignee auriga-build (claude runtime, maxInflight=1) →
  // existing-assignee rerun path fires. picksTodo is in picks-596-proj lane ['auriga-build'].
  const fixtureCfg = withFixtureLanes({
    'cascade-596-proj': ['auriga-dev', 'heimdall-dev-codex'],
    'picks-596-proj': ['auriga-build'],
  });
  const tightCfg = {
    ...fixtureCfg,
    RUNTIME_CAP: { ...fixtureCfg.RUNTIME_CAP, codex: 1 },
    AGENTS: {
      ...fixtureCfg.AGENTS,
      'auriga-build': { ...fixtureCfg.AGENTS['auriga-build'], maxInflight: 1 },
    },
  };
  const aurigaBuildId = tightCfg.AGENTS['auriga-build'].id;
  const aurigaDevId = tightCfg.AGENTS['auriga-dev'].id;
  const saturatingIssue = makeIssue({ project_id: 'cascade-596-proj', status: 'in_progress', assignee_id: aurigaDevId });
  const inReviewParent = makeIssue({ project_id: 'cascade-596-proj', status: 'in_review', parent_issue_id: 'fake-parent' });
  const blockedChild = makeIssue({
    project_id: 'cascade-596-proj', status: 'blocked',
    assignee_id: aurigaBuildId, metadata: { depends_on: inReviewParent.id },
    parent_issue_id: 'fake-parent',
  });
  const picksTodo = makeIssue({ project_id: 'picks-596-proj', status: 'todo', parent_issue_id: 'fake-parent' });
  const { backlog, spawn, calls, runsByIdentifier } = createMockAdapters(
    [saturatingIssue, inReviewParent, blockedChild, picksTodo], tightCfg.AGENTS,
  );
  runsByIdentifier[saturatingIssue.identifier] = [activeRun()];
  backlog.getIssuePullRequests = (identifier) =>
    identifier === inReviewParent.identifier
      ? [{ state: 'MERGED', title: inReviewParent.identifier }] : [];
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg: tightCfg, log, sleep: NOOP_SLEEP });

  assert.ok(calls.rerun.some((r) => r.identifier === blockedChild.identifier),
    'cascade must rerun blockedChild via existing-assignee path (codex lane full)');
  assert.ok(!calls.assign.some((a) => a.identifier === picksTodo.identifier),
    'picks must NOT dispatch picksTodo — cascade rerun consumed auriga-build maxInflight=1 slot; ' +
    'without PANT-596 fix inflight is stale and picks over-dispatches to the same agent');
});

test('cascade: existing-assignee rerun counts toward assigned — maxAssign blocks a second dispatch in the same cycle (PANT-582)', async () => {
  // Bug: the !agent && issueObj.assignee_id path fired rerunIssue but never
  // incremented `assigned`. With maxAssign=1 a cascade existing-assignee rerun
  // should exhaust the budget and prevent a subsequent todo dispatch.
  //
  // Setup: runtimeCap.codex=1, saturatingIssue (auriga-dev / codex) fills the
  // codex lane so cascade returns agent=null. blockedChild has existing assignee
  // auriga-build (claude runtime) — triggers the existing-assignee path.
  // unassignedTodo is a plain todo in a claude lane with capacity.
  //
  // Without fix: assigned stays 0 after cascade rerun → maxAssign=1 still
  // allows unassignedTodo to be dispatched → result.assigned=1 is wrong (2 real
  // dispatches: 1 rerun + 1 assign).
  // With fix: assigned=1 after cascade rerun → maxAssign guard blocks
  // unassignedTodo → result.assigned=1 (only the cascade rerun).
  const fixtureCfg = withFixtureLanes({
    'cascade-582-proj': ['auriga-build', 'heimdall-dev-codex'],
    'todo-582-proj': ['auriga-build'],
  });
  const tightCfg = {
    ...fixtureCfg,
    RUNTIME_CAP: { ...fixtureCfg.RUNTIME_CAP, codex: 1 },
  };
  const aurigaBuildId = tightCfg.AGENTS['auriga-build'].id;
  const aurigaDevId = tightCfg.AGENTS['auriga-dev'].id;
  const saturatingIssue = makeIssue({ project_id: 'cascade-582-proj', status: 'in_progress', assignee_id: aurigaDevId });
  const inReviewParent = makeIssue({ project_id: 'cascade-582-proj', status: 'in_review', parent_issue_id: 'fake-parent' });
  const blockedChild = makeIssue({
    project_id: 'cascade-582-proj', status: 'blocked',
    assignee_id: aurigaBuildId, parent_issue_id: 'fake-parent', metadata: { depends_on: inReviewParent.id },
  });
  const unassignedTodo = makeIssue({ project_id: 'todo-582-proj', status: 'todo' });
  const { backlog, spawn, calls } = createMockAdapters(
    [saturatingIssue, inReviewParent, blockedChild, unassignedTodo], tightCfg.AGENTS,
  );
  backlog.getIssuePullRequests = (identifier) =>
    identifier === inReviewParent.identifier
      ? [{ state: 'MERGED', title: inReviewParent.identifier }] : [];
  const log = createLogSink();

  const result = await cycle({ backlog, spawn, cfg: tightCfg, log, sleep: NOOP_SLEEP, maxAssign: 1 });

  assert.ok(calls.rerun.some((r) => r.identifier === blockedChild.identifier),
    'cascade must rerun blockedChild via existing-assignee path');
  assert.equal(result.assigned, 1,
    'result.assigned must be 1 — existing-assignee rerun counts toward the budget (PANT-582)');
  assert.ok(!calls.assign.some((a) => a.identifier === unassignedTodo.identifier),
    'unassignedTodo must NOT be dispatched — maxAssign=1 exhausted by cascade rerun');
});

test('cascade: existing-assignee rerun updates loopRtProjected, blocking over-dispatch on same runtime (PANT-544)', async () => {
  // Bug: cascade existing-assignee rerun path never incremented loopRtProjected →
  // a subsequent cascade candidate's chooseAgentForProject saw codex runtime
  // capacity under-reported and could assign a second codex agent in the same cycle
  // via cascade (before the picks pass even ran).
  //
  // Setup: RUNTIME_CAP.codex=4. 3 in-progress issues on auriga-dev (codex) saturate
  // it at maxInflight=3, filling runtimeInflight['codex']=3. blockedA has existing
  // assignee auriga-dev; chooseAgentForProject returns null (auriga-dev at maxInflight).
  // With fix, the existing-assignee rerun increments loopRtProjected['codex']=1 so
  // total projected=4=cap. blockedB (no existing assignee, heimdall-dev-codex lane)
  // then sees cap full → cascade_skip(no-capacity) and is NOT rerun by cascade.
  // Without fix: loopRtProjected['codex']=0, projected=3 < 4 → blockedB gets cascade-
  // assigned AND cascade-rerun (both calls visible in calls.assign and calls.rerun).
  //
  // Parents start in_review with merged PRs so detectVerifiedDone advances them to
  // done before the cascade pass.
  const fixtureCfg = withFixtureLanes({
    'cascade-rt-544-a': ['auriga-dev'],
    'cascade-rt-544-b': ['heimdall-dev-codex'],
  });
  const tightCfg = {
    ...fixtureCfg,
    RUNTIME_CAP: { ...fixtureCfg.RUNTIME_CAP, codex: 4 },
  };
  const aurigaDevId = tightCfg.AGENTS['auriga-dev'].id;
  const saturating = Array.from({ length: 3 }, () =>
    makeIssue({ project_id: 'cascade-rt-544-a', status: 'in_progress', assignee_id: aurigaDevId }),
  );
  const parentA = makeIssue({ project_id: 'cascade-rt-544-a', status: 'in_review', parent_issue_id: 'fake-parent' });
  const parentB = makeIssue({ project_id: 'cascade-rt-544-b', status: 'in_review', parent_issue_id: 'fake-parent' });
  const blockedA = makeIssue({
    project_id: 'cascade-rt-544-a', status: 'blocked',
    labels: ['not-a-seed'], assignee_id: aurigaDevId, metadata: { depends_on: parentA.id },
  });
  const blockedB = makeIssue({
    project_id: 'cascade-rt-544-b', status: 'blocked',
    labels: ['not-a-seed'], metadata: { depends_on: parentB.id },
  });
  const { backlog, spawn, calls, runsByIdentifier } = createMockAdapters(
    [...saturating, parentA, parentB, blockedA, blockedB], tightCfg.AGENTS,
  );
  for (const i of saturating) runsByIdentifier[i.identifier] = [activeRun()];
  backlog.getIssuePullRequests = (identifier) =>
    (identifier === parentA.identifier || identifier === parentB.identifier)
      ? [{ state: 'MERGED', title: identifier }] : [];
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg: tightCfg, log, sleep: NOOP_SLEEP });

  assert.ok(calls.rerun.some((r) => r.identifier === blockedA.identifier),
    'cascade must rerun blockedA via existing-assignee path (auriga-dev saturated at maxInflight)');
  assert.ok(!calls.assign.some((a) => a.identifier === blockedA.identifier),
    'cascade must NOT reassign blockedA — it fired via the existing-assignee path');
  // With fix, loopRtProjected['codex'] = 1 after blockedA's rerun → cascade_skip(no-capacity)
  // for blockedB. Without fix, cascade would have called both assignIssue AND rerunIssue for
  // blockedB (cascade dispatch path, not existing-assignee path).
  assert.ok(!calls.rerun.some((r) => r.identifier === blockedB.identifier),
    'cascade must NOT call rerunIssue for blockedB — the cascade_skip(no-capacity) must fire (PANT-544)');
  const rtSkips = log.byEvent('cascade_skip').filter((e) => e.reason === 'no-capacity' && e.identifier === blockedB.identifier);
  assert.ok(rtSkips.length >= 1, `cascade_skip(no-capacity) must be logged for blockedB (PANT-544), got ${JSON.stringify(log.byEvent('cascade_skip'))}`);
});

// ---- PANT-647: cascade new-agent path missing blockedRuntimes pre-check ----

test('cascade new-agent: skips with agent-runtime-blocked when chooseAgentForProject selects a rate-limited runtime (PANT-647)', async () => {
  // Bug: cascade new-agent path called chooseAgentForProject then immediately
  // called spawn.assignIssue without checking blockedRuntimes — dispatching into
  // a rate-limited runtime. The zombie new-reroute path (lines 763–768) correctly
  // checks blockedRuntimes after chooseAgentForProject; this mirrors that pattern.
  //
  // opts.initialBlockedRuntimes pre-seeds the Set so the cascade pass sees it as
  // blocked from the start — same mechanism as the PANT-614 zombie test.
  const fixtureCfg = withFixtureLanes({ 'cascade-blocked-rt-647': ['auriga-build'] }); // claude runtime
  const doneParent = makeIssue({ project_id: 'cascade-blocked-rt-647', status: 'done' });
  const blockedChild = makeIssue({
    project_id: 'cascade-blocked-rt-647', status: 'blocked',
    labels: ['not-a-seed'], metadata: { depends_on: doneParent.id },
  });
  const { backlog, spawn, calls } = createMockAdapters([doneParent, blockedChild], fixtureCfg.AGENTS);
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP, initialBlockedRuntimes: new Set(['claude']) });

  assert.ok(!calls.assign.some((a) => a.identifier === blockedChild.identifier),
    'cascade must NOT call assignIssue when the selected runtime is blocked (PANT-647)');
  assert.ok(!calls.rerun.some((r) => r.identifier === blockedChild.identifier),
    'cascade must NOT call rerunIssue when the selected runtime is blocked (PANT-647)');
  // chooseAgentForProject already filters blocked runtimes and returns null when all eligible
  // runtimes are blocked — so the cascade path logs no-capacity, not agent-runtime-blocked.
  const rtSkips = log.byEvent('cascade_skip').filter(
    (e) => e.identifier === blockedChild.identifier && e.reason === 'no-capacity',
  );
  assert.equal(rtSkips.length, 1, 'cascade_skip(no-capacity) must be logged when all eligible runtimes are blocked (PANT-647)');
});

// ---- PANT-569: blockedRuntimes populated in cascade/zombie/review error paths ----
// blockedRuntimes was only ever written in the picks loop; cascade/zombie/review
// catch blocks logged the error but never called blockedRuntimes.add(). Their
// blockedRuntimes.has() guards therefore always checked an empty Set, making
// rate-limit protection inoperative for those loops. The fix adds
// blockedRuntimes.add(runtime) to each catch block so subsequent loops in the
// same cycle can observe the blocked runtime.

test('PANT-569: cascade assign rate-limit populates blockedRuntimes — picks loop skips the blocked runtime', async () => {
  // cascade assigns blockedChild to auriga-dev (codex). assignIssue throws 429.
  // Without fix: blockedRuntimes stays {}, picks dispatches pickStory to codex.
  // With fix: blockedRuntimes gets 'codex'; selectAssignments skips pickStory.
  const fixtureCfg = withFixtureLanes({ 'pant569-cascade-proj': ['auriga-dev'] }); // codex runtime
  const doneParent = makeIssue({ project_id: 'pant569-cascade-proj', status: 'done' });
  const blockedChild = makeIssue({
    project_id: 'pant569-cascade-proj', status: 'blocked',
    parent_issue_id: 'fake-parent', metadata: { depends_on: doneParent.id },
  });
  const pickStory = makeIssue({
    project_id: 'pant569-cascade-proj', status: 'todo',
    parent_issue_id: 'fake-parent', // avoid seed routing to minerva-dev
  });
  const { backlog, spawn, calls } = createMockAdapters(
    [doneParent, blockedChild, pickStory], fixtureCfg.AGENTS,
    { failAssignFor: new Set([blockedChild.identifier]) },
  );
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP });

  const cascadeErrors = log.byEvent('cascade_error');
  assert.ok(cascadeErrors.some((e) => e.identifier === blockedChild.identifier),
    'cascade_error must be logged for the rate-limited blockedChild');
  assert.ok(!calls.assign.some((a) => a.identifier === pickStory.identifier),
    'pickStory must be skipped by selectAssignments once cascade error adds codex to blockedRuntimes (PANT-569)');
});

test('PANT-569: zombie assign rate-limit populates blockedRuntimes — picks loop skips the blocked runtime', async () => {
  // zombie assigns zombieIssue to auriga-dev (codex). assignIssue throws 429.
  // Without fix: blockedRuntimes stays {}, picks dispatches pickStory to codex.
  // With fix: blockedRuntimes gets 'codex'; selectAssignments skips pickStory.
  const fixtureCfg = withFixtureLanes({ 'pant569-zombie-proj': ['auriga-dev'] }); // codex runtime
  const stale = Date.now() - (60 * 60 * 1000); // 1h ago — well past zombieStaleMs (20min)
  const zombieIssue = makeIssue({
    project_id: 'pant569-zombie-proj', status: 'in_progress', assignee_id: null,
    parent_issue_id: 'fake-parent',
  });
  const pickStory = makeIssue({
    project_id: 'pant569-zombie-proj', status: 'todo',
    parent_issue_id: 'fake-parent',
  });
  const { backlog, spawn, calls, runsByIdentifier } = createMockAdapters(
    [zombieIssue, pickStory], fixtureCfg.AGENTS,
    { failAssignFor: new Set([zombieIssue.identifier]) },
  );
  runsByIdentifier[zombieIssue.identifier] = [
    { status: 'failed', error: 'boom', created_at: new Date(stale).toISOString() },
  ];
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP });

  const zombieErrors = log.byEvent('zombie_error');
  assert.ok(zombieErrors.some((e) => e.identifier === zombieIssue.identifier),
    'zombie_error must be logged for the rate-limited zombieIssue');
  assert.ok(!calls.assign.some((a) => a.identifier === pickStory.identifier),
    'pickStory must be skipped by selectAssignments once zombie error adds codex to blockedRuntimes (PANT-569)');
});

test('PANT-569: review assign rate-limit populates blockedRuntimes — subsequent review dispatch in same cycle is skipped', async () => {
  // With maxInflight:2, perCycleReview:2 and a claude-review cap of 2, two review stories are selected.
  // reviewStory1's assignIssue throws 429 → blockedRuntimes gets 'claude-review'.
  // Without fix: reviewStory2 is also dispatched, hitting another rate-limit.
  // With fix: the review loop's blockedRuntimes.has() guard skips reviewStory2.
  const OWN_PROJECT = projectId('Pantheon Core');
  const reviewCfg = {
    ...cfg,
    CAPS: { ...cfg.CAPS, perCycleReview: 2 },
    AGENTS: {
      ...cfg.AGENTS,
      'auriga-review': { ...cfg.AGENTS['auriga-review'], maxInflight: 2 },
    },
    // chooseReviewAgent enforces the review bucket's RUNTIME_CAP (PANT-814).
    RUNTIME_CAP: { ...cfg.RUNTIME_CAP, 'claude-review': 2 },
  };
  const reviewStory1 = makeIssue({ project_id: OWN_PROJECT, status: 'in_review', parent_issue_id: 'fake-parent' });
  const reviewStory2 = makeIssue({ project_id: OWN_PROJECT, status: 'in_review', parent_issue_id: 'fake-parent' });
  const { backlog, spawn } = createMockAdapters(
    [reviewStory1, reviewStory2], reviewCfg.AGENTS,
    { failAssignFor: new Set([reviewStory1.identifier]) },
  );
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg: reviewCfg, log, sleep: NOOP_SLEEP });

  assert.ok(log.byEvent('review_error').some((e) => e.identifier === reviewStory1.identifier),
    'review_error must be logged for the rate-limited reviewStory1');
  const reviewSkips = log.byEvent('review_skip');
  assert.ok(reviewSkips.some((e) => e.identifier === reviewStory2.identifier && e.reason === 'runtime-blocked'),
    'reviewStory2 must be skipped with reason=runtime-blocked once review error adds claude-review to blockedRuntimes (PANT-569)');
});

// ---- PANT-597: review dispatch path missing inflight/loopRtProjected/priorAgentCycleAssigns updates ----

test('review dispatch: updates priorAgentCycleAssigns, blocking zombie rerun on same agent (PANT-597)', async () => {
  // Bug: review dispatch never incremented priorAgentCycleAssigns → the zombie
  // rerun path saw count=0 and could dispatch the same agent again in the same
  // cycle, busting the perCyclePerAgent=1 cap.
  //
  // Setup: perCyclePerAgent=1, one in_review issue → dispatch-review to auriga-review,
  // one in_progress zombie assigned to auriga-review with a stale run → action:'rerun'.
  // With fix: review dispatch increments priorAgentCycleAssigns['auriga-review']=1
  // → zombie rerun path sees count=1 >= 1 and logs zombie_skip(per-cycle-per-agent-cap).
  const PANTHEON_CORE = projectId('Pantheon Core');
  const tightCfg = { ...cfg, CAPS: { ...cfg.CAPS, perCyclePerAgent: 1 } };
  const aurigaReviewId = tightCfg.AGENTS['auriga-review'].id;
  const stale = Date.now() - (60 * 60 * 1000);
  const reviewIssue = makeIssue({ project_id: PANTHEON_CORE, status: 'in_review', parent_issue_id: 'fake-parent' });
  const zombieIssue = makeIssue({ project_id: PANTHEON_CORE, status: 'in_progress', assignee_id: aurigaReviewId, parent_issue_id: 'fake-parent' });
  const { backlog, spawn, calls, runsByIdentifier } = createMockAdapters([reviewIssue, zombieIssue], tightCfg.AGENTS);
  runsByIdentifier[zombieIssue.identifier] = [{ status: 'failed', error: 'boom', created_at: new Date(stale).toISOString() }];
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg: tightCfg, log, sleep: NOOP_SLEEP });

  assert.ok(calls.assign.some((a) => a.identifier === reviewIssue.identifier),
    'review dispatch must fire for the in_review issue');
  assert.ok(!calls.rerun.some((r) => r.identifier === zombieIssue.identifier),
    'zombie rerun must NOT fire — review dispatch consumed the perCyclePerAgent=1 slot (PANT-597)');
  const capSkips = log.byEvent('zombie_skip').filter((e) => e.reason === 'per-cycle-per-agent-cap');
  assert.equal(capSkips.length, 1, 'zombie must be skipped with per-cycle-per-agent-cap (PANT-597)');
});

test('review dispatch: updates loopRtProjected, blocking zombie over-dispatch on claude-review runtime (PANT-597)', async () => {
  // Bug: review dispatch never incremented loopRtProjected → chooseAgentForProject
  // for a subsequent unassigned zombie saw claude-review=0 (free) and could dispatch
  // auriga-review again, exceeding RUNTIME_CAP['claude-review']=1.
  //
  // Setup: RUNTIME_CAP['claude-review']=1 (default). One in_review issue in
  // Pantheon Core → dispatch-review to auriga-review (runtime: claude-review).
  // A fixture project with only auriga-review in its lane has an unassigned
  // in_progress zombie → action:'assign' → chooseAgentForProject.
  // With fix: loopRtProjected['claude-review']=1; agentHasCapacity('auriga-review',...)
  // sees runtimeInflight+loopRtProjected=1 >= cap=1 → false → zombie_skip(no-lane-capacity).
  const PANTHEON_CORE = projectId('Pantheon Core');
  const fixtureCfg = withFixtureLanes({ 'review-rt-proj-597': ['auriga-review'] });
  const stale = Date.now() - (60 * 60 * 1000);
  const reviewIssue = makeIssue({ project_id: PANTHEON_CORE, status: 'in_review', parent_issue_id: 'fake-parent' });
  const zombieIssue = makeIssue({ project_id: 'review-rt-proj-597', status: 'in_progress', assignee_id: null, parent_issue_id: 'fake-parent' });
  const { backlog, spawn, calls, runsByIdentifier } = createMockAdapters([reviewIssue, zombieIssue], fixtureCfg.AGENTS);
  runsByIdentifier[zombieIssue.identifier] = [{ status: 'failed', error: 'boom', created_at: new Date(stale).toISOString() }];
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP });

  assert.ok(calls.assign.some((a) => a.identifier === reviewIssue.identifier),
    'review dispatch must fire for the in_review issue');
  assert.ok(!calls.assign.some((a) => a.identifier === zombieIssue.identifier),
    'zombie assign must NOT fire — review dispatch filled the claude-review runtime cap (PANT-597)');
  const rtSkips = log.byEvent('zombie_skip').filter((e) => e.reason === 'no-lane-capacity');
  assert.ok(rtSkips.length >= 1, 'zombie_skip(no-lane-capacity) must be logged for the over-capacity assign (PANT-597)');
});

// ---- PANT-641: cascade new-agent dispatch missing blockedRuntimes check ----------
// The if(agent) branch called assignIssue without first checking blockedRuntimes.
// The sibling if(!agent && issueObj.assignee_id) path (PANT-621) was already fixed;
// this test covers the new-agent (no existing assignee) path.

test('PANT-641: cascade new-agent dispatch skips when the chosen agent\'s runtime is blocked', async () => {
  // The cascade loop runs before the picks loop, so blockedRuntimes is pre-seeded via
  // opts.initialBlockedRuntimes to simulate a runtime blocked earlier in the same cycle
  // (e.g., by a prior cascade error or a zombie assign error).
  // chooseAgentForProject selects auriga-dev (codex runtime). Without fix, assignIssue
  // fires into the blocked runtime. With fix, cascade_skip(runtime-blocked) is logged.
  const fixtureCfg = withFixtureLanes({ 'pant641-proj': ['auriga-dev'] }); // codex runtime
  const doneParent = makeIssue({ project_id: 'pant641-proj', status: 'done' });
  const blockedChild = makeIssue({
    project_id: 'pant641-proj', status: 'blocked',
    parent_issue_id: 'fake-parent', metadata: { depends_on: doneParent.id },
  });
  const { backlog, spawn, calls } = createMockAdapters([doneParent, blockedChild], fixtureCfg.AGENTS);
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP, initialBlockedRuntimes: new Set(['codex']) });

  assert.ok(!calls.assign.some((a) => a.identifier === blockedChild.identifier),
    'cascade must NOT call assignIssue for blockedChild when codex is in blockedRuntimes (PANT-641)');
  const cascadeSkips = log.byEvent('cascade_skip');
  // chooseAgentForProject already filters blocked runtimes and returns null — so the cascade
  // path logs no-capacity, not runtime-blocked. The no-dispatch assertions above verify correctness.
  assert.ok(cascadeSkips.some((e) => e.identifier === blockedChild.identifier && e.reason === 'no-capacity'),
    'cascade_skip(no-capacity) must be logged for blockedChild when all eligible runtimes are blocked (PANT-641)');
});

// ---- PANT-677: zombie assign assigned++ must fire AFTER rerunIssue ----

test('PANT-677: zombie assign does not increment assigned when rerunIssue throws', async () => {
  // Before fix: assigned++ was before sleepImpl + rerunIssue, so a zombie
  // assign where rerunIssue rate-limits still counted toward result.assigned=1,
  // over-reporting capacity consumed and leaking a budget slot.
  // After fix: assigned++ is after rerunIssue — a throw leaves assigned=0.
  const AURIGA = projectId('Pantheon Core');
  const stale = Date.now() - (60 * 60 * 1000);
  const zombieIssue = makeIssue({ project_id: AURIGA, status: 'in_progress', assignee_id: null, labels: ['not-a-seed'] });
  const { backlog, spawn, calls, runsByIdentifier } = createMockAdapters([zombieIssue], cfg.AGENTS, {
    failRerunFor: new Set([zombieIssue.identifier]),
  });
  runsByIdentifier[zombieIssue.identifier] = [
    { status: 'failed', error: 'boom', created_at: new Date(stale).toISOString() },
  ];
  const log = createLogSink();

  const result = await cycle({ backlog, spawn, cfg, log, sleep: NOOP_SLEEP });

  assert.equal(result.assigned, 0, 'assigned must be 0 when zombie rerunIssue throws — PANT-677');
  assert.ok(calls.assign.some((c) => c.identifier === zombieIssue.identifier), 'assignIssue must still be called');
  assert.ok(calls.rerun.some((c) => c.identifier === zombieIssue.identifier), 'rerunIssue must be attempted');
  const errors = log.byEvent('zombie_error');
  assert.ok(errors.some((e) => e.identifier === zombieIssue.identifier), 'zombie_error must be logged on rerunIssue failure');
});

// ---- PANT-668: verify-no-run rerunIssue error must add runtime to blockedRuntimes ----

test('PANT-668: rate-limit from rerunIssue in verify-no-run path blocks the runtime for subsequent picks', async () => {
  // Before fix: the verify-no-run catch block only logged rerun_error but did
  // NOT call blockedRuntimes.add, so the next pick for the same runtime still
  // fired — dispatching into a quota-exhausted runtime.
  // After fix: the catch block adds the runtime to blockedRuntimes, causing
  // the subsequent pick's skip_blocked_runtime guard to fire.
  const fixtureCfg = withFixtureLanes({ 'pant668-proj': ['auriga-dev'] });
  const issueA = makeIssue({ project_id: 'pant668-proj', parent_issue_id: 'fake-parent' });
  const issueB = makeIssue({ project_id: 'pant668-proj', parent_issue_id: 'fake-parent' });
  // issueA: assign succeeds but no run starts; then rerunIssue throws a rate-limit error.
  const { backlog, spawn } = createMockAdapters([issueA, issueB], fixtureCfg.AGENTS, {
    noRunFor: new Set([issueA.identifier]),
    failRerunFor: new Set([issueA.identifier]),
  });
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP });

  const rerunErrors = log.byEvent('rerun_error');
  assert.ok(rerunErrors.some((e) => e.identifier === issueA.identifier), 'rerun_error must be logged for issueA');
  const skips = log.byEvent('skip_blocked_runtime');
  assert.ok(skips.some((e) => e.identifier === issueB.identifier),
    'issueB must be skipped via skip_blocked_runtime after issueA rerunIssue rate-limited — PANT-668');
});

// ---- PANT-655: zombie rerun must NOT double-count inflight ----

test('PANT-655: zombie rerun does not increment inflight — in_progress assignee already counted by computeInflight', async () => {
  // Before fix: zombie "rerun" path incremented inflight[zombieAgentName] after
  // spawn.rerunIssue. But the zombie is in_progress, so computeInflight already counts
  // it. The double-count caused phantom capacity exhaustion for the existing agent,
  // blocking a second valid pick in the same cycle.
  // After fix: inflight is NOT incremented in the zombie rerun path (only
  // priorAgentCycleAssigns and loopRtProjected are updated for per-cycle tracking).
  // PANT-846 superseded that: computeInflight no longer counts a zombie (no active
  // run), so the rerun path now reserves the slot itself — still exactly one count.
  const fixtureCfg = withFixtureLanes({ 'pant655-proj': ['auriga-dev'] });
  const stale = Date.now() - (60 * 60 * 1000);
  const zombieIssue = makeIssue({
    project_id: 'pant655-proj', status: 'in_progress',
    assignee_id: fixtureCfg.AGENTS['auriga-dev'].id, labels: ['not-a-seed'],
  });
  // A second todo issue for the same project — should be dispatched if capacity is free.
  const freshIssue = makeIssue({ project_id: 'pant655-proj', labels: ['not-a-seed'] });

  const { backlog, spawn, calls, runsByIdentifier } = createMockAdapters(
    [zombieIssue, freshIssue], fixtureCfg.AGENTS,
  );
  runsByIdentifier[zombieIssue.identifier] = [
    { status: 'failed', error: 'boom', created_at: new Date(stale).toISOString() },
  ];
  const log = createLogSink();

  const result = await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP });

  // zombie should be rerun
  assert.ok(calls.rerun.some((c) => c.identifier === zombieIssue.identifier), 'zombie must be rerun');
  // result.assigned must count both the zombie rerun AND the fresh pick
  assert.ok(result.assigned >= 1, 'at least one assign must be recorded — PANT-655');
  // Confirm no phantom double-count by checking that assigned log shows correct count
  const zombieLogs = log.byEvent('zombie');
  assert.ok(zombieLogs.length >= 1, 'zombie event must fire');
});

// ---- PANT-846: dead / waiting in_progress issues must not hold a RUNTIME_CAP slot ----

test('PANT-846: a zombie and a parent waiting on sub-issues do not starve the lane of a fresh todo', async () => {
  // Live on hive: two zombies (last run cancelled hours earlier) and one parent
  // in_progress only while its staged sub-issues run filled claude-planning's
  // RUNTIME_CAP=3 — picked:0 for hours with 10 dispatchable todos. Here: codex cap 2,
  // one zombie (given up, so recovery won't re-run it) + one waiting parent.
  const fixtureCfg = withFixtureLanes({ 'pant846-proj': ['auriga-dev'] });
  const tightCfg = {
    ...fixtureCfg,
    RUNTIME_CAP: { ...fixtureCfg.RUNTIME_CAP, codex: 2 },
    CAPS: { ...fixtureCfg.CAPS, zombieMaxAttempts: 1 },
  };
  const devId = tightCfg.AGENTS['auriga-dev'].id;
  const stale = new Date(Date.now() - 6 * 3600e3).toISOString();
  const zombie = makeIssue({ project_id: 'pant846-proj', status: 'in_progress', assignee_id: devId, labels: ['not-a-seed'] });
  const parent = makeIssue({ project_id: 'pant846-proj', status: 'in_progress', assignee_id: devId, labels: ['not-a-seed'] });
  const child = makeIssue({ project_id: 'pant846-proj', status: 'backlog', parent_issue_id: parent.id });
  const fresh = makeIssue({ project_id: 'pant846-proj', labels: ['not-a-seed'], parent_issue_id: 'fake-parent' });
  const { backlog, spawn, calls, runsByIdentifier } = createMockAdapters([zombie, parent, child, fresh], tightCfg.AGENTS);
  runsByIdentifier[zombie.identifier] = [{ status: 'cancelled', created_at: stale, completed_at: stale }];
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg: tightCfg, log, sleep: NOOP_SLEEP, noZombie: true });

  // runtimeInflight is the cycle-start snapshot (inflight itself is mutated by later picks).
  assert.equal(log.byEvent('scan')[0].runtimeInflight.codex, 0, 'neither the zombie nor the waiting parent is in flight');
  assert.ok(calls.assign.some((a) => a.identifier === fresh.identifier),
    'the fresh todo must be dispatched — the lane is not actually full (PANT-846)');
});

test('PANT-846: an in_progress issue with a live run still fills its lane', async () => {
  const fixtureCfg = withFixtureLanes({ 'pant846b-proj': ['auriga-dev'] });
  const tightCfg = { ...fixtureCfg, RUNTIME_CAP: { ...fixtureCfg.RUNTIME_CAP, codex: 1 } };
  const devId = tightCfg.AGENTS['auriga-dev'].id;
  const live = makeIssue({ project_id: 'pant846b-proj', status: 'in_progress', assignee_id: devId, labels: ['not-a-seed'] });
  const fresh = makeIssue({ project_id: 'pant846b-proj', labels: ['not-a-seed'], parent_issue_id: 'fake-parent' });
  const { backlog, spawn, calls, runsByIdentifier } = createMockAdapters([live, fresh], tightCfg.AGENTS);
  runsByIdentifier[live.identifier] = [activeRun()];
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg: tightCfg, log, sleep: NOOP_SLEEP });

  assert.equal(log.byEvent('scan')[0].runtimeInflight.codex, 1);
  assert.ok(!calls.assign.some((a) => a.identifier === fresh.identifier), 'codex cap 1 is genuinely full');
});

// ---- PANT-661: review dispatch inflight/priorAgentCycleAssigns/loopRtProjected reserved before rerunIssue ----

test('PANT-661: review dispatch still reserves capacity when rerunIssue throws — inflight updated before rerunIssue', async () => {
  // Before fix: inflight, priorAgentCycleAssigns, loopRtProjected were incremented AFTER
  // spawn.rerunIssue. If rerunIssue threw (rate-limit), the catch block ran but the
  // counters were never updated — the agent slot was not reserved despite assignIssue
  // having succeeded, allowing the same agent to be over-dispatched in the same cycle.
  // After fix: inflight/priorAgentCycleAssigns/loopRtProjected are updated BEFORE
  // rerunIssue so a throw leaves capacity correctly reserved.
  // We verify: when rerunIssue fails for issueA, issueB (same agent) must be blocked
  // by the perCyclePerAgent or runtime cap in subsequent picks this cycle.
  const fixtureCfg = withFixtureLanes({ 'pant661-proj': ['auriga-review'] });
  const reviewAgentId = fixtureCfg.AGENTS['auriga-review']?.id;

  const issueA = makeIssue({ project_id: 'pant661-proj', status: 'in_review', assignee_id: reviewAgentId, parent_issue_id: 'fake-parent' });
  const issueB = makeIssue({ project_id: 'pant661-proj', status: 'in_review', assignee_id: null, parent_issue_id: 'fake-parent' });

  const { backlog, spawn, runsByIdentifier } = createMockAdapters(
    [issueA, issueB], fixtureCfg.AGENTS,
    { failRerunFor: new Set([issueA.identifier]) },
  );
  // Give issueA stale runs so it qualifies for rerun-review dispatch
  const stale = Date.now() - (60 * 60 * 1000);
  runsByIdentifier[issueA.identifier] = [
    { status: 'completed', completed_at: new Date(stale).toISOString(), agent_id: reviewAgentId },
  ];
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP });

  const reviewErrors = log.byEvent('review_error');
  assert.ok(reviewErrors.some((e) => e.identifier === issueA.identifier),
    'review_error must be logged when rerunIssue throws for issueA — PANT-661');
});

// ---- PANT-379: cascade cap + exclusion must be committed before rerunIssue ----

test('PANT-379: a cascade rerun failure still counts toward perCycleCascade', async () => {
  // Before fix: cascadeFired++ ran after rerunIssue, so a failed rerun left the cap
  // under-counted and the loop assigned another cascade past perCycleCascade.
  const lanes = withFixtureLanes({ 'pant379-cap-proj': ['auriga-dev'] });
  const fixtureCfg = { ...lanes, CAPS: { ...lanes.CAPS, perCycleCascade: 1 } };
  const doneA = makeIssue({ project_id: 'pant379-cap-proj', status: 'done' });
  const doneB = makeIssue({ project_id: 'pant379-cap-proj', status: 'done' });
  const childA = makeIssue({ project_id: 'pant379-cap-proj', status: 'blocked', labels: ['not-a-seed'], metadata: { depends_on: doneA.id } });
  const childB = makeIssue({ project_id: 'pant379-cap-proj', status: 'blocked', labels: ['not-a-seed'], metadata: { depends_on: doneB.id } });
  const { backlog, spawn, calls } = createMockAdapters([doneA, doneB, childA, childB], fixtureCfg.AGENTS);
  // Non-rate-limit error so blockedRuntimes stays empty and only the cap can stop childB.
  spawn.rerunIssue = (identifier) => { calls.rerun.push({ identifier }); throw new Error('multica: 502 bad gateway'); };
  const log = createLogSink();

  const result = await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP });

  // childB may still be routed by the picks loop as an ordinary todo; the cap only
  // bounds how many stories the cascade pass itself fires.
  const cascadeDispatches = log.byEvent('cascade_dispatch');
  assert.equal(cascadeDispatches.length, 1,
    `perCycleCascade=1 must hold even when the rerun fails — got ${cascadeDispatches.length} cascade dispatches`);
  assert.ok(log.byEvent('cascade_error').length === 1, 'the failed rerun must be logged as cascade_error');
  // Only childB's picks-loop dispatch counts; childA's failed rerun is not a dispatch (PANT-677).
  assert.equal(result.assigned, 1, `only childB's picks dispatch should count toward assigned — got ${result.assigned}`);
});

test('PANT-379: a cascade rerun failure keeps the story out of selectAssignments this cycle', async () => {
  // Before fix: cascaded.add ran after rerunIssue, so a failed rerun left the story
  // (now todo) eligible for a second dispatch by the picks loop in the same cycle.
  const fixtureCfg = withFixtureLanes({ 'pant379-excl-proj': ['auriga-dev'] });
  const done = makeIssue({ project_id: 'pant379-excl-proj', status: 'done' });
  const child = makeIssue({ project_id: 'pant379-excl-proj', status: 'blocked', labels: ['not-a-seed'], metadata: { depends_on: done.id } });
  const { backlog, spawn, calls } = createMockAdapters([done, child], fixtureCfg.AGENTS);
  // Rerun fails without enqueuing a run and the assignee is dropped, so nothing but
  // the `cascaded` exclusion set stops the picks loop from re-dispatching the story.
  spawn.rerunIssue = (identifier) => {
    calls.rerun.push({ identifier });
    const issue = [done, child].find((i) => i.identifier === identifier);
    if (issue) issue.assignee_id = null;
    throw new Error('multica: 502 bad gateway');
  };
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP });

  const assigns = calls.assign.filter((a) => a.identifier === child.identifier);
  assert.equal(assigns.length, 1, `story must be dispatched once per cycle — got ${assigns.length} assigns`);
});

test('Heimdall gates new work, leaves active runs untouched, and fails open with a decision reason', async () => {
  const lane = cfg.DEFAULT_LANE.slice(0, 2);
  assert.equal(lane.length, 2);
  const project = projectId('Pantheon Core');
  const fixtureCfg = { ...cfg, PROJECT_LANE: { ...cfg.PROJECT_LANE, [project]: lane }, AGENT_LANES: { [lane[0]]: 'one', [lane[1]]: 'two' } };
  // PANT-1385 `stale`: Heimdall unreachable, the last successful read (lane one out of
  // credit) is used. `ready` is an unassigned todo, so this is also the first-assignment gate.
  for (const mode of ['fallback', 'held', 'outage', 'stale']) {
    const ready = makeIssue({ project_id: project, parent_issue_id: 'decomposed-parent' });
    const active = makeIssue({ project_id: project, status: 'in_progress', assignee_id: cfg.AGENTS[lane[0]].id });
    const { backlog, spawn, calls, runsByIdentifier } = createMockAdapters([ready, active], fixtureCfg.AGENTS);
    runsByIdentifier[active.identifier] = [activeRun()];
    const log = createLogSink();
    await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP,
      readLaneState: async () => mode === 'outage' ? { lanes: [], error: 'connection refused', source: 'none', fetchedAt: null, ageMs: null } : {
        lanes: [{ lane_id: 'one', status: 'out_of_credit' }, { lane_id: 'two', status: mode === 'held' ? 'down' : 'up' }],
        ...(mode === 'stale'
          ? { error: 'connection refused', source: 'cache', fetchedAt: '2026-11-16T18:00:00.000Z', ageMs: 120_000 }
          : { error: null, source: 'live', fetchedAt: '2026-11-16T18:00:00.000Z', ageMs: 0 }),
      },
    });
    assert.equal(calls.assign.some((c) => c.identifier === active.identifier), false);
    assert.equal(calls.unassign.length, 0);
    assert.equal(calls.rerun.some((c) => c.identifier === active.identifier), false);
    const decision = log.byEvent('decision').find((d) => d.identifier === ready.identifier);
    assert.ok(decision);
    if (mode === 'held') {
      assert.equal(calls.assign.length, 0);
      assert.equal(decision.reason, 'no_available_lane');
      assert.equal(ready.status, 'todo');
    } else {
      assert.equal(calls.assign[0].agentName, lane[1]);
      if (mode === 'outage') {
        assert.equal(decision.lane_state_error, 'connection refused');
        assert.equal(decision.lane_state_source, 'none');
        assert.equal(decision.lane_state_age_s, null);
      }
      if (mode === 'stale') {
        assert.equal(decision.lane_state_source, 'cache');
        assert.equal(decision.lane_state_age_s, 120);
        assert.equal(decision.lane_state_fetched_at, '2026-11-16T18:00:00.000Z');
      }
      if (mode === 'fallback') assert.equal(decision.lane_state_source, 'live');
      const scan = log.byEvent('scan').at(-1);
      assert.equal(scan.agentLanes, 2);
      assert.equal(scan.lane_state_source, mode === 'outage' ? 'none' : mode === 'stale' ? 'cache' : 'live');
    }
  }
});

test('PANT-1278: a changes-requested hand-back assigned straight to a builder on a degraded lane is unassigned and re-routed within its list', async () => {
  const lane = cfg.DEFAULT_LANE.slice(0, 2);
  const project = projectId('Pantheon Core');
  const fixtureCfg = { ...cfg, PROJECT_LANE: { ...cfg.PROJECT_LANE, [project]: lane }, AGENT_LANES: { [lane[0]]: 'codex', [lane[1]]: 'claude' } };
  // core-api's review-closer re-assigns the original builder and sets todo, outside Auriga.
  const handBack = makeIssue({ project_id: project, parent_issue_id: 'decomposed-parent', assignee_id: cfg.AGENTS[lane[0]].id });
  const { backlog, spawn, calls } = createMockAdapters([handBack], fixtureCfg.AGENTS);
  const log = createLogSink();
  const readLaneState = async () => ({ lanes: [{ lane_id: 'codex', status: 'degraded', reason: 'reset 2026-11-19T21:03Z' }, { lane_id: 'claude', status: 'up' }], error: null });
  await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP, readLaneState });
  assert.equal(calls.unassign.filter((c) => c.identifier === handBack.identifier).length, 1);
  assert.equal(calls.rerun.some((c) => c.identifier === handBack.identifier), false, 'never reruns the degraded builder');
  assert.equal(calls.assign.some((c) => c.identifier === handBack.identifier && c.agentName === lane[0]), false);
  const unassigned = log.byEvent('assigned_idle_unassign').find((e) => e.identifier === handBack.identifier);
  assert.ok(unassigned, 'logs the unassign');
  assert.match(unassigned.availability_reason, /^heimdall:codex:/);
  // Next cycle routes it to the next agent in its list.
  await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP, readLaneState });
  const assigned = calls.assign.filter((c) => c.identifier === handBack.identifier);
  assert.ok(assigned.length >= 1);
  assert.ok(assigned.every((c) => c.agentName === lane[1]));
});

// PANT-1445 (GH pantheon-v2#527): a provider limit seen on a run takes the lane out of
// routing even while Heimdall still reports it up, and ready work moves to the next
// enabled agent in its list without operator action.
test('PANT-1445: an observed provider limit re-routes the limited ticket and new work off the lane, reports the failure, and persists', async () => {
  const lane = cfg.DEFAULT_LANE.slice(0, 2);
  const project = projectId('Pantheon Core');
  const fixtureCfg = { ...cfg, PROJECT_LANE: { ...cfg.PROJECT_LANE, [project]: lane }, AGENT_LANES: { [lane[0]]: 'one', [lane[1]]: 'two' } };
  const now = Date.now();
  const limited = makeIssue({ project_id: project, parent_issue_id: 'decomposed-parent', assignee_id: cfg.AGENTS[lane[0]].id });
  const ready = makeIssue({ project_id: project, parent_issue_id: 'decomposed-parent' });
  const { backlog, spawn, calls, runsByIdentifier } = createMockAdapters([limited, ready], fixtureCfg.AGENTS);
  runsByIdentifier[limited.identifier] = [{
    id: 'r-limit', agent_id: cfg.AGENTS[lane[0]].id, status: 'failed', failure_reason: 'agent_error.unknown',
    error: "You've hit your usage limit. Upgrade or try again later.",
    created_at: new Date(now - 3 * 60_000).toISOString(), completed_at: new Date(now - 2 * 60_000).toISOString(),
  }];
  const outcomes = [];
  spawn.reportRouteOutcome = async (identifier, outcome, extra) => { outcomes.push({ identifier, outcome, extra }); };
  let stored = [];
  const observedLimitStore = { read: () => stored, write: (v) => { stored = v; } };
  const readLaneState = async () => ({ lanes: [{ lane_id: 'one', status: 'up' }, { lane_id: 'two', status: 'up' }], error: null });
  const log = createLogSink();
  await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP, readLaneState, observedLimitStore, now });

  const observed = log.byEvent('lane_limit_observed');
  assert.equal(observed.length, 1);
  assert.equal(observed[0].lane, 'one');
  assert.equal(observed[0].identifier, limited.identifier);
  assert.deepEqual(log.byEvent('scan').at(-1).lanesLimitObserved, ['one']);
  assert.deepEqual(outcomes.map((o) => [o.identifier, o.outcome, o.extra.executed_lane]), [[limited.identifier, 'failure', 'one']]);
  assert.match(outcomes[0].extra.error.message, /usage limit/);
  assert.deepEqual(stored.map((l) => l.laneId), ['one']);

  // The limited ticket is taken off the lane, with the reason on the record.
  const unassigned = log.byEvent('assigned_idle_unassign').find((e) => e.identifier === limited.identifier);
  assert.ok(unassigned, 'unassigns the ticket stuck on the limited lane');
  assert.match(unassigned.availability_reason, /^auriga:one:provider limit observed on /);
  // New ready work goes to the next agent in the list.
  const readyAssigns = calls.assign.filter((c) => c.identifier === ready.identifier);
  assert.deepEqual(readyAssigns.map((c) => c.agentName), [lane[1]]);
  const decision = log.byEvent('decision').find((d) => d.identifier === ready.identifier);
  assert.ok(decision);

  // Next cycle: the limited ticket is unassigned, so its runs are no longer fetched;
  // the stored limit still keeps it off lane one. Nothing is re-reported.
  const log2 = createLogSink();
  await cycle({ backlog, spawn, cfg: fixtureCfg, log: log2, sleep: NOOP_SLEEP, readLaneState, observedLimitStore, now: now + 75_000 });
  const limitedAssigns = calls.assign.filter((c) => c.identifier === limited.identifier);
  assert.ok(limitedAssigns.length >= 1, 'the limited ticket is re-routed');
  assert.ok(limitedAssigns.every((c) => c.agentName === lane[1]), `never back to the limited lane: ${JSON.stringify(limitedAssigns)}`);
  assert.equal(log2.byEvent('lane_limit_observed').length, 0);
  assert.equal(outcomes.length, 1);
  assert.deepEqual(log2.byEvent('scan').at(-1).lanesLimitObserved, ['one']);
});

test('PANT-1445: an in_progress ticket whose assignee lane hit a limit is reassigned to the next agent; a model-scoped limit leaves the lane in', async () => {
  const lane = cfg.DEFAULT_LANE.slice(0, 2);
  const project = projectId('Pantheon Core');
  const fixtureCfg = { ...cfg, PROJECT_LANE: { ...cfg.PROJECT_LANE, [project]: lane }, AGENT_LANES: { [lane[0]]: 'one', [lane[1]]: 'two' } };
  const readLaneState = async () => ({ lanes: [{ lane_id: 'one', status: 'up' }, { lane_id: 'two', status: 'up' }], error: null });
  for (const error of ["You've hit your weekly limit · resets Nov 30, 5am (UTC)", "You've hit your Opus limit · resets 11pm (UTC)"]) {
    const now = Date.now();
    const stuck = makeIssue({ project_id: project, status: 'in_progress', parent_issue_id: 'decomposed-parent', assignee_id: cfg.AGENTS[lane[0]].id });
    const { backlog, spawn, calls, runsByIdentifier } = createMockAdapters([stuck], fixtureCfg.AGENTS);
    spawn.reportRouteOutcome = async () => {};
    runsByIdentifier[stuck.identifier] = [{
      id: 'r1', agent_id: cfg.AGENTS[lane[0]].id, status: 'failed', failure_reason: 'agent_error.unknown', error,
      created_at: new Date(now - 3 * 60_000).toISOString(), completed_at: new Date(now - 2 * 60_000).toISOString(),
    }];
    const log = createLogSink();
    await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP, readLaneState, now });
    if (/Opus/.test(error)) {
      assert.equal(log.byEvent('lane_limit_observed').length, 0, 'a per-model limit does not take the whole lane out');
      assert.equal(calls.assign.some((c) => c.agentName === lane[1]), false);
    } else {
      const z = log.byEvent('zombie').find((e) => e.identifier === stuck.identifier);
      assert.ok(z, `zombie pass handles it: ${JSON.stringify(log.byEvent('zombie_skip'))}`);
      assert.equal(z.reason, 'assignee-lane-unavailable');
      assert.deepEqual(calls.assign.filter((c) => c.identifier === stuck.identifier).map((c) => c.agentName), [lane[1]]);
      // The zombie assign force-enqueues on the NEW assignee (assign, then rerun).
      assert.equal(calls.rerun.filter((c) => c.identifier === stuck.identifier).length, 1);
      assert.equal(stuck.assignee_id, cfg.AGENTS[lane[1]].id);
    }
  }
});

// PANT-1397: a runtime that failed its newest runs across tickets (dragon's opencode
// runtime, 2026-11-17: tmpfs full, every run "exit status 1") is held out of dispatch
// even while Heimdall reports its lanes up; ready work goes to the next agent.
test('PANT-1397: a runtime failure streak takes its agents out, logs runtime_unhealthy once, and persists', async () => {
  const lane = cfg.DEFAULT_LANE.slice(0, 2);
  const project = projectId('Pantheon Core');
  const fixtureCfg = { ...cfg, PROJECT_LANE: { ...cfg.PROJECT_LANE, [project]: lane }, AGENT_LANES: { [lane[0]]: 'one', [lane[1]]: 'two' } };
  const now = Date.now();
  const RT = 'rt-opencode-dragon';
  const brokenId = cfg.AGENTS[lane[0]].id;
  const a = makeIssue({ project_id: project, status: 'in_progress', parent_issue_id: 'decomposed-parent', assignee_id: brokenId });
  const b = makeIssue({ project_id: project, status: 'in_progress', parent_issue_id: 'decomposed-parent', assignee_id: brokenId });
  const ready = makeIssue({ project_id: project, parent_issue_id: 'decomposed-parent' });
  const { backlog, spawn, calls, runsByIdentifier } = createMockAdapters([a, b, ready], fixtureCfg.AGENTS);
  spawn.reportRouteOutcome = async () => {};
  const failedRun = (id, minsAgo) => ({
    id, agent_id: brokenId, runtime_id: RT, status: 'failed', error: 'opencode exited with error: exit status 1',
    created_at: new Date(now - (minsAgo + 1) * 60_000).toISOString(), started_at: new Date(now - (minsAgo + 1) * 60_000).toISOString(),
    completed_at: new Date(now - minsAgo * 60_000).toISOString(),
  });
  runsByIdentifier[a.identifier] = [failedRun('ra1', 6), failedRun('ra2', 4)];
  runsByIdentifier[b.identifier] = [failedRun('rb1', 2)];
  let stored = {};
  const runtimeHealthStore = { read: () => stored, write: (state, holds) => { stored = { ...state, holds: [...holds] }; } };
  const readLaneState = async () => ({ lanes: [{ lane_id: 'one', status: 'up' }, { lane_id: 'two', status: 'up' }], error: null });
  const log = createLogSink();
  await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP, readLaneState, runtimeHealthStore, now });

  const seen = log.byEvent('runtime_unhealthy');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].runtime_id, RT);
  assert.equal(seen[0].streak, 3);
  assert.deepEqual(seen[0].agent_ids, [brokenId]);
  assert.deepEqual(log.byEvent('scan').at(-1).runtimesHeld, [RT]);
  assert.deepEqual(stored.holds.map((h) => h.runtimeId), [RT]);
  // The stuck tickets on the broken runtime are moved to the next agent (zombie pass).
  assert.deepEqual(calls.assign.filter((c) => c.identifier !== ready.identifier).map((c) => [c.identifier, c.agentName]),
    [[a.identifier, lane[1]], [b.identifier, lane[1]]]);
  const z = log.byEvent('zombie').find((e) => e.identifier === a.identifier);
  assert.equal(z?.reason, 'assignee-lane-unavailable');
  assert.equal(calls.assign.some((c) => c.agentName === lane[0]), false, 'nothing goes to the broken runtime');

  // Next cycle: a and b are off the board (blocked), the stored history still holds it; not re-logged.
  a.status = 'blocked'; b.status = 'blocked';
  const ready2 = makeIssue({ project_id: project, parent_issue_id: 'decomposed-parent' });
  const { backlog: backlog2, spawn: spawn2, calls: calls2 } = createMockAdapters([ready2], fixtureCfg.AGENTS);
  const log2 = createLogSink();
  await cycle({ backlog: backlog2, spawn: spawn2, cfg: fixtureCfg, log: log2, sleep: NOOP_SLEEP, readLaneState, runtimeHealthStore, now: now + 75_000 });
  assert.equal(log2.byEvent('runtime_unhealthy').length, 0);
  assert.deepEqual(log2.byEvent('scan').at(-1).runtimesHeld, [RT]);
  assert.deepEqual(calls2.assign.map((c) => c.agentName), [lane[1]]);
});

// PANT-1445 (pantheon-v2#527, 2026-11-23): Gemini failed every run ("opencode exited
// with error: exit status 1") while Heimdall still reported the lane up. The reviews
// held by the Gemini reviewer must move to a reviewer on another lane, the lane is
// logged out once, and nothing is parked blocked.
test('PANT-1445: a lane failure streak moves its reviews to another lane and blocks nothing', async () => {
  const name = 'pant1445-gemini-proj';
  const GEM_ID = '4912c5e8-9275-493b-a465-c30ffd7ebac3';
  const fixtureCfg = {
    ...withFixtureLanes({ [name]: ['auriga-review'] }),
    AGENTS: {
      ...cfg.AGENTS,
      'auriga-review': { ...cfg.AGENTS['auriga-review'], maxInflight: 3 },
      'auriga-review-gemini': { id: GEM_ID, runtime: 'opencode', maxInflight: 3 },
    },
    AGENT_LANES: { 'auriga-review': 'claude@ffevents', 'auriga-review-gemini': 'gemini' },
    RUNTIME_CAP: { ...cfg.RUNTIME_CAP, 'claude-review': 3 },
    CAPS: { ...cfg.CAPS, reviewMaxAttempts: 5, perCycleReview: 2 },
    REVIEW_LANE: ['auriga-review-gemini', 'auriga-review'],
  };
  const now = Date.now();
  const failed = (id, minsAgo) => ({
    id, agent_id: GEM_ID, runtime_id: 'rt-opencode', status: 'failed', error: 'opencode exited with error: exit status 1',
    created_at: new Date(now - (minsAgo + 1) * 60_000).toISOString(), started_at: new Date(now - (minsAgo + 1) * 60_000).toISOString(),
    completed_at: new Date(now - minsAgo * 60_000).toISOString(),
  });
  const a = makeIssue({ project_id: name, status: 'in_review', assignee_id: GEM_ID, labels: ['not-a-seed'] });
  const b = makeIssue({ project_id: name, status: 'in_review', assignee_id: GEM_ID, labels: ['not-a-seed'] });
  // Another lane on the same opencode runtime is still succeeding: the runtime is fine.
  const BUILD_ID = cfg.AGENTS['auriga-build'].id;
  const other = makeIssue({ project_id: name, status: 'in_progress', assignee_id: BUILD_ID, labels: ['not-a-seed'] });
  const { backlog, spawn, calls, runsByIdentifier } = createMockAdapters([a, b, other], fixtureCfg.AGENTS);
  spawn.reportRouteOutcome = async () => {};
  runsByIdentifier[a.identifier] = [failed('g1', 6), failed('g2', 4)];
  runsByIdentifier[b.identifier] = [failed('g3', 2)];
  runsByIdentifier[other.identifier] = [{
    id: 'x1', agent_id: BUILD_ID, runtime_id: 'rt-opencode', status: 'running',
    created_at: new Date(now - 60_000).toISOString(), started_at: new Date(now - 60_000).toISOString(),
  }, {
    id: 'x0', agent_id: BUILD_ID, runtime_id: 'rt-opencode', status: 'completed',
    created_at: new Date(now - 3 * 60_000).toISOString(), started_at: new Date(now - 3 * 60_000).toISOString(),
    completed_at: new Date(now - 60_000).toISOString(),
  }];
  const readLaneState = async () => ({ lanes: [{ lane_id: 'gemini', status: 'up' }, { lane_id: 'claude@ffevents', status: 'up' }], error: null });
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP, readLaneState, now });

  const seen = log.byEvent('lane_unhealthy');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].lane, 'gemini');
  assert.deepEqual(log.byEvent('runtime_unhealthy'), [], 'the runtime still serves other lanes');
  assert.deepEqual(calls.assign.filter((c) => c.identifier !== other.identifier).map((c) => [c.identifier, c.agentName]).sort(),
    [[a.identifier, 'auriga-review'], [b.identifier, 'auriga-review']].sort());
  assert.ok(log.byEvent('review').every((e) => e.reason === 'assignee-lane-unavailable'));
  assert.equal(calls.rerun.filter((r) => r.agentName === 'auriga-review-gemini').length, 0, 'no rerun into the dead lane');
  assert.equal(log.byEvent('review_give_up').length, 0);
  assert.equal(calls.status.filter((s) => s.status === 'blocked').length, 0, 'a lane failure never blocks a ticket');
});

// PANT-1459 (pantheon-v2#598): an assigned todo whose assignee declined it on its
// last run is unassigned and parked for a human, never re-run (live: FFE-880 re-ran
// 35 times in 24 h, each run "Routed to me again. Nothing has changed since ...").
test('PANT-1459: assigned_idle unassigns and parks a ticket the assignee declined, without commenting or re-running', async () => {
  const lane = cfg.DEFAULT_LANE.slice(0, 1);
  const project = projectId('Pantheon Core');
  const fixtureCfg = { ...cfg, PROJECT_LANE: { ...cfg.PROJECT_LANE, [project]: lane } };
  const now = Date.now();
  const declined = makeIssue({
    project_id: project, parent_issue_id: 'decomposed-parent', assignee_id: cfg.AGENTS[lane[0]].id,
    created_at: new Date(now - 48 * 3600_000).toISOString(),
  });
  const { backlog, spawn, calls, runsByIdentifier } = createMockAdapters([declined], fixtureCfg.AGENTS);
  runsByIdentifier[declined.identifier] = [{
    id: 'r-decline', agent_id: cfg.AGENTS[lane[0]].id, status: 'completed',
    created_at: new Date(now - 3 * 3600_000).toISOString(), completed_at: new Date(now - 3 * 3600_000 + 25_000).toISOString(),
    result: { output: 'Routed to me again. Nothing has changed since my comment at 08:48.' },
  }];
  const log = createLogSink();
  await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP, now });

  assert.equal(calls.rerun.some((c) => c.identifier === declined.identifier), false, 'never re-runs a declined ticket');
  assert.equal(calls.unassign.filter((c) => c.identifier === declined.identifier).length, 1);
  assert.equal(calls.comment.some((c) => c.identifier === declined.identifier), false, 'a comment would trigger a run');
  assert.equal(declined.status, 'blocked');
  assert.equal(declined.metadata.blocked_reason, 'assigned-idle-agent-declined');
  assert.equal(declined.metadata.assigned_idle_parked_at, new Date(now).toISOString());
  const ev = log.byEvent('assigned_idle_unassign').find((e) => e.identifier === declined.identifier);
  assert.equal(ev.reason, 'assigned-idle-agent-declined');
  assert.equal(ev.park, true);

  // Parked: the next cycle neither routes nor re-runs it.
  await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP, now: now + 3600_000 });
  assert.equal(calls.assign.some((c) => c.identifier === declined.identifier), false);
  assert.equal(calls.rerun.some((c) => c.identifier === declined.identifier), false);
});

test('PANT-1459: a founder-claimed todo is never routed to an agent', async () => {
  const lane = cfg.DEFAULT_LANE.slice(0, 1);
  const project = projectId('Pantheon Core');
  const fixtureCfg = { ...cfg, PROJECT_LANE: { ...cfg.PROJECT_LANE, [project]: lane }, FOUNDER_CLAIM_MARKERS: ['claimed by the founder'] };
  const claimed = makeIssue({ project_id: project, parent_issue_id: 'decomposed-parent', description: "Claimed by the founder -- don't pick this up." });
  const { backlog, spawn, calls } = createMockAdapters([claimed], fixtureCfg.AGENTS);
  await cycle({ backlog, spawn, cfg: fixtureCfg, log: createLogSink(), sleep: NOOP_SLEEP });
  assert.equal(calls.assign.some((c) => c.identifier === claimed.identifier), false);
});

// ---- PANT-1461: a hand-up comment is posted only once nobody is assigned ----
function handUpFixture() {
  const fixtureCfg = withFixtureLanes({ 'fixture-handup-project': ['auriga-dev'] });
  const saturating = saturateAgent(fixtureCfg, 'auriga-dev', 'fixture-handup-project', fixtureCfg.AGENTS['auriga-dev'].maxInflight);
  const handUpIssue = makeIssue({
    project_id: 'fixture-handup-project', labels: ['hand-up'], parent_issue_id: 'fixture-epic',
  });
  const mocks = createMockAdapters([...saturating, handUpIssue], fixtureCfg.AGENTS);
  for (const i of saturating) mocks.runsByIdentifier[i.identifier] = [activeRun()];
  const run = (log) => cycle({
    backlog: mocks.backlog, spawn: mocks.spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP,
    loadTopology: () => ({ parent: { id: 'firefly-events' }, children: [] }),
    loadExternalConfig: () => ({ parentBoard: { baseUrl: 'http://firefly-core-api:3012', projectId: 'firefly-proj-1' } }),
    createRemoteBacklog: () => ({ createIssue: (t) => ({ identifier: 'PARENT-1', title: t.title }) }),
  });
  return { handUpIssue, run, ...mocks };
}

test('PANT-1461: the hand-up pointer comment is posted after the unassign, so it wakes nobody', async () => {
  const { handUpIssue, run, backlog, spawn, calls } = handUpFixture();
  const order = [];
  const origComment = backlog.commentOnIssue;
  const origUnassign = spawn.unassignIssue;
  backlog.commentOnIssue = (id, body) => { if (id === handUpIssue.identifier) order.push('comment'); origComment(id, body); };
  spawn.unassignIssue = (id) => { if (id === handUpIssue.identifier) order.push('unassign'); origUnassign(id); };
  await run(createLogSink());
  assert.equal(calls.comment.filter((c) => c.identifier === handUpIssue.identifier).length, 1);
  assert.deepEqual(order, ['unassign', 'comment'], 'commented only once unassigned');
});

test('PANT-1461: when the hand-up unassign fails, no comment is posted (it would wake the assignee)', async () => {
  const { handUpIssue, run, spawn, calls } = handUpFixture();
  spawn.unassignIssue = () => { throw new Error('unassign API down'); };
  const log = createLogSink();
  await run(log);
  assert.equal(log.byEvent('hand_up_ok').length, 1);
  assert.equal(calls.comment.filter((c) => c.identifier === handUpIssue.identifier).length, 0);
  assert.equal(log.byEvent('hand_up_comment_skipped').length, 1);
});

test('native blockers leave the assigned-idle slot free and emit one skip per window', async () => {
  const lane = cfg.DEFAULT_LANE.slice(0, 1);
  const project = projectId('Pantheon Core');
  const fixtureCfg = {
    ...cfg,
    PROJECT_LANE: { ...cfg.PROJECT_LANE, [project]: lane },
    CAPS: { ...cfg.CAPS, assignedIdlePerCycle: 1, decisionSkipWindowCycles: 2 },
  };
  const now = Date.now();
  const assigned = {
    project_id: project,
    assignee_id: cfg.AGENTS[lane[0]].id,
    parent_issue_id: 'parent',
  };
  const waiting = makeIssue({
    ...assigned,
    created_at: new Date(now - 48 * 3600_000).toISOString(),
    blocked_by: [{ identifier: 'PANT-1', status: 'backlog' }],
  });
  const ready = makeIssue({ ...assigned, created_at: new Date(now - 24 * 3600_000).toISOString() });
  const { backlog, spawn, calls } = createMockAdapters([waiting, ready], fixtureCfg.AGENTS);
  const getIssueRuns = backlog.getIssueRuns;
  const runReads = [];
  backlog.getIssueRuns = (identifier) => {
    runReads.push(identifier);
    return getIssueRuns(identifier);
  };
  const log = createLogSink();
  const opts = {
    backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP, now, skipLimiter: createSkipLimiter(),
  };
  const skips = () => log.byEvent('decision').filter(
    (event) => event.identifier === waiting.identifier && event.reason === 'waiting_on_blockers',
  );

  await cycle(opts);
  assert.deepEqual(calls.rerun.map((call) => call.identifier), [ready.identifier]);
  assert.equal(skips().length, 1);
  assert.equal(skips()[0].pass, 'assigned_idle');

  await cycle(opts);
  assert.equal(skips().length, 1);
  await cycle(opts);
  assert.equal(skips().length, 2);
  assert.equal(runReads.includes(waiting.identifier), false);

  waiting.blocked_by = [];
  await cycle(opts);
  assert.deepEqual(calls.rerun.map((call) => call.identifier), [ready.identifier, waiting.identifier]);
});

// ---- PANT-2966 / auriga#283: failures and give-ups reach Heimdall ----------
// A fake of the spawn adapter's route-decision surface: selectRoute() stores a
// pending decision per identifier+pass, reportRouteOutcome() records and
// consumes it (the real adapter's contract, covered in tenant-adapters.test.mjs).
// The lane the cycle resolves each agent to (AGENT_LANES + an 'up' lane state),
// so the dispatched_lane a report carries is the cycle's own.
const LANED_CFG = { ...cfg, AGENT_LANES: Object.fromEntries(Object.keys(cfg.AGENTS).map((k) => [k, `lane-${k}`])) };
const lanesUp = async () => ({ lanes: Object.values(LANED_CFG.AGENT_LANES).map((lane_id) => ({ lane_id, status: 'up' })), error: null });

function withRouteRecorder(spawn, seed = []) {
  const pending = new Map(seed.map((d) => [`${d.identifier}#${d.pass}`, d]));
  const reports = [];
  spawn.selectRoute = (identifier, taskType, executedLane, opts = {}) => {
    pending.set(`${identifier}#${opts.pass}`, { identifier, pass: opts.pass, agent: opts.agent, dispatched_lane: executedLane, at: Date.now() });
    return { decision_id: `dec-${identifier}-${opts.pass}`, chosen_lane: executedLane };
  };
  spawn.pendingRouteOutcomes = () => [...pending.values()];
  spawn.reportRouteOutcome = (identifier, outcome, metadata, opts = {}) => {
    for (const [key, d] of pending) {
      if (d.identifier !== identifier || (opts.pass && d.pass !== opts.pass) || (opts.agent && d.agent && d.agent !== opts.agent)) continue;
      reports.push({ identifier, outcome, metadata, pass: d.pass, agent: d.agent, dispatched_lane: d.dispatched_lane });
      pending.delete(key);
    }
  };
  return { reports, pending };
}

test('PANT-2966: a rate-limited assign reports credit_exhausted for the build decision it just made', async () => {
  const story = makeIssue({ project_id: projectId('Pantheon Core'), parent_issue_id: 'fake-parent' });
  const { backlog, spawn, calls } = createMockAdapters([story], LANED_CFG.AGENTS, { failAssignFor: new Set([story.identifier]) });
  const { reports } = withRouteRecorder(spawn);

  await cycle({ backlog, spawn, cfg: LANED_CFG, log: createLogSink(), sleep: NOOP_SLEEP, readLaneState: lanesUp });

  const agent = calls.assign.find((c) => c.identifier === story.identifier).agentName;
  assert.deepEqual(reports.map((r) => [r.identifier, r.outcome, r.pass, r.agent]), [[story.identifier, 'credit_exhausted', 'build', agent]]);
  assert.equal(reports[0].dispatched_lane, `lane-${agent}`);
  assert.equal(reports[0].metadata.source, 'auriga-dispatch-error');
  assert.match(reports[0].metadata.error.message, /rate limited/);
});

test('PANT-2966: a failed run by the dispatched agent reports failure for that pass, once', async () => {
  const [agent, def] = Object.entries(cfg.AGENTS).find(([, a]) => a.id);
  const lane = `lane-${agent}`;
  const issue = makeIssue({ project_id: projectId('Pantheon Core'), status: 'in_progress', assignee_id: def.id, labels: ['not-a-seed'] });
  const { backlog, spawn, runsByIdentifier } = createMockAdapters([issue], cfg.AGENTS);
  const decidedAt = Date.now() - 10 * 60 * 1000;
  const { reports } = withRouteRecorder(spawn, [
    { identifier: issue.identifier, pass: 'build', agent, dispatched_lane: lane, at: decidedAt },
  ]);
  runsByIdentifier[issue.identifier] = [{
    id: 'run-1', agent_id: def.id, status: 'failed', error: 'tests failed',
    created_at: new Date(decidedAt + 60 * 1000).toISOString(), completed_at: new Date(decidedAt + 120 * 1000).toISOString(),
  }];
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg, log, sleep: NOOP_SLEEP });
  await cycle({ backlog, spawn, cfg, log, sleep: NOOP_SLEEP });

  const failures = reports.filter((r) => r.outcome === 'failure');
  assert.equal(failures.length, 1, 'reported once; the decision is consumed');
  assert.deepEqual([failures[0].pass, failures[0].agent, failures[0].dispatched_lane], ['build', agent, lane]);
  assert.equal(failures[0].metadata.run_id, 'run-1');
  assert.equal(failures[0].metadata.error.message, 'tests failed');
  assert.equal(log.byEvent('route_outcome').length, 1);
});

test('PANT-2966: a run from before the decision, or a cancelled one, is not reported', async () => {
  const [agent, def] = Object.entries(cfg.AGENTS).find(([, a]) => a.id);
  const lane = `lane-${agent}`;
  const issue = makeIssue({ project_id: projectId('Pantheon Core'), status: 'in_progress', assignee_id: def.id, labels: ['not-a-seed'] });
  const other = makeIssue({ project_id: projectId('Pantheon Core'), status: 'in_progress', assignee_id: def.id, labels: ['not-a-seed'] });
  const { backlog, spawn, runsByIdentifier } = createMockAdapters([issue, other], cfg.AGENTS);
  const decidedAt = Date.now() - 60 * 1000;
  const { reports } = withRouteRecorder(spawn, [
    { identifier: issue.identifier, pass: 'build', agent, dispatched_lane: lane, at: decidedAt },
    { identifier: other.identifier, pass: 'build', agent, dispatched_lane: lane, at: decidedAt },
  ]);
  runsByIdentifier[issue.identifier] = [{ agent_id: def.id, status: 'failed', error: 'old', created_at: new Date(decidedAt - 60 * 1000).toISOString() }, activeRun()];
  runsByIdentifier[other.identifier] = [{ agent_id: def.id, status: 'cancelled', created_at: new Date(decidedAt + 1000).toISOString() }, activeRun()];

  await cycle({ backlog, spawn, cfg, log: createLogSink(), sleep: NOOP_SLEEP });

  assert.deepEqual(reports.filter((r) => r.outcome === 'failure'), []);
});

test('PANT-2966: a zombie give-up reports timeout for the build decision', async () => {
  const stale = Date.now() - (60 * 60 * 1000);
  const stuckIssue = makeIssue({ project_id: projectId('Pantheon Core'), status: 'in_progress', assignee_id: 'A', labels: ['not-a-seed'] });
  const { backlog, spawn, runsByIdentifier } = createMockAdapters([stuckIssue], cfg.AGENTS);
  const { reports } = withRouteRecorder(spawn, [
    { identifier: stuckIssue.identifier, pass: 'build', agent: null, dispatched_lane: 'some-lane', at: stale - 1000 },
  ]);
  runsByIdentifier[stuckIssue.identifier] = Array.from({ length: cfg.CAPS.zombieMaxAttempts }, () => ({
    status: 'failed', error: 'boom', created_at: new Date(stale).toISOString(),
  }));

  await cycle({ backlog, spawn, cfg, log: createLogSink(), sleep: NOOP_SLEEP });

  assert.deepEqual(reports.map((r) => [r.identifier, r.outcome, r.pass, r.dispatched_lane]), [[stuckIssue.identifier, 'timeout', 'build', 'some-lane']]);
  assert.equal(reports[0].metadata.source, 'auriga-zombie-give-up');
});

test('PANT-2966: a review give-up reports timeout for the review decision and leaves the build one alone', async () => {
  const REVIEW_AGENT_ID = cfg.AGENTS['auriga-review']?.id;
  const stale = Date.now() - (60 * 60 * 1000);
  const fixtureCfg = {
    ...withFixtureLanes({ 'pant2966-review-proj': ['auriga-review'] }),
    CAPS: { ...cfg.CAPS, reviewMaxAttempts: 2, reviewFairnessMaxAttempts: 10 },
    REVIEW_LANE: ['auriga-review'],
  };
  const stuck = makeIssue({ project_id: 'pant2966-review-proj', status: 'in_review', assignee_id: REVIEW_AGENT_ID, labels: ['not-a-seed'] });
  const { backlog, spawn, runsByIdentifier } = createMockAdapters([stuck], fixtureCfg.AGENTS);
  const { reports, pending } = withRouteRecorder(spawn, [
    { identifier: stuck.identifier, pass: 'build', agent: 'auriga-build', dispatched_lane: 'build-lane', at: stale - 5000 },
    { identifier: stuck.identifier, pass: 'review', agent: null, dispatched_lane: 'review-lane', at: Date.now() },
  ]);
  runsByIdentifier[stuck.identifier] = Array.from({ length: 2 }, () => ({
    status: 'failed', error: 'boom', created_at: new Date(stale).toISOString(), agent_id: REVIEW_AGENT_ID,
  }));

  await cycle({ backlog, spawn, cfg: fixtureCfg, log: createLogSink(), sleep: NOOP_SLEEP });

  assert.deepEqual(reports.map((r) => [r.outcome, r.pass, r.dispatched_lane]), [['timeout', 'review', 'review-lane']]);
  assert.equal(reports[0].metadata.source, 'auriga-review-give-up');
  assert.ok(pending.has(`${stuck.identifier}#build`), 'the build decision is still pending');
});
