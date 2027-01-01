import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as core from '../lib/core.mjs';
import { assignmentMetadata } from '../lib/fingerprint.mjs';
import * as liveCfg from '../lib/config.mjs';

// Minimal config fixture mirroring lib/config.mjs shape.
const CFG = {
  AGENTS: {
    'consus-dev': { id: 'C', runtime: 'claude', maxInflight: 2 },
    'heimdall-dev': { id: 'H', runtime: 'opencode', maxInflight: 3 },
    'auriga-dev': { id: 'A', runtime: 'codex', maxInflight: 3 },
    'heimdall-dev-codex': { id: 'HC', runtime: 'codex', maxInflight: 3 },
    'auriga-build': { id: 'AB', runtime: 'claude', maxInflight: 2 },
    'mnemosyne-dev': { id: 'MN', runtime: 'claude', maxInflight: 2 },
    'votum-dev': { id: 'VT', runtime: 'claude', maxInflight: 2 },
    // Planning lane fixture mirroring lib/config.mjs's minerva-dev entry:
    // deliberately absent from RUNTIME_CAP below (own uncapped runtime bucket).
    'minerva-dev': { id: 'M', runtime: 'claude-planning', maxInflight: 3 },
    // BACK-HALF review/ship lane fixture (mirrors config.mjs auriga-review):
    // own capacity bucket, maxInflight 1 (one review at a time).
    'auriga-review': { id: 'RV', runtime: 'claude-review', maxInflight: 1 },
  },
  RUNTIME_CAP: { claude: 2, opencode: 3, codex: 4, 'claude-review': 1 },
  REVIEW_LANE: ['auriga-review'],
  PROJECT_LANE: {
    CONSUS: ['consus-dev'],
    HEIMDALL: ['heimdall-dev', 'heimdall-dev-codex'],
    AURIGA: ['auriga-dev'],
    MINERVA: ['auriga-dev'],
    PCORE: ['auriga-build'], // Pantheon Core: decomposed non-seed stories -> claude+hive build lane
  },
  DEFAULT_LANE: ['auriga-dev', 'heimdall-dev-codex'],
  HIVE_LANE: ['auriga-build', 'mnemosyne-dev', 'votum-dev'],
  PROJECT_IDS: ['CONSUS', 'HEIMDALL', 'AURIGA', 'MINERVA', 'JANUS', 'PCORE'],
  PROJECT_NAMES: { CONSUS: 'Consus', HEIMDALL: 'Heimdall', AURIGA: 'Auriga', MINERVA: 'Minerva', JANUS: 'Janus', PCORE: 'Pantheon Core' },
  CAPS: { perCyclePerAgent: 2, perCycleTotal: 5, sweepMs: 1000, zombieStaleMs: 20 * 60 * 1000, zombieMaxAttempts: 3, verifyDelayMs: 10, perCycleReview: 1 },
  HUMAN_NAMES: ['mathew', 'dostal'],
};

const todo = (id, project, num, assignee = null, title = 'work', extra = {}) =>
  ({ id, identifier: id, project_id: project, number: num, status: 'todo', assignee_id: assignee, title, ...extra });

// A description shaped like a real Minerva-planned plugin-hive story.
const HIVE_DESCRIPTION = `id: some-story
methodology: classic
steps:
  - id: research
    agent: researcher
  - id: implement
    agent: developer
`;

// Like todo(), but sets parent_issue_id so the fixture represents a planned
// story under an epic rather than a top-level seed (see isSeed). Used for the
// pre-existing build-lane routing tests, which predate the seed/minerva-dev
// routing split and mean to exercise chooseAgentForProject, not isSeed.
const story = (id, project, num, parentId, assignee = null, title = 'work') =>
  ({ id, identifier: id, project_id: project, number: num, status: 'todo', assignee_id: assignee, title, parent_issue_id: parentId });

test('isSmokeScratch matches smoke/scratch/verification tickets only', () => {
  assert.ok(core.isSmokeScratch('SMOKE: dispatch nurse test'));
  assert.ok(core.isSmokeScratch('[scratch] curl-probe sub-issue'));
  assert.ok(core.isSmokeScratch('  [Smoke] check health'));
  assert.ok(core.isSmokeScratch('verification-swarm sub-issue 2'));
  assert.ok(!core.isSmokeScratch('[P1] Rate-floor filter'));
  assert.ok(!core.isSmokeScratch('Implement smokestack monitor'));
});

test('isSmokeScratch: real stories that merely mention smoke/scratch are NOT dropped — PANT-1008', () => {
  // PANT-995 sat undispatched for an hour on the old \b(smoke|scratch)\b title match.
  assert.ok(!core.isSmokeScratch('[minerva] ABI smoke harness plus docs/abi.md'));
  assert.ok(!core.isSmokeScratch('Add a smoke check to the deploy script'));
  assert.ok(!core.isSmokeScratch('Write results to a scratch file'));
  assert.ok(!core.isSmokeScratch('SCRATCH curl-probe sub-issue')); // no colon/brackets: not a marker
  assert.ok(!core.isSmokeScratch({ title: 'Fix the [smoke] prefix parser' })); // marker must lead the title
});

test('smokeScratchReason: label or title-prefix marker, with the reason — PANT-1008', () => {
  assert.equal(core.smokeScratchReason({ title: 'ABI smoke harness', labels: ['smoke'] }), 'smoke-scratch-label');
  assert.equal(core.smokeScratchReason({ title: 'probe', labels: [{ name: 'Scratch' }] }), 'smoke-scratch-label');
  assert.equal(core.smokeScratchReason({ title: '[smoke] check health', labels: [] }), 'smoke-scratch-title-prefix');
  assert.equal(core.smokeScratchReason('scratch: try a thing'), 'smoke-scratch-title-prefix');
  assert.equal(core.smokeScratchReason({ title: 'verification-swarm sub-issue 2' }), 'verification-swarm');
  assert.equal(core.smokeScratchReason({ title: 'ABI smoke harness', labels: ['build'] }), null);
  assert.equal(core.smokeScratchReason(undefined), null);
  assert.equal(core.smokeScratchReason({}), null);
});

test('selectAssignments: smoke/scratch drops are reported as candidateSkips; a "smoke harness" story dispatches — PANT-1008', () => {
  const issues = [
    story('s1', 'AURIGA', 1, 'EPIC1', null, '[smoke] dispatch probe'),
    { ...story('s2', 'AURIGA', 2, 'EPIC1'), labels: ['scratch'] },
    story('r1', 'AURIGA', 3, 'EPIC1', null, 'ABI smoke harness plus docs'),
    story('x1', 'OTHER-PROJECT', 4, 'EPIC1', null, '[smoke] not ours'),
  ];
  const picks = core.selectAssignments(issues, CFG, {}, {});
  assert.deepEqual(picks.map((p) => p.identifier), ['r1']);
  assert.deepEqual(picks.candidateSkips, [
    { identifier: 's1', issueId: 's1', reason: 'smoke-scratch-title-prefix' },
    { identifier: 's2', issueId: 's2', reason: 'smoke-scratch-label' },
  ], 'only in-scope todos are reported; other projects are not ours to log');
});

test('classifyRun distinguishes active/done/failed', () => {
  const now = Date.now();
  assert.equal(core.classifyRun({ status: 'completed', completed_at: new Date(now).toISOString(), error: null }, now).done, true);
  assert.equal(core.classifyRun({ status: 'running', completed_at: null }, now).active, true);
  assert.equal(core.classifyRun({ status: 'failed', error: 'boom' }, now).failed, true);
  assert.equal(core.classifyRun({ status: 'completed', error: 'boom' }, now).failed, true);
});

test('live config CAPS has required throughput and self-heal fields', () => {
  assert.ok(typeof liveCfg.CAPS.perCycleTotal === 'number', 'perCycleTotal must be set');
  assert.ok(typeof liveCfg.CAPS.perCyclePerAgent === 'number', 'perCyclePerAgent must be set');
  assert.ok(typeof liveCfg.CAPS.assignedIdleStaleMs === 'number', 'assignedIdleStaleMs must be set (PAN-7492)');
  assert.ok(typeof liveCfg.CAPS.redispatchCooldownMs === 'number', 'redispatchCooldownMs must be set (PAN-7771)');
});

test('computeInflight counts ONLY assigned+running (not assigned-todo) — P0 deadlock fix', () => {
  const issues = [
    todo('i1', 'AURIGA', 1, 'A'),                                   // assigned todo -> NOT inflight (queued, not running)
    { id: 'i2', status: 'in_progress', assignee_id: 'A', title: 'x' }, // running -> inflight A
    { id: 'i3', status: 'in_progress', assignee_id: 'H', title: 'x' }, // running -> inflight H
    todo('i4', 'AURIGA', 2, null),                                  // unassigned -> not counted
    { id: 'i5', status: 'done', assignee_id: 'A', title: 'x' },     // done -> not counted
  ];
  const inflight = core.computeInflight(issues, CFG.AGENTS);
  assert.equal(inflight['auriga-dev'], 1);  // only i2 (running); i1 assigned-todo no longer inflates this
  assert.equal(inflight['heimdall-dev'], 1);
  assert.equal(inflight['consus-dev'], 0);
});

test('computeAssignedQueued reports the assigned-todo backlog (observability only)', () => {
  const issues = [
    todo('i1', 'AURIGA', 1, 'A'),                                   // assigned todo -> queued A
    todo('i2', 'AURIGA', 2, 'A'),                                   // assigned todo -> queued A
    { id: 'i3', status: 'in_progress', assignee_id: 'A', title: 'x' }, // running -> NOT queued
    todo('i4', 'AURIGA', 3, null),                                  // unassigned -> not counted
  ];
  const queued = core.computeAssignedQueued(issues, CFG.AGENTS);
  assert.equal(queued['auriga-dev'], 2);
  assert.equal(queued['heimdall-dev'], 0);
});

test('computeRuntimeInflight aggregates the shared codex runtime', () => {
  const inflight = { 'auriga-dev': 2, 'heimdall-dev-codex': 1, 'heimdall-dev': 1, 'consus-dev': 0 };
  const rt = core.computeRuntimeInflight(inflight, CFG.AGENTS);
  assert.equal(rt.codex, 3);   // 2 + 1 across the shared runtime
  assert.equal(rt.opencode, 1);
});

test('agentHasCapacity respects per-agent AND per-runtime caps', () => {
  const empty = { perAgent: {}, perRuntime: {} };
  // codex runtime already at cap 4 -> auriga-dev blocked even though its own count is low
  const inflight = { 'auriga-dev': 2, 'heimdall-dev-codex': 2 };
  const rt = core.computeRuntimeInflight(inflight, CFG.AGENTS);
  assert.equal(core.agentHasCapacity('auriga-dev', CFG.AGENTS, CFG.RUNTIME_CAP, inflight, rt, empty), false);
  // opencode has room
  assert.equal(core.agentHasCapacity('heimdall-dev', CFG.AGENTS, CFG.RUNTIME_CAP, {}, {}, empty), true);
});

test('agentHasCapacity refuses a runtime-unavailable agent', () => {
  const agents = {
    ...CFG.AGENTS,
    'auriga-dev': { ...CFG.AGENTS['auriga-dev'], available: false, runtimeId: 'offline-runtime' },
  };
  assert.equal(core.agentHasCapacity('auriga-dev', agents, CFG.RUNTIME_CAP, {}, {}, { perAgent: {}, perRuntime: {} }), false);
});

test('routing: aligned lanes go to their agent; Consus to claude', () => {
  const issues = [story('c1', 'CONSUS', 1, 'EPIC1'), story('a1', 'AURIGA', 2, 'EPIC1'), story('m1', 'MINERVA', 3, 'EPIC1')];
  const picks = core.selectAssignments(issues, CFG, core.computeInflight(issues, CFG.AGENTS), {});
  const byId = Object.fromEntries(picks.map((p) => [p.identifier, p.agent]));
  assert.equal(byId['c1'], 'consus-dev');
  assert.equal(byId['a1'], 'auriga-dev');
  assert.equal(byId['m1'], 'auriga-dev'); // minerva -> nearest codex lane
});

test('routing: default lane spreads across the two codex agents', () => {
  const issues = [story('j1', 'JANUS', 1, 'EPIC1'), story('j2', 'JANUS', 2, 'EPIC1')];
  const picks = core.selectAssignments(issues, CFG, {}, {});
  const agents = picks.map((p) => p.agent).sort();
  assert.deepEqual(agents, ['auriga-dev', 'heimdall-dev-codex']); // load-balanced
});

test('small-batch: never exceeds per-cycle total or per-agent cap', () => {
  // 10 Auriga todos, only auriga-dev is the lane. perAgent cycle cap = 2.
  const issues = Array.from({ length: 10 }, (_, i) => story('a' + i, 'AURIGA', i, 'EPIC1'));
  const picks = core.selectAssignments(issues, CFG, {}, {});
  assert.ok(picks.length <= CFG.CAPS.perCycleTotal);
  const aurigaCount = picks.filter((p) => p.agent === 'auriga-dev').length;
  assert.ok(aurigaCount <= CFG.CAPS.perCyclePerAgent, `auriga got ${aurigaCount}`);
});

test('selectAssignments: priorAgentCycleAssigns pre-seeds perAgentCycle so cascade/zombie assigns count toward the cap', () => {
  // auriga-dev already received perCyclePerAgent (2) assigns this cycle via cascade.
  // selectAssignments must not emit any additional assigns for it.
  const issues = Array.from({ length: 5 }, (_, i) => story('a' + i, 'AURIGA', i, 'EPIC1'));
  const picks = core.selectAssignments(issues, CFG, {}, {
    priorAgentCycleAssigns: { 'auriga-dev': CFG.CAPS.perCyclePerAgent },
  });
  const aurigaCount = picks.filter((p) => p.agent === 'auriga-dev').length;
  assert.equal(aurigaCount, 0, `auriga-dev already at cap but got ${aurigaCount} more assigns`);
});

test('runtime cap gates the whole codex lane in one cycle', () => {
  // Many default-lane (codex) todos; codex runtime cap 4, both agents empty.
  const issues = Array.from({ length: 10 }, (_, i) => story('j' + i, 'JANUS', i, 'EPIC1'));
  const picks = core.selectAssignments(issues, CFG, {}, { maxTotal: 20, maxPerAgent: 20 });
  // Both codex agents share cap 4 -> at most 4 codex assignments.
  assert.ok(picks.length <= 4, `got ${picks.length}`);
});

test('blockedRuntimes skips a rate-limited lane', () => {
  const issues = [story('a1', 'AURIGA', 1, 'EPIC1')];
  const picks = core.selectAssignments(issues, CFG, {}, { blockedRuntimes: new Set(['codex']) });
  assert.equal(picks.length, 0);
});

test('selection ignores smoke/scratch and assigned/backlog issues', () => {
  const issues = [
    todo('s1', 'AURIGA', 1, null, 'SMOKE: dispatch test'),
    todo('a1', 'AURIGA', 2, 'A'), // already assigned
    { id: 'b1', identifier: 'b1', project_id: 'AURIGA', number: 3, status: 'backlog', assignee_id: null, title: 'work' },
    story('a2', 'AURIGA', 4, 'EPIC1'),
  ];
  const picks = core.selectAssignments(issues, CFG, core.computeInflight(issues, CFG.AGENTS), {});
  assert.deepEqual(picks.map((p) => p.identifier), ['a2']);
});

test('idempotent dispatch preserves manual assignments in the same routing cycle', () => {
  const issues = [
    story('m1', 'JANUS', 1, 'EPIC1', 'HC'), // default lane would prefer auriga-dev first
    story('m2', 'JANUS', 2, 'EPIC1'),
  ];
  const picks = core.selectAssignments(issues, CFG, {}, { now: NOW, windowMs: 60_000 });
  assert.deepEqual(picks.map((p) => p.identifier), ['m2']);
  assert.equal(picks[0].agent, 'auriga-dev');
});

test('idempotent dispatch no-ops unchanged router-managed assignments', () => {
  const base = story('r1', 'JANUS', 1, 'EPIC1', 'HC');
  const tracked = {
    ...base,
    metadata: assignmentMetadata(base, 'heimdall-dev-codex', CFG, { now: NOW, windowMs: 60_000 }),
  };
  const picks = core.selectAssignments([tracked], CFG, {}, { now: NOW + 1_000, windowMs: 60_000 });
  assert.equal(picks.length, 0, 'unchanged router-managed assignment should produce no dispatch');
});

test('idempotent dispatch permits reassignment when router-managed story content changes', () => {
  const base = story('r2', 'JANUS', 1, 'EPIC1', 'HC');
  const tracked = {
    ...base,
    metadata: assignmentMetadata(base, 'heimdall-dev-codex', CFG, { now: NOW, windowMs: 60_000 }),
    description: 'scope changed after the previous dispatch',
  };
  const picks = core.selectAssignments([tracked], CFG, {}, { now: NOW + 1_000, windowMs: 60_000 });
  assert.equal(picks.length, 1);
  assert.equal(picks[0].identifier, 'r2');
  assert.equal(picks[0].agent, 'auriga-dev');
  assert.equal(picks[0].assignmentReason, 'changed-router-assignment');
  assert.match(picks[0].assignmentFingerprint, /^[a-f0-9]{64}$/);
});

// PANT-1456 / FFE-691: stale router_assignment_* metadata must not override a
// reassignment by another actor (it overwrote it and started a second builder).
test('idempotent dispatch preserves a reassignment by another actor despite stale router metadata', () => {
  const base = story('r3', 'JANUS', 1, 'EPIC1', 'HC');
  // Auriga routed r3 to heimdall-dev-codex, then someone reassigned it to consus-dev ('C'),
  // and the content changed (so the fingerprint no longer matches either).
  const reassigned = {
    ...base,
    assignee_id: 'C',
    metadata: assignmentMetadata(base, 'heimdall-dev-codex', CFG, { now: NOW, windowMs: 60_000 }),
    description: 'scope changed after the reassignment',
  };
  const picks = core.selectAssignments([reassigned], CFG, {}, { now: NOW + 1_000, windowMs: 60_000 });
  assert.equal(picks.length, 0, 'reassigned issue must not be re-routed');
  assert.deepEqual(
    core.assignmentDecision(reassigned, 'auriga-dev', CFG, { now: NOW + 1_000, windowMs: 60_000 }),
    { action: 'noop', reason: 'manual-assignment', currentAgent: 'consus-dev' },
  );
  // Reassigned to a human member (assignee id not in AGENTS): also manual.
  const toHuman = { ...reassigned, assignee_id: 'human-member-uuid' };
  assert.equal(core.assignmentDecision(toHuman, 'auriga-dev', CFG, {}).reason, 'manual-assignment');
  assert.equal(core.selectAssignments([toHuman], CFG, {}, {}).length, 0);
});

test('isRouterOwnedAssignment: router metadata owns the issue only while it names the current assignee', () => {
  const meta = { router_assignment_agent: 'heimdall-dev-codex', router_assignment_fingerprint: 'x' };
  assert.equal(core.isRouterOwnedAssignment({ assignee_id: 'HC', metadata: meta }, CFG), true);
  assert.equal(core.isRouterOwnedAssignment({ assignee_id: 'C', metadata: meta }, CFG), false);
  assert.equal(core.isRouterOwnedAssignment({ assignee_id: null, metadata: meta }, CFG), true);
  assert.equal(core.isRouterOwnedAssignment({ assignee_id: 'HC', metadata: {} }, CFG), false);
  // Legacy fingerprint-only metadata (no recorded agent) keeps the old behavior.
  assert.equal(core.isRouterOwnedAssignment({ assignee_id: 'C', metadata: { router_assignment_fingerprint: 'x' } }, CFG), true);
});

test('isHumanTodo: matches the human-todo label regardless of case', () => {
  assert.ok(core.isHumanTodo({ labels: ['human-todo'], metadata: {} }, CFG));
  assert.ok(core.isHumanTodo({ labels: ['Human-Todo'], metadata: {} }, CFG));
  assert.ok(core.isHumanTodo({ labels: [{ name: 'human-todo' }], metadata: {} }, CFG));
  assert.ok(!core.isHumanTodo({ labels: ['bug'], metadata: {} }, CFG));
});

test('isHumanTodo: matches waiting_on a known human name (PAN-6644 case)', () => {
  assert.ok(core.isHumanTodo({ labels: [], metadata: { waiting_on: 'Mathew' } }, CFG));
  assert.ok(core.isHumanTodo({ labels: [], metadata: { waiting_on: 'waiting on Dostal for review' } }, CFG));
  assert.ok(!core.isHumanTodo({ labels: [], metadata: { waiting_on: 'PAN-1234' } }, CFG)); // dependency, not a human
  assert.ok(!core.isHumanTodo({ labels: [], metadata: {} }, CFG));
  assert.ok(!core.isHumanTodo({ labels: [], metadata: { waiting_on: '' } }, CFG));
});

test('humanTodoReason: label wins over waiting_on when both are set', () => {
  assert.equal(core.humanTodoReason({ labels: ['human-todo'], metadata: { waiting_on: 'Mathew' } }), 'label');
  assert.equal(core.humanTodoReason({ labels: [], metadata: { waiting_on: 'Mathew' } }), 'waiting_on');
});

test('selectAssignments: priority-1 rule excludes human-todos from the dispatch candidate pool', () => {
  const issues = [
    { ...todo('h1', 'AURIGA', 1), labels: ['human-todo'] },
    { ...todo('h2', 'AURIGA', 2), metadata: { waiting_on: 'Mathew' } },
    todo('a1', 'AURIGA', 3), // ordinary todo, still dispatched
  ];
  const picks = core.selectAssignments(issues, CFG, core.computeInflight(issues, CFG.AGENTS), {});
  assert.deepEqual(picks.map((p) => p.identifier), ['a1']);
});

test('selectAssignments: excludes agent-parked issues (blocked_reason set) from the dispatch candidate pool', () => {
  const issues = [
    { ...todo('p1', 'AURIGA', 1), metadata: { blocked_reason: 'needs API key from ops' } },
    { ...todo('p2', 'AURIGA', 2), metadata: { blocked_reason: 'waiting for external dep' } },
    todo('a1', 'AURIGA', 3), // ordinary todo, still dispatched
  ];
  const picks = core.selectAssignments(issues, CFG, core.computeInflight(issues, CFG.AGENTS), {});
  assert.deepEqual(picks.map((p) => p.identifier), ['a1']);
});

test('detectZombies: in_progress with no runs -> assign (no assignee) / rerun (assignee)', () => {
  const now = Date.now();
  const inProgress = [
    { id: 'z1', identifier: 'z1', project_id: 'MINERVA', status: 'in_progress', assignee_id: null, title: 'stalled', parent_issue_id: 'parent-x' },
    { id: 'z2', identifier: 'z2', project_id: 'AURIGA', status: 'in_progress', assignee_id: 'A', title: 'stalled', parent_issue_id: 'parent-x' },
    { id: 'z3', identifier: 'z3', project_id: 'AURIGA', status: 'in_progress', assignee_id: 'A', title: 'healthy', parent_issue_id: 'parent-x' },
  ];
  const runs = {
    z1: [],
    z2: [{ status: 'failed', error: 'x', created_at: new Date(now).toISOString() }],
    z3: [{ status: 'running', completed_at: null, created_at: new Date(now).toISOString() }],
  };
  const z = core.detectZombies(inProgress, runs, CFG, now);
  const byId = Object.fromEntries(z.map((a) => [a.identifier, a.action]));
  assert.equal(byId['z1'], 'assign');
  assert.equal(byId['z2'], 'rerun');
  assert.equal(byId['z3'], undefined); // healthy, active run
  assert.equal(z.find((a) => a.identifier === 'z2').assigneeId, 'A');
});

test('detectZombies: in_progress held by a member is never a zombie, even with zero runs (auriga#274)', () => {
  const now = Date.now();
  const inProgress = [
    { id: 'm1', identifier: 'm1', project_id: 'AURIGA', status: 'in_progress', assignee_id: 'human-1', assignee_type: 'member', title: 'human work', parent_issue_id: 'parent-x', metadata: {} },
    { id: 'm2', identifier: 'm2', project_id: 'AURIGA', status: 'in_progress', assignee_id: 'human-1', assignee_type: 'member', title: 'human work, old failed run', parent_issue_id: 'parent-x', metadata: {} },
    { id: 'a1', identifier: 'a1', project_id: 'AURIGA', status: 'in_progress', assignee_id: 'A', assignee_type: 'agent', title: 'stalled agent', parent_issue_id: 'parent-x', metadata: {} },
  ];
  const runs = {
    m1: [],
    m2: [{ status: 'failed', error: 'x', created_at: new Date(now).toISOString() }],
    a1: [],
  };
  const z = core.detectZombies(inProgress, runs, CFG, now);
  assert.deepEqual(z.map((a) => [a.identifier, a.action]), [['a1', 'rerun']]);
});

test('detectRunCompletions: done+non-failed run -> advance-in-review; active/failed/none do not', () => {
  const now = Date.now();
  const inProgress = [
    { id: 'r1', identifier: 'r1', project_id: 'AURIGA', status: 'in_progress', assignee_id: 'A', title: 'done ok', parent_issue_id: 'parent-x', labels: [] },
    { id: 'r2', identifier: 'r2', project_id: 'AURIGA', status: 'in_progress', assignee_id: 'A', title: 'still running', parent_issue_id: 'parent-x', labels: [] },
    { id: 'r3', identifier: 'r3', project_id: 'AURIGA', status: 'in_progress', assignee_id: 'A', title: 'failed run', parent_issue_id: 'parent-x', labels: [] },
    { id: 'r4', identifier: 'r4', project_id: 'AURIGA', status: 'in_progress', assignee_id: 'A', title: 'no runs', parent_issue_id: 'parent-x', labels: [] },
    { id: 'r5', identifier: 'r5', project_id: 'AURIGA', status: 'in_progress', assignee_id: 'A', title: 'SMOKE: ignore me', parent_issue_id: 'parent-x', labels: [] },
  ];
  const runs = {
    r1: [{ status: 'completed', completed_at: new Date(now).toISOString(), error: null }],
    r2: [{ status: 'running', completed_at: null, created_at: new Date(now).toISOString() }],
    r3: [{ status: 'failed', error: 'boom', completed_at: new Date(now).toISOString() }],
    r4: [],
    r5: [{ status: 'completed', completed_at: new Date(now).toISOString(), error: null }],
  };
  const actions = core.detectRunCompletions(inProgress, runs, now);
  assert.deepEqual(actions.map((a) => a.identifier), ['r1']);
  assert.equal(actions[0].action, 'advance-in-review');
});

test('detectRunCompletions: explicitly-labeled seed is NOT advanced; unlabeled top-level issue IS advanced (isSeedByLabel, not heuristic)', () => {
  const now = Date.now();
  const seedWithLabel = {
    id: 'seed1', identifier: 'seed1', project_id: 'AURIGA', status: 'in_progress',
    assignee_id: 'A', title: 'plan something', parent_issue_id: null,
    labels: [{ id: 'l1', name: 'idea', color: '#000' }],
  };
  // top-level + childless but no explicit seed label: NOT filtered by isSeedByLabel
  // (the heuristic is too broad here — a real in_progress story has no children yet)
  const unlabeledTopLevel = {
    id: 'seed2', identifier: 'seed2', project_id: 'AURIGA', status: 'in_progress',
    assignee_id: 'A', title: 'top level childless', parent_issue_id: null, labels: [],
  };
  const notSeed = {
    id: 'impl1', identifier: 'impl1', project_id: 'AURIGA', status: 'in_progress',
    assignee_id: 'A', title: 'implement the thing', parent_issue_id: 'seed1', labels: [],
  };
  const inProgress = [seedWithLabel, unlabeledTopLevel, notSeed];
  const allIssues = [seedWithLabel, unlabeledTopLevel, notSeed];
  const runs = {
    seed1: [{ status: 'completed', completed_at: new Date(now).toISOString(), error: null }],
    seed2: [{ status: 'completed', completed_at: new Date(now).toISOString(), error: null }],
    impl1: [{ status: 'completed', completed_at: new Date(now).toISOString(), error: null }],
  };
  const actions = core.detectRunCompletions(inProgress, runs, now, {}, allIssues);
  assert.deepEqual(actions.map((a) => a.identifier), ['seed2', 'impl1']);
});

test('detectVerifiedDone: only a real merged PR (state or merged_at) advances to done', () => {
  const inReview = [
    { id: 'v1', identifier: 'v1', project_id: 'AURIGA', status: 'in_review', title: 'merged via state', parent_issue_id: 'fake-parent' },
    { id: 'v2', identifier: 'v2', project_id: 'AURIGA', status: 'in_review', title: 'merged via merged_at', parent_issue_id: 'fake-parent' },
    { id: 'v3', identifier: 'v3', project_id: 'AURIGA', status: 'in_review', title: 'still open', parent_issue_id: 'fake-parent' },
    { id: 'v4', identifier: 'v4', project_id: 'AURIGA', status: 'in_review', title: 'no PRs', parent_issue_id: 'fake-parent' },
    { id: 'v5', identifier: 'v5', project_id: 'AURIGA', status: 'in_review', title: 'SMOKE: ignore me', parent_issue_id: 'fake-parent' },
  ];
  const prs = {
    v1: [{ state: 'merged', merged_at: null }],
    v2: [{ state: 'open', merged_at: '2026-07-28T00:00:00Z' }],
    v3: [{ state: 'open', merged_at: null }],
    v4: [],
    v5: [{ state: 'merged', merged_at: '2026-07-28T00:00:00Z' }],
  };
  const actions = core.detectVerifiedDone(inReview, prs);
  assert.deepEqual(actions.map((a) => a.identifier).sort(), ['v1', 'v2']);
  assert.ok(actions.every((a) => a.action === 'advance-done'));
});

// GH #81 regression: real gh-CLI-shaped PR objects use uppercase state
// ("MERGED") and camelCase mergedAt — NOT lowercase 'merged'/snake_case
// merged_at. Before the fix, both fields on this exact shape failed to
// match and detectVerifiedDone never fired. This is the literal PANT-59/
// PANT-93 repro shape from the issue, not a shape that also happens to
// satisfy the old broken check.
test('detectVerifiedDone: fires on a real gh-CLI-shaped PR (uppercase state, camelCase mergedAt) — GH #81', () => {
  const inReview = [
    { id: 'g1', identifier: 'PANT-59', project_id: 'AURIGA', status: 'in_review', title: 'real gh PR shape', parent_issue_id: 'fake-parent' },
  ];
  const prs = {
    'PANT-59': [{ number: 112, state: 'MERGED', mergedAt: '2026-09-01T00:06:57Z' }],
  };
  const actions = core.detectVerifiedDone(inReview, prs);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].identifier, 'PANT-59');
  assert.equal(actions[0].action, 'advance-done');
});

// PANT-578: seed issues must not be advanced to done by detectVerifiedDone
// even when they have a merged planning PR.
test('detectVerifiedDone: seed issue with merged planning PR is not advanced to done', () => {
  const seedIssue = { id: 's1', identifier: 'PANT-100', project_id: 'AURIGA', status: 'in_review', title: 'My seed', parent_issue_id: null, labels: [] };
  const childIssue = { id: 'c1', identifier: 'PANT-101', project_id: 'AURIGA', status: 'todo', title: 'child story', parent_issue_id: 's1', labels: [] };
  const allIssues = [seedIssue, childIssue];
  const prs = { 'PANT-100': [{ state: 'MERGED', mergedAt: '2026-09-01T00:00:00Z' }] };
  // seedIssue has a child so isSeed returns false via the heuristic — use an explicit label to force seed classification
  const labeledSeed = { ...seedIssue, labels: [{ id: 'l1', name: 'idea' }] };
  const actionsLabeled = core.detectVerifiedDone([labeledSeed], prs, {}, allIssues);
  assert.equal(actionsLabeled.length, 0, 'labeled seed with merged PR must not be advanced to done');

  // childless top-level issue also classifies as seed via heuristic
  const heuristicSeed = { id: 'h1', identifier: 'PANT-200', project_id: 'AURIGA', status: 'in_review', title: 'heuristic seed', parent_issue_id: null, labels: [] };
  const prs2 = { 'PANT-200': [{ state: 'MERGED', mergedAt: '2026-09-01T00:00:00Z' }] };
  const actionsHeuristic = core.detectVerifiedDone([heuristicSeed], prs2, {}, [heuristicSeed]);
  assert.equal(actionsHeuristic.length, 0, 'heuristic seed (childless top-level) with merged PR must not be advanced to done');
});

// PANT-373: a stray merged PR that merely matches the story must not advance it
// to done when the story records its OWN (still-open) PR url — detectFalseDone
// trusts ownPrUrl and would demote it straight back, thrashing done<->in_review.
test('detectVerifiedDone: ownPrUrl is authoritative — stray merged PR does not advance (PANT-373)', () => {
  const own = 'https://github.com/mdostal/auriga/pull/20';
  const stray = { url: 'https://github.com/mdostal/auriga/pull/10', state: 'MERGED', mergedAt: '2026-09-01T00:00:00Z', title: 'm-01 unrelated' };
  const ownOpen = { url: own, state: 'OPEN', mergedAt: null };
  const viaMeta = { id: 'o1', identifier: 'PANT-1', project_id: 'AURIGA', status: 'in_review', title: 'own via metadata', parent_issue_id: 'fake-parent', metadata: { pr_url: own } };
  const viaDesc = { id: 'o2', identifier: 'PANT-2', project_id: 'AURIGA', status: 'in_review', title: 'own via description', parent_issue_id: 'fake-parent', description: `blah\npr_url: ${own}\n` };
  const prs = { 'PANT-1': [stray, ownOpen], 'PANT-2': [stray, ownOpen] };
  assert.deepEqual(core.detectVerifiedDone([viaMeta, viaDesc], prs), [], 'stray merged PR must not advance a story whose own PR is still open');

  // The story's own PR merging does advance it (url compared loosely: protocol/trailing slash).
  const ownMerged = { url: 'http://github.com/mdostal/auriga/pull/20/', state: 'MERGED', mergedAt: '2026-09-02T00:00:00Z' };
  const actions = core.detectVerifiedDone([viaMeta], { 'PANT-1': [stray, ownMerged] });
  assert.deepEqual(actions.map((a) => [a.identifier, a.action]), [['PANT-1', 'advance-done']]);

  // html_url-shaped PR objects are honored too.
  const htmlShaped = { html_url: own, state: 'closed', merged_at: '2026-09-02T00:00:00Z' };
  assert.equal(core.detectVerifiedDone([viaMeta], { 'PANT-1': [htmlShaped] }).length, 1);

  // No recorded own PR -> fallback: any matched merged PR still advances (prior behavior).
  const noOwn = { id: 'o3', identifier: 'PANT-3', project_id: 'AURIGA', status: 'in_review', title: 'no own pr', parent_issue_id: 'fake-parent' };
  assert.equal(core.detectVerifiedDone([noOwn], { 'PANT-3': [stray] }).length, 1);
});

// PANT-373 symmetry: with ownPrUrl set and the own PR still open, neither detector
// flips the story — detectVerifiedDone won't advance it, and had it been done,
// detectFalseDone would demote it. No same-cycle done<->in_review oscillation.
test('detectVerifiedDone + detectFalseDone: stray merged PR causes no oscillation (PANT-373)', () => {
  const own = 'https://github.com/mdostal/auriga/pull/20';
  const stray = { url: 'https://github.com/mdostal/auriga/pull/10', state: 'MERGED', mergedAt: '2026-09-01T00:00:00Z' };
  const ownOpen = { url: own, state: 'OPEN' };
  const story = { id: 'y', identifier: 'PANT-9', project_id: 'AURIGA', status: 'in_review', title: 'story y', parent_issue_id: 'fake-parent', metadata: { pr_url: own } };
  assert.equal(core.detectVerifiedDone([story], { 'PANT-9': [stray, ownOpen] }).length, 0);
  const demote = core.detectFalseDone([{ ...story, status: 'done' }], [ownOpen]);
  assert.equal(demote.length, 1, 'sanity: detectFalseDone still demotes a done story whose own PR is open');
});

test('detectZombies: stale-but-old run triggers recovery, fresh done does not', () => {
  const now = Date.now();
  const old = new Date(now - 30 * 60 * 1000).toISOString();
  const inProgress = [
    { id: 'z4', identifier: 'z4', project_id: 'AURIGA', status: 'in_progress', assignee_id: 'A', title: 'stale', parent_issue_id: 'parent-x' },
    { id: 'z5', identifier: 'z5', project_id: 'AURIGA', status: 'in_progress', assignee_id: 'A', title: 'recent', parent_issue_id: 'parent-x' },
  ];
  const runs = {
    z4: [{ status: 'running', completed_at: null, created_at: old, started_at: old }],
    z5: [{ status: 'running', completed_at: null, created_at: new Date(now).toISOString() }],
  };
  const z = core.detectZombies(inProgress, runs, CFG, now);
  const byId = Object.fromEntries(z.map((a) => [a.identifier, a.action]));
  // z4: a "running" run stuck >20min is a silent hang -> recovered via rerun.
  assert.equal(byId['z4'], 'rerun');
  // z5: fresh running run -> healthy, not flagged.
  assert.equal(byId['z5'], undefined);
});

test('detectZombies: run count below zombieMaxAttempts still emits assign/rerun (no regression)', () => {
  const now = Date.now();
  const old = new Date(now - 30 * 60 * 1000).toISOString();
  // CFG.CAPS.zombieMaxAttempts is 3; 2 prior runs is still below the cap.
  const inProgress = [
    { id: 'g1', identifier: 'g1', project_id: 'AURIGA', status: 'in_progress', assignee_id: null, title: 'stalled', parent_issue_id: 'parent-x' },
    { id: 'g2', identifier: 'g2', project_id: 'AURIGA', status: 'in_progress', assignee_id: 'A', title: 'stalled', parent_issue_id: 'parent-x' },
  ];
  const runs = {
    g1: [
      { status: 'failed', error: 'x', created_at: old },
      { status: 'failed', error: 'x', created_at: old },
    ],
    g2: [
      { status: 'running', completed_at: null, created_at: old, started_at: old },
      { status: 'running', completed_at: null, created_at: old, started_at: old },
    ],
  };
  const z = core.detectZombies(inProgress, runs, CFG, now);
  const byId = Object.fromEntries(z.map((a) => [a.identifier, a.action]));
  assert.equal(byId['g1'], 'assign');
  assert.equal(byId['g2'], 'rerun');
});

test('detectZombies: run count at/above zombieMaxAttempts emits give-up instead of assign/rerun', () => {
  const now = Date.now();
  const old = new Date(now - 30 * 60 * 1000).toISOString();
  const makeRuns = (n) => Array.from({ length: n }, () => ({ status: 'failed', error: 'x', created_at: old }));
  const inProgress = [
    { id: 'g3', identifier: 'g3', project_id: 'AURIGA', status: 'in_progress', assignee_id: 'A', title: 'stuck at cap', parent_issue_id: 'parent-x' },
    { id: 'g4', identifier: 'g4', project_id: 'AURIGA', status: 'in_progress', assignee_id: null, title: 'stuck above cap', parent_issue_id: 'parent-x' },
  ];
  const runs = {
    g3: makeRuns(3), // exactly at CFG.CAPS.zombieMaxAttempts (3)
    g4: makeRuns(5), // above the cap
  };
  const z = core.detectZombies(inProgress, runs, CFG, now);
  const byId = Object.fromEntries(z.map((a) => [a.identifier, a]));
  assert.equal(byId['g3'].action, 'give-up');
  assert.equal(byId['g3'].reason, 'max-attempts-exhausted');
  assert.equal(byId['g4'].action, 'give-up');
  assert.equal(byId['g4'].reason, 'max-attempts-exhausted');
});

test('isHiveStory detects Minerva-shaped descriptions (methodology + steps + hive agents)', () => {
  assert.ok(core.isHiveStory({ description: HIVE_DESCRIPTION }));
  assert.ok(!core.isHiveStory({ description: 'Just fix the login bug, no special format here.' }));
  assert.ok(!core.isHiveStory({}));
});

test('isHiveStory detects capability labels (forward-compat, no description needed)', () => {
  assert.ok(core.isHiveStory({ labels: ['build'] }));
  assert.ok(core.isHiveStory({ labels: ['implementation'] }));
  assert.ok(core.isHiveStory({ labels: ['classic-methodology'] }));
  assert.ok(!core.isHiveStory({ labels: ['bug'] }));
});

test('routing: a hive-tagged story in Auriga (PROJECT_LANE -> codex) still lands on HIVE_LANE, never codex', () => {
  const issues = [todo('h1', 'AURIGA', 1, null, 'hive story', { description: HIVE_DESCRIPTION })];
  const picks = core.selectAssignments(issues, CFG, core.computeInflight(issues, CFG.AGENTS), {});
  assert.equal(picks.length, 1);
  assert.ok(CFG.HIVE_LANE.includes(picks[0].agent), `expected a HIVE_LANE agent, got ${picks[0].agent}`);
  assert.ok(!['auriga-dev', 'heimdall-dev-codex', 'heimdall-dev'].includes(picks[0].agent));
});

test('routing: a non-hive story with no PROJECT_LANE entry still falls back to DEFAULT_LANE (regression)', () => {
  // A planned story (has a parent) so it is NOT a seed — the seed/minerva-dev
  // split (PAN-6646) routes unmarked top-level childless todos to the planning
  // lane, so this DEFAULT_LANE fallback regression must use a non-seed story.
  const issues = [story('j1', 'JANUS', 1, 'EPIC1')];
  const picks = core.selectAssignments(issues, CFG, {}, {});
  assert.equal(picks.length, 1);
  assert.ok(CFG.DEFAULT_LANE.includes(picks[0].agent));
});

test('chooseAgentForProject: isHive=true bypasses PROJECT_LANE entirely, even for aligned codex projects', () => {
  const empty = { perAgent: {}, perRuntime: {} };
  const agent = core.chooseAgentForProject('AURIGA', CFG, {}, {}, empty, true);
  assert.ok(CFG.HIVE_LANE.includes(agent));
});

// PANT-585: when the lowest-load agent is on a blocked runtime, chooseAgentForProject
// must skip it and return the next eligible agent rather than returning a blocked one.
test('chooseAgentForProject: skips agents on blockedRuntimes, returns next eligible (PANT-585)', () => {
  const empty = { perAgent: {}, perRuntime: {} };
  // HEIMDALL lane: ['heimdall-dev' (opencode), 'heimdall-dev-codex' (codex)]
  // heimdall-dev has load 0 (lowest), heimdall-dev-codex has load 1.
  // Block the opencode runtime — heimdall-dev must be excluded.
  const blocked = new Set(['opencode']);
  const inflight = { 'heimdall-dev-codex': 1 };
  const agent = core.chooseAgentForProject('HEIMDALL', CFG, inflight, {}, empty, false, blocked);
  assert.equal(agent, 'heimdall-dev-codex', 'must pick the unblocked codex agent, not the lower-load blocked one');
});

// PANT-653: when the best lane agent is at its perCyclePerAgent cap, chooseAgentForProject
// must return the next eligible agent rather than null.
test('chooseAgentForProject: skips per-cycle-capped agent and returns next eligible (PANT-653)', () => {
  // HEIMDALL lane: heimdall-dev (opencode, load 0), heimdall-dev-codex (codex, load 0).
  // heimdall-dev has 0 inflight — normally first pick. But perAgentCycle says it's at cap.
  // chooseAgentForProject must skip heimdall-dev and return heimdall-dev-codex.
  const projected = { perAgent: {}, perRuntime: {}, perAgentCycle: { 'heimdall-dev': 1 } };
  const agent = core.chooseAgentForProject('HEIMDALL', CFG, {}, {}, projected, false, new Set(), 1);
  assert.equal(agent, 'heimdall-dev-codex',
    'must skip heimdall-dev (at perCyclePerAgent cap) and fall back to heimdall-dev-codex — PANT-653');
});

test('chooseAgentForProject: returns null when all lane agents are at perCyclePerAgent cap (PANT-653)', () => {
  const projected = { perAgent: {}, perRuntime: {}, perAgentCycle: { 'heimdall-dev': 1, 'heimdall-dev-codex': 1 } };
  const agent = core.chooseAgentForProject('HEIMDALL', CFG, {}, {}, projected, false, new Set(), 1);
  assert.equal(agent, null, 'must return null when ALL agents are at cap');
});

// PANT-585: selectAssignments must not skip the issue when the lowest-load agent
// is on a blocked runtime — it should fall back to an unblocked agent instead.
test('selectAssignments: issue gets assigned to unblocked agent when lowest-load agent runtime is blocked (PANT-585)', () => {
  // HEIMDALL lane: heimdall-dev (opencode, load 0), heimdall-dev-codex (codex, load 1).
  // Block opencode — heimdall-dev is the preferred pick but must be skipped.
  const issues = [story('b1', 'HEIMDALL', 1, 'EPIC1')];
  const picks = core.selectAssignments(issues, CFG, { 'heimdall-dev-codex': 1 }, { blockedRuntimes: new Set(['opencode']) });
  assert.equal(picks.length, 1, 'issue must be assigned, not dropped');
  assert.equal(picks[0].agent, 'heimdall-dev-codex', 'must fall back to the unblocked codex agent');
});

// PANT-472: chooseAgentForProject must skip agents already at the perAgentCycle cap
// and return the next eligible agent in the lane (Failure Scenario B).
test('chooseAgentForProject: skips agents at perAgentCycle cap, returns next eligible (PANT-472)', () => {
  // HEIMDALL lane: heimdall-dev (lower load), heimdall-dev-codex (higher load).
  // heimdall-dev is at cap=1 — must be skipped; heimdall-dev-codex must be returned.
  const projected = { perAgent: {}, perRuntime: {}, perAgentCycle: { 'heimdall-dev': 1 } };
  const agent = core.chooseAgentForProject('HEIMDALL', CFG, {}, {}, projected, false, new Set(), 1);
  assert.equal(agent, 'heimdall-dev-codex', 'must skip capped agent and return the next eligible one');
});

// PANT-472 Failure Scenario B: when the lowest-load agent is at its perAgentCycle cap,
// selectAssignments must route the issue to the next agent in the lane (not skip it).
test('selectAssignments: routes to second lane agent when first is at perAgentCycle cap (PANT-472)', () => {
  // HEIMDALL lane: heimdall-dev (preferred, cap=2), heimdall-dev-codex (fallback).
  // priorAgentCycleAssigns seeds heimdall-dev at its cap — every issue must go to heimdall-dev-codex.
  const issues = [story('h1', 'HEIMDALL', 1, 'EPIC1'), story('h2', 'HEIMDALL', 2, 'EPIC1')];
  const picks = core.selectAssignments(issues, CFG, {}, {
    priorAgentCycleAssigns: { 'heimdall-dev': CFG.CAPS.perCyclePerAgent },
  });
  assert.ok(picks.length > 0, 'issues must not be silently skipped when first lane agent is at cap');
  assert.ok(picks.every((p) => p.agent === 'heimdall-dev-codex'), `expected heimdall-dev-codex, got ${picks.map((p) => p.agent)}`);
});

test('detectZombies flags isHive on the zombie action so re-routing respects HIVE_LANE', () => {
  const now = Date.now();
  const inProgress = [
    { id: 'z6', identifier: 'z6', project_id: 'AURIGA', status: 'in_progress', assignee_id: null, title: 'stalled hive story', description: HIVE_DESCRIPTION, parent_issue_id: 'parent-x' },
  ];
  const z = core.detectZombies(inProgress, { z6: [] }, CFG, now);
  const byId = Object.fromEntries(z.map((a) => [a.identifier, a]));
  assert.equal(byId['z6'].isHive, true);
});

test('detectZombies skips agent-parked issues (isAgentParked guard)', () => {
  const now = Date.now();
  const inProgress = [
    { id: 'zp1', identifier: 'zp1', project_id: 'AURIGA', status: 'in_progress', assignee_id: 'A', title: 'parked', metadata: { blocked_reason: 'waiting for human approval' }, parent_issue_id: 'parent-x' },
    { id: 'zp2', identifier: 'zp2', project_id: 'AURIGA', status: 'in_progress', assignee_id: 'A', title: 'not parked', metadata: {}, parent_issue_id: 'parent-x' },
  ];
  const z = core.detectZombies(inProgress, { zp1: [], zp2: [] }, CFG, now);
  const ids = z.map((a) => a.identifier);
  assert.ok(!ids.includes('zp1'), 'parked issue must be skipped');
  assert.ok(ids.includes('zp2'), 'non-parked stale issue must be recovered');
});

test('detectZombies skips human-todo in_progress issues regardless of staleness or attempt count', () => {
  const now = Date.now();
  const inProgress = [
    { id: 'ht1', identifier: 'ht1', project_id: 'AURIGA', status: 'in_progress', assignee_id: 'human-uuid', title: 'human work', labels: ['human-todo'], metadata: {} },
    { id: 'ht2', identifier: 'ht2', project_id: 'AURIGA', status: 'in_progress', assignee_id: 'human-uuid', title: 'human work labeled obj', labels: [{ name: 'human-todo' }], metadata: {} },
    { id: 'ht3', identifier: 'ht3', project_id: 'AURIGA', status: 'in_progress', assignee_id: null, title: 'human work no assignee', labels: ['human-todo'], metadata: {} },
    { id: 'ag1', identifier: 'ag1', project_id: 'AURIGA', status: 'in_progress', assignee_id: 'A', title: 'agent work', labels: [], metadata: {}, parent_issue_id: 'parent-x' },
  ];
  // All human-todo issues have no runs (stale), ensuring the guard fires before the staleness check
  const runs = { ht1: [], ht2: [], ht3: [], ag1: [] };
  const z = core.detectZombies(inProgress, runs, CFG, now);
  const ids = z.map((a) => a.identifier);
  assert.ok(!ids.includes('ht1'), 'human-todo (string label) must be skipped');
  assert.ok(!ids.includes('ht2'), 'human-todo (object label) must be skipped');
  assert.ok(!ids.includes('ht3'), 'human-todo with no assignee must be skipped');
  assert.ok(ids.includes('ag1'), 'non-human-todo stale issue must still be recovered');
});

test('detectZombies skips explicitly-labeled seed issues (isSeedByLabel guard) — PANT-519', () => {
  const now = Date.now();
  const inProgress = [
    { id: 'sd1', identifier: 'sd1', project_id: 'AURIGA', status: 'in_progress', assignee_id: 'A', title: 'my idea', labels: ['idea'], metadata: {} },
    { id: 'sd2', identifier: 'sd2', project_id: 'AURIGA', status: 'in_progress', assignee_id: 'A', title: 'needs plan', labels: ['needs-plan'], metadata: {} },
    { id: 'sd3', identifier: 'sd3', project_id: 'AURIGA', status: 'in_progress', assignee_id: 'A', title: 'my idea obj', labels: [{ name: 'idea' }], metadata: {} },
    { id: 'ag1', identifier: 'ag1', project_id: 'AURIGA', status: 'in_progress', assignee_id: 'A', title: 'regular stalled story', labels: [], metadata: {} },
    { id: 'ag2', identifier: 'ag2', project_id: 'AURIGA', status: 'in_progress', assignee_id: 'A', title: 'not-a-seed idea', labels: ['idea', 'not-a-seed'], metadata: {} },
  ];
  const z = core.detectZombies(inProgress, { sd1: [], sd2: [], sd3: [], ag1: [], ag2: [] }, CFG, now);
  const ids = z.map((a) => a.identifier);
  assert.ok(!ids.includes('sd1'), 'idea-labeled (string) seed must be skipped');
  assert.ok(!ids.includes('sd2'), 'needs-plan-labeled seed must be skipped');
  assert.ok(!ids.includes('sd3'), 'idea-labeled (object) seed must be skipped');
  assert.ok(ids.includes('ag1'), 'unlabeled stale story must still be recovered');
  assert.ok(ids.includes('ag2'), 'not-a-seed escape hatch must bypass the seed guard');
});


test('detectZombies skips labeled seed issues — never zombie-dispatch to a build lane', () => {
  const now = Date.now();
  const seedLabeled = {
    id: 'sz1', identifier: 'sz1', project_id: 'AURIGA', status: 'in_progress',
    assignee_id: null, title: 'plan something', parent_issue_id: null,
    labels: [{ id: 'l1', name: 'idea', color: '#000' }], metadata: {},
  };
  const notSeed = {
    id: 'sz3', identifier: 'sz3', project_id: 'AURIGA', status: 'in_progress',
    assignee_id: null, title: 'implement the plan', parent_issue_id: 'sz1',
    labels: [], metadata: {},
  };
  const allIssues = [seedLabeled, notSeed];
  const runs = { sz1: [], sz3: [] };
  const z = core.detectZombies([seedLabeled, notSeed], runs, CFG, now, allIssues);
  const ids = z.map((a) => a.identifier);
  assert.ok(!ids.includes('sz1'), 'seed with idea label must be skipped');
  assert.ok(ids.includes('sz3'), 'non-seed stale issue must still be recovered');
});

// --- isSeed (PAN-6646 planning-lane routing) -------------------------------

test('isSeed: label idea or needs-plan is an explicit seed regardless of parent/children', () => {
  assert.equal(core.isSeed({ id: 'x1', labels: ['idea'], parent_issue_id: 'p1' }, []), true);
  assert.equal(core.isSeed({ id: 'x2', labels: ['needs-plan'] }, []), true);
});

test("isSeed: 'consus-idea' label (Consus ideabox) is an explicit seed even with a parent", () => {
  assert.equal(core.isSeed({ id: 'ci1', labels: ['consus-idea'], parent_issue_id: 'epic1' }, []), true);
  assert.equal(core.isSeed({ id: 'ci2', labels: [{ id: 'l', name: 'consus-idea' }] }, []), true);
});

test('isSeed: real API label shape (array of {name,...} objects, not strings) is still detected', () => {
  // multica issue list/get return labels as objects, e.g.
  // [{ id, name: 'idea', color, ... }] — not ['idea']. A child issue (has a
  // parent) explicitly labeled 'idea' must still be seed-classified: the
  // label leg has to override the parent/children heuristic even against the
  // real object shape, not just the string-array test fixture shape.
  const issue = {
    id: 'x7',
    parent_issue_id: 'epic1',
    labels: [{ id: 'l1', name: 'idea', color: '#22c55e' }],
  };
  assert.equal(core.isSeed(issue, []), true);
});

test('isSeed: unmarked, top-level, and childless is a seed', () => {
  const issue = { id: 'x3' }; // no parent_issue_id, no labels, no children in the empty set
  assert.equal(core.isSeed(issue, []), true);
});

test('isSeed: has a parent_issue_id is not a seed', () => {
  const issue = { id: 'x4', parent_issue_id: 'epic1' };
  assert.equal(core.isSeed(issue, []), false);
});

test('isSeed: top-level but has a child in allIssues is not a seed', () => {
  const issue = { id: 'x5' };
  const allIssues = [{ id: 'x6', parent_issue_id: 'x5' }];
  assert.equal(core.isSeed(issue, allIssues), false);
});

// LOOP FIX (PANT-79, found live 2026-09-01): a standalone, already-scoped
// bug/fix ticket is top-level and childless by construction (it was never
// decomposed from anything and has no sub-issues), which the childless+
// top-level heuristic above misreads as "unmarked seed" -- producing an
// infinite minerva-dev decline/unassign/reassign loop, since re-evaluating
// isSeed() on the same unchanged issue always returns true again. The
// 'not-a-seed' label is Minerva's own durable escape hatch when it declines
// an issue for this reason; it must short-circuit isSeed() to false.
test("isSeed: 'not-a-seed' label overrides the childless+top-level heuristic", () => {
  const issue = { id: 'x8', labels: ['not-a-seed'] }; // no parent, no children -- would be a seed without the label
  assert.equal(core.isSeed(issue, []), false);
});

test("isSeed: 'not-a-seed' label (real API {name,...} object shape) still overrides", () => {
  const issue = { id: 'x9', labels: [{ id: 'l2', name: 'not-a-seed', color: '#b45309' }] };
  assert.equal(core.isSeed(issue, []), false);
});

test("isSeed: 'not-a-seed' wins even if 'idea'/'needs-plan' is also present", () => {
  const issue = { id: 'x10', labels: ['idea', 'not-a-seed'] };
  assert.equal(core.isSeed(issue, []), false);
});

// --- selectAssignments seed routing (PAN-6646) ------------------------------

test('routing: issue labeled idea routes to minerva-dev, never a build agent', () => {
  const issue = { ...todo('seed1', 'AURIGA', 1), labels: ['idea'] };
  const picks = core.selectAssignments([issue], CFG, {}, {});
  assert.equal(picks.length, 1);
  assert.equal(picks[0].agent, 'minerva-dev');
});

test('routing: issue labeled needs-plan routes to minerva-dev', () => {
  const issue = { ...todo('seed2', 'AURIGA', 1), labels: ['needs-plan'] };
  const picks = core.selectAssignments([issue], CFG, {}, {});
  assert.equal(picks.length, 1);
  assert.equal(picks[0].agent, 'minerva-dev');
});

test('routing: unmarked, top-level, childless issue routes to minerva-dev', () => {
  const issue = todo('seed3', 'AURIGA', 1); // no parent_issue_id, no children -> seed
  const picks = core.selectAssignments([issue], CFG, {}, {});
  assert.equal(picks.length, 1);
  assert.equal(picks[0].agent, 'minerva-dev');
});

// LOOP FIX (PANT-79): otherwise-seed-shaped (top-level, childless) issue that
// Minerva has already declined and labeled 'not-a-seed' must route to the
// normal build lane, not loop back to minerva-dev.
test("routing: unmarked, top-level, childless issue labeled 'not-a-seed' routes to the normal build lane, not minerva-dev", () => {
  const issue = { ...todo('seed4', 'AURIGA', 1), labels: ['not-a-seed'] };
  const picks = core.selectAssignments([issue], CFG, {}, {});
  assert.equal(picks.length, 1);
  assert.equal(picks[0].agent, 'auriga-dev');
});

// PANT-772 (GH #226): a tenant whose AGENTS has no planning lane (firefly-events/
// Flayr) must not silently skip every top-level ticket as an unroutable seed.
const { 'minerva-dev': _planning, ...AGENTS_NO_PLANNING } = CFG.AGENTS;
const CFG_NO_PLANNING = { ...CFG, AGENTS: AGENTS_NO_PLANNING };

test('routing: tenant with no planning agent dispatches a top-level unlabeled ticket to its build lane (PANT-772)', () => {
  const issue = todo('ffe6', 'AURIGA', 6); // top-level, childless, unlabeled -> heuristic seed
  const picks = core.selectAssignments([issue], CFG_NO_PLANNING, {}, {});
  assert.equal(picks.length, 1);
  assert.equal(picks[0].agent, 'auriga-dev');
  assert.deepEqual(picks.seedNoPlanning, [{ identifier: 'ffe6', issueId: 'ffe6', fallback: true }]);
});

test('routing: tenant with no planning agent holds (and reports) an explicitly-labeled seed (PANT-772)', () => {
  const issue = { ...todo('ffe7', 'AURIGA', 7), labels: [{ id: 'l', name: 'idea' }] };
  const picks = core.selectAssignments([issue], CFG_NO_PLANNING, {}, {});
  assert.equal(picks.length, 0);
  assert.deepEqual(picks.seedNoPlanning, [{ identifier: 'ffe7', issueId: 'ffe7', fallback: false }]);
});

test('routing: with the planning agent present, seedNoPlanning stays empty (PANT-772)', () => {
  const picks = core.selectAssignments([todo('seed5', 'AURIGA', 1)], CFG, {}, {});
  assert.equal(picks[0].agent, 'minerva-dev');
  assert.deepEqual(picks.seedNoPlanning, []);
});

test('isSeedForTenant: heuristic seed is a build ticket only when the tenant lacks the planning agent (PANT-772)', () => {
  const heuristic = todo('h', 'AURIGA', 1);
  const labeled = { ...todo('l', 'AURIGA', 2), labels: ['needs-plan'] };
  assert.equal(core.isSeedForTenant(heuristic, [], CFG), true);
  assert.equal(core.isSeedForTenant(heuristic, [], CFG_NO_PLANNING), false);
  assert.equal(core.isSeedForTenant(heuristic, [], {}), true); // no AGENTS map -> unknown -> historical behaviour
  assert.equal(core.isSeedForTenant(labeled, [], CFG_NO_PLANNING), true);
});

test('detectVerifiedDone: fallback-built top-level ticket on a no-planning tenant advances on merge (PANT-772)', () => {
  const issue = { id: 'f1', identifier: 'FFE-6', project_id: 'AURIGA', status: 'in_review', title: 'flayr fix', parent_issue_id: null, labels: [] };
  const prs = { 'FFE-6': [{ state: 'MERGED', mergedAt: '2026-09-27T00:00:00Z' }] };
  assert.equal(core.detectVerifiedDone([issue], prs, CFG_NO_PLANNING, [issue]).length, 1);
  assert.equal(core.detectVerifiedDone([issue], prs, CFG, [issue]).length, 0); // unchanged where Minerva exists
});

test('routing: issue with a parent_issue_id is not seed-classified, uses the normal build lane', () => {
  const issue = story('story1', 'AURIGA', 1, 'epic1');
  const picks = core.selectAssignments([issue], CFG, {}, {});
  assert.equal(picks.length, 1);
  assert.equal(picks[0].agent, 'auriga-dev');
});

test('routing: top-level issue with a child in the scanned set is not seed-classified', () => {
  const parent = todo('parent1', 'AURIGA', 1); // no parent_issue_id itself
  const child = story('child1', 'AURIGA', 2, 'parent1');
  const picks = core.selectAssignments([parent, child], CFG, {}, {});
  const byId = Object.fromEntries(picks.map((p) => [p.identifier, p.agent]));
  assert.equal(byId['parent1'], 'auriga-dev'); // has a child -> not a seed -> normal build lane
  assert.equal(byId['child1'], 'auriga-dev');  // has a parent -> not a seed -> normal build lane
});

test('routing: a decomposed non-seed story in Pantheon Core routes to the build lane, not codex', () => {
  // The full-loop close: a seed dropped in Pantheon Core is planned by Minerva, which files the
  // child stories back INTO Pantheon Core. Those non-seed stories must reach auriga-build.
  const epicParent = todo('pc-epic', 'PCORE', 1); // has a child below -> not a seed
  const childStory = story('pc-story', 'PCORE', 2, 'pc-epic'); // non-hive-shaped decomposed story
  const picks = core.selectAssignments([epicParent, childStory], CFG, {}, {});
  const byId = Object.fromEntries(picks.map((p) => [p.identifier, p.agent]));
  assert.equal(byId['pc-story'], 'auriga-build'); // build lane, never DEFAULT_LANE codex
});

// PANT-518: seed + hand-up label — planning lane unavailable must escalate, not silently defer.

test('routing: seed with hand-up label and missing planning agent escalates to handUps (PANT-518)', () => {
  const issue = { ...todo('sh1', 'AURIGA', 1), labels: ['idea', 'hand-up'] };
  const cfgNoPlanner = { ...CFG, AGENTS: { ...CFG.AGENTS } };
  delete cfgNoPlanner.AGENTS['minerva-dev'];
  const picks = core.selectAssignments([issue], cfgNoPlanner, {}, {
    parentBoardConfig: { baseUrl: 'http://core-api:3012', projectId: 'parent-proj' },
  });
  assert.equal(picks.length, 0, 'seed must NOT be dispatched to a build agent');
  assert.deepEqual(picks.handUps, [{ identifier: 'sh1', issueId: 'sh1', reason: 'no-local-route' }]);
});

test('routing: seed with hand-up label and planning agent at maxInflight cap escalates to handUps (PANT-518)', () => {
  const issue = { ...todo('sh2', 'AURIGA', 1), labels: ['idea', 'hand-up'] };
  // Saturate minerva-dev's maxInflight (3) so agentHasCapacity returns false.
  const inflight = { 'minerva-dev': 3 };
  const picks = core.selectAssignments([issue], CFG, inflight, {
    parentBoardConfig: { baseUrl: 'http://core-api:3012', projectId: 'parent-proj' },
  });
  assert.equal(picks.length, 0, 'seed must NOT be dispatched to a build agent');
  assert.deepEqual(picks.handUps, [{ identifier: 'sh2', issueId: 'sh2', reason: 'no-local-route' }]);
});

test('routing: seed with hand-up label and blocked planning runtime escalates to handUps (PANT-518)', () => {
  const issue = { ...todo('sh3', 'AURIGA', 1), labels: ['idea', 'hand-up'] };
  const picks = core.selectAssignments([issue], CFG, {}, {
    blockedRuntimes: new Set(['claude-planning']),
    parentBoardConfig: { baseUrl: 'http://core-api:3012', projectId: 'parent-proj' },
  });
  assert.equal(picks.length, 0, 'seed must NOT be dispatched to a build agent');
  assert.deepEqual(picks.handUps, [{ identifier: 'sh3', issueId: 'sh3', reason: 'no-local-route' }]);
});

test('routing: seed with hand-up label and working planning route dispatches to minerva-dev, not handUps (PANT-518)', () => {
  const issue = { ...todo('sh4', 'AURIGA', 1), labels: ['idea', 'hand-up'] };
  const picks = core.selectAssignments([issue], CFG, {}, {
    parentBoardConfig: { baseUrl: 'http://core-api:3012', projectId: 'parent-proj' },
  });
  assert.equal(picks.length, 1);
  assert.equal(picks[0].agent, 'minerva-dev');
  assert.deepEqual(picks.handUps, [], 'hand-up must not fire when planning route is available');
});

test('routing: seed with hand-up label and no planning route but no parentBoardConfig produces no handUps (PANT-518)', () => {
  const issue = { ...todo('sh5', 'AURIGA', 1), labels: ['idea', 'hand-up'] };
  const cfgNoPlanner = { ...CFG, AGENTS: { ...CFG.AGENTS } };
  delete cfgNoPlanner.AGENTS['minerva-dev'];
  const picks = core.selectAssignments([issue], cfgNoPlanner, {}, {});
  assert.equal(picks.length, 0);
  assert.deepEqual(picks.handUps, []);
});

test('depsSatisfied: gates a story on its depends_on metadata (only done/cancelled unblock)', () => {
  const statusById = new Map([['dep-done', 'done'], ['dep-open', 'in_progress'], ['dep-cxl', 'cancelled']]);
  assert.equal(core.depsSatisfied({ metadata: {} }, statusById), true); // no deps
  assert.equal(core.depsSatisfied({ metadata: { depends_on: '' } }, statusById), true);
  assert.equal(core.depsSatisfied({ metadata: { depends_on: 'dep-done' } }, statusById), true);
  assert.equal(core.depsSatisfied({ metadata: { depends_on: 'dep-cxl' } }, statusById), true);
  assert.equal(core.depsSatisfied({ metadata: { depends_on: 'dep-open' } }, statusById), false);
  assert.equal(core.depsSatisfied({ metadata: { depends_on: 'dep-done,dep-open' } }, statusById), false);
  // A dependency we can't see (not in the scanned set) must NOT block (no deadlock).
  assert.equal(core.depsSatisfied({ metadata: { depends_on: 'ghost' } }, statusById), true);
});

test('routing: selectAssignments withholds a story whose dep isn\'t done, dispatches once it is', () => {
  // s2 depends_on s1 (carried as the resolved issue id in metadata). While s1 is todo, only s1
  // dispatches; when s1 is done, s2 becomes eligible.
  const s1 = story('s1id', 'AURIGA', 1, 'epicX');
  const s2 = { ...story('s2id', 'AURIGA', 2, 'epicX'), metadata: { depends_on: 's1id' } };
  let picks = core.selectAssignments([s1, s2], CFG, {}, {});
  assert.deepEqual(picks.map((p) => p.identifier), ['s1id']); // s2 blocked by unfinished s1

  const s1done = { ...s1, status: 'done' };
  picks = core.selectAssignments([s1done, s2], CFG, {}, {});
  assert.deepEqual(picks.map((p) => p.identifier), ['s2id']); // s1 done -> s2 unblocked
});

test('routing: selectAssignments withholds story with ONLY description-slug deps when dep is not done', () => {
  // Older stories carry deps ONLY in the description (no metadata.depends_on).
  // depsSatisfied alone returns true for these (it reads only metadata), so the
  // pre-fix code incorrectly admitted them into the dispatch pool. allDepsSatisfied
  // must now gate them. (PANT-412)
  const parent = 'epicX';
  const m01 = { ...story('m01id', 'AURIGA', 1, parent, null, '[m-01-setup] setup'), status: 'in_progress' };
  const s2 = { ...story('s2id', 'AURIGA', 2, parent), description: 'depends_on: [m-01-setup]\n', metadata: {} };

  let picks = core.selectAssignments([m01, s2], CFG, {}, {});
  assert.deepEqual(picks.map((p) => p.identifier), [], 's2 must not dispatch while m01 is in_progress');

  const m01done = { ...m01, status: 'done' };
  picks = core.selectAssignments([m01done, s2], CFG, {}, {});
  assert.ok(picks.some((p) => p.identifier === 's2id'), 's2 should dispatch once m01 is done');
});

test('routing: selectAssignments still dispatches story when description dep resolves as done', () => {
  // Confirm the positive: no regression where a satisfied description dep blocks dispatch.
  const parent = 'epicY';
  const m01done = { ...story('m01y', 'AURIGA', 1, parent, null, '[m-01-init] init'), status: 'done' };
  const s2 = { ...story('s2y', 'AURIGA', 2, parent), description: 'depends_on: [m-01-init]\n', metadata: {} };

  const picks = core.selectAssignments([m01done, s2], CFG, {}, {});
  assert.ok(picks.some((p) => p.identifier === 's2y'), 's2y should dispatch when its description dep is done');
});

test('routing: seed skipped when minerva-dev has no capacity, never falls back to a build agent', () => {
  const issue = { ...todo('seed4', 'AURIGA', 1), labels: ['idea'] };
  // minerva-dev's maxInflight is 3 in the CFG fixture; exhaust it directly via inflight.
  const inflight = { 'minerva-dev': 3 };
  const picks = core.selectAssignments([issue], CFG, inflight, {});
  assert.equal(picks.length, 0); // skipped this cycle, not routed anywhere
  assert.ok(!picks.some((p) => p.agent !== 'minerva-dev')); // never falls back to a build agent
});

// PANT-427: seed path was missing the assignmentDecision noop check the non-seed path has.
// A seed already correctly assigned to minerva-dev must not produce a redundant dispatch.
test('routing: seed already assigned to minerva-dev (router-managed) produces no dispatch — already-assigned-target noop', () => {
  // assignee_id 'M' resolves to minerva-dev in CFG; router_assignment_agent makes it router-managed.
  const issue = {
    ...todo('seed-rma', 'AURIGA', 1, 'M'),
    labels: ['idea'],
    metadata: { router_assignment_agent: 'minerva-dev' },
  };
  const picks = core.selectAssignments([issue], CFG, {}, {});
  assert.equal(picks.length, 0, 'already-assigned-target seed must not re-dispatch');
});

test('routing: seed with unchanged router-managed fingerprint for minerva-dev produces no dispatch', () => {
  const base = { ...todo('seed-rfp', 'AURIGA', 1), labels: ['idea'] };
  const tracked = {
    ...base,
    assignee_id: 'M', // minerva-dev
    metadata: assignmentMetadata(base, 'minerva-dev', CFG, { now: 0 }),
  };
  const picks = core.selectAssignments([tracked], CFG, {}, { now: 500 });
  assert.equal(picks.length, 0, 'unchanged fingerprint seed must not re-dispatch');
});

// PANT-465: seed path was missing assignmentFingerprint and assignmentReason.
// Without the fingerprint, assignmentFingerprintMatches always returns false for seeds,
// defeating noop detection and causing re-dispatch on every cycle.
test('routing: seed pick includes assignmentFingerprint and assignmentReason', () => {
  const issue = { ...todo('seed-fp', 'AURIGA', 1), labels: ['idea'] };
  const picks = core.selectAssignments([issue], CFG, {}, {});
  assert.equal(picks.length, 1);
  assert.match(picks[0].assignmentFingerprint, /^[a-f0-9]{64}$/, 'seed pick must carry a fingerprint');
  assert.ok(typeof picks[0].assignmentReason === 'string' && picks[0].assignmentReason.length > 0, 'seed pick must carry a reason');
});

// ---- BACK-HALF: review / ship dispatch ----------------------------------

const NOW = 1_700_000_000_000;
// An in_review issue with a target_repo line (build-lane output shape).
const inReview = (id, num, assignee = null, extra = {}) => ({
  id, identifier: id, project_id: 'PCORE', number: num, status: 'in_review',
  assignee_id: assignee, title: 'work', description: 'target_repo: mdostal/cron-maker\n',
  parent_issue_id: 'fake-parent', // not-a-seed — real in_review stories are built, not planning seeds
  ...extra,
});
// PANT-531: run fixtures include agent_id so the review-phase filter works correctly.
const freshRun = { status: 'running', started_at: new Date(NOW - 1000).toISOString(), agent_id: 'RV' };
const doneFresh = { status: 'completed', completed_at: new Date(NOW - 1000).toISOString(), agent_id: 'RV' };
const doneStale = { status: 'completed', completed_at: new Date(NOW - 30 * 60 * 1000).toISOString(), agent_id: 'RV' };

test('reviewEligible: status-only, unconditionally true — Auriga never checks GitHub to gate review dispatch', () => {
  assert.ok(core.hasTargetRepo({ description: 'foo\ntarget_repo: mdostal/cron-maker\nbar' }));
  assert.ok(!core.hasTargetRepo({ description: 'just a design note' }));
  // reviewEligible no longer takes or requires a PR signal (operator correction,
  // repeated 2026-08 through 2026-09-13: Auriga orchestrates, it does not talk to
  // GitHub). Any issue the caller has already filtered to in_review is eligible —
  // the caller (selectReviewDispatch) is only ever given in_review issues, which
  // only ever get there via detectRunCompletions (a real build run finishing), so
  // there is no separate "no build signal" case left to gate on here.
  assert.ok(core.reviewEligible({ description: 'target_repo: mdostal/x' }));
  assert.ok(core.reviewEligible({ description: HIVE_DESCRIPTION }));
  assert.ok(core.reviewEligible({ description: 'a Consus decision doc' }));
  assert.ok(core.reviewEligible());
});

test('selectReviewDispatch: any unassigned in_review story dispatches to the review lane — no PR check', () => {
  const i = inReview('PAN-1', 1); // unassigned, in_review
  const picks = core.selectReviewDispatch([i], { 'PAN-1': [] }, CFG, {}, { now: NOW });
  assert.equal(picks.length, 1);
  assert.equal(picks[0].agent, 'auriga-review');
  assert.equal(picks[0].action, 'dispatch-review');
});

test('selectReviewDispatch: even a plain/undecorated in_review story dispatches — Auriga hands off, the review squad decides', () => {
  const doc = { id: 'D1', identifier: 'D1', project_id: 'PCORE', number: 1, status: 'in_review', assignee_id: null, title: 'decision', description: 'a plain doc', parent_issue_id: 'fake-parent' };
  const picks = core.selectReviewDispatch([doc], { D1: [] }, CFG, {}, { now: NOW });
  assert.equal(picks.length, 1);
  assert.equal(picks[0].action, 'dispatch-review');
});

test('selectReviewDispatch: a story already under active review is NOT re-dispatched (idempotent)', () => {
  const i = inReview('PAN-2', 2, 'RV'); // assigned to review agent
  const picks = core.selectReviewDispatch([i], { 'PAN-2': [freshRun] }, CFG, { 'auriga-review': 1 }, { now: NOW });
  assert.equal(picks.length, 0);
});

test('selectReviewDispatch: reviewer finished recently but story still in_review -> give it time, no re-fire', () => {
  const i = inReview('PAN-3', 3, 'RV');
  const picks = core.selectReviewDispatch([i], { 'PAN-3': [doneFresh] }, CFG, { 'auriga-review': 1 }, { now: NOW });
  assert.equal(picks.length, 0);
});

test('selectReviewDispatch: a wedged review (assigned, run stale) self-heals via rerun-review', () => {
  const i = inReview('PAN-4', 4, 'RV');
  const picks = core.selectReviewDispatch([i], { 'PAN-4': [doneStale] }, CFG, { 'auriga-review': 1 }, { now: NOW });
  assert.equal(picks.length, 1);
  assert.equal(picks[0].action, 'rerun-review');
  assert.equal(picks[0].agent, 'auriga-review');
});

test('selectReviewDispatch: rerun-review is skipped when the assigned agent\'s runtime is in blockedRuntimes — PANT-666', () => {
  // auriga-review uses runtime 'claude-review'; if that runtime is rate-limited the
  // rerun-review path must not fire, mirroring the dispatch-review path's own guard.
  const i = inReview('PANT-666A', 666, 'RV');
  const blocked = new Set(['claude-review']);
  const picks = core.selectReviewDispatch([i], { 'PANT-666A': [doneStale] }, CFG, { 'auriga-review': 1 }, { now: NOW, blockedRuntimes: blocked });
  assert.deepEqual(picks, []);
  // When the runtime is NOT blocked, rerun-review fires as normal.
  const picks2 = core.selectReviewDispatch([i], { 'PANT-666A': [doneStale] }, CFG, { 'auriga-review': 1 }, { now: NOW, blockedRuntimes: new Set() });
  assert.equal(picks2.length, 1);
  assert.equal(picks2[0].action, 'rerun-review');
});

test('selectReviewDispatch: respects perCycleReview cap and lane maxInflight', () => {
  const a = inReview('PAN-5', 5); const b = inReview('PAN-6', 6);
  // Two unassigned in_review stories, perCycleReview=1 -> only one dispatched this cycle.
  const picks = core.selectReviewDispatch([a, b], { 'PAN-5': [], 'PAN-6': [] }, CFG, {}, { now: NOW });
  assert.equal(picks.length, 1);
  // Lane already full (one review in flight) -> nothing new dispatched.
  const full = core.selectReviewDispatch([a], { 'PAN-5': [] }, CFG, { 'auriga-review': 1 }, { now: NOW });
  assert.equal(full.length, 0);
});

test('selectReviewDispatch: does not dispatch to an offline review runtime', () => {
  const cfg = {
    ...CFG,
    AGENTS: {
      ...CFG.AGENTS,
      'auriga-review': { ...CFG.AGENTS['auriga-review'], available: false, runtimeId: 'offline-review-runtime' },
    },
  };
  const i = inReview('PAN-RV-OFF', 9);
  const picks = core.selectReviewDispatch([i], { 'PAN-RV-OFF': [] }, cfg, {}, { now: NOW, openPrIds: new Set(['PAN-RV-OFF']) });
  assert.deepEqual(picks, []);
});

// ---- PANT-391: isHumanTodo guard in selectReviewDispatch ------------------

test('selectReviewDispatch: human-todo label suppresses dispatch-review — PANT-391', () => {
  // An unassigned in_review ticket with human-todo label must not be dispatched to a review agent.
  const i = inReview('PANT-391A', 391, null, { labels: ['human-todo'], metadata: {} });
  const picks = core.selectReviewDispatch([i], { 'PANT-391A': [] }, CFG, {}, { now: NOW });
  assert.deepEqual(picks, []);
});

test('selectReviewDispatch: human-todo label suppresses rerun-review on stale review assignment — PANT-391', () => {
  // An in_review ticket already assigned to the review agent, whose run went stale,
  // must not be re-fired when it carries a human-todo label.
  const i = inReview('PANT-391B', 392, 'RV', { labels: ['human-todo'], metadata: {} });
  const picks = core.selectReviewDispatch([i], { 'PANT-391B': [doneStale] }, CFG, { 'auriga-review': 1 }, { now: NOW });
  assert.deepEqual(picks, []);
});

// ---- PANT-737: seed-labeled tickets must not dispatch or hold inflight -----

test('selectReviewDispatch: idea-labeled seed in in_review is skipped — no dispatch — PANT-737', () => {
  // A seed (label 'idea') accidentally landing in in_review must never receive a review dispatch.
  const seed = inReview('PANT-179', 179, null, { labels: [{ name: 'idea' }] });
  const picks = core.selectReviewDispatch([seed], { 'PANT-179': [] }, CFG, {}, { now: NOW });
  assert.deepEqual(picks, []);
});

test('selectReviewDispatch: idea seed already assigned to review agent is skipped — no rerun — PANT-737', () => {
  const seed = inReview('PANT-179B', 180, 'RV', { labels: [{ name: 'idea' }] });
  const picks = core.selectReviewDispatch([seed], { 'PANT-179B': [doneStale] }, CFG, { 'auriga-review': 1 }, { now: NOW });
  assert.deepEqual(picks, []);
});

test('selectReviewDispatch: seed assigned to review agent (maxInflight=1) does not block other reviews — PANT-737 regression', () => {
  // Live scenario: PANT-179 (idea label) assigned to auriga-review, in_review.
  // computeReviewInflight used to count it -> reviewInflight['auriga-review'] = 1 ->
  // chooseReviewAgent returned null -> 26 other tickets blocked for over an hour.
  // With the fix: the seed is excluded from inflight, so the normal ticket gets dispatched.
  const seed = inReview('PANT-179', 179, 'RV', { labels: [{ name: 'idea' }] });
  const normal = inReview('PANT-255', 255);
  const reviewInflight = core.computeReviewInflight([seed, normal], CFG);
  assert.equal(reviewInflight['auriga-review'], 0, 'seed must not hold the inflight slot');
  const picks = core.selectReviewDispatch([seed, normal], { 'PANT-179': [], 'PANT-255': [] }, CFG, reviewInflight, { now: NOW });
  assert.equal(picks.length, 1);
  assert.equal(picks[0].identifier, 'PANT-255', 'normal ticket gets the review slot');
});

// ---- PANT-843 / GH #236: every skipped ticket must not hold inflight ------

test('selectReviewDispatch: parked (review-give-up) ticket assigned to reviewer does not block other reviews at RUNTIME_CAP 1 — PANT-843 regression', () => {
  // Live scenario (firefly-events, FFE-38): a review-give-up ticket stays in_review,
  // assigned to the reviewer, with metadata.blocked_reason set. selectReviewDispatch
  // skips it (isAgentParked) but computeReviewInflight counted it -> claude-review
  // RUNTIME_CAP=1 full -> 0 review dispatches across 18 in_review tickets.
  assert.equal(CFG.RUNTIME_CAP['claude-review'], 1);
  // PANT-930/PANT-1172: no blocked_reason parks an in_review ticket any more (it is
  // stale once the ticket left `blocked`), so model the skipped ticket as human-held.
  const parked = inReview('FFE-38', 38, 'RV', { metadata: { waiting_on: 'Mathew' } });
  const eligible = [inReview('FFE-46', 46), inReview('FFE-47', 47), inReview('FFE-48', 48)];
  const issues = [parked, ...eligible];
  const runs = { 'FFE-38': [doneStale], 'FFE-46': [], 'FFE-47': [], 'FFE-48': [] };
  const reviewInflight = core.computeReviewInflight(issues, CFG);
  assert.equal(reviewInflight['auriga-review'], 0, 'parked ticket must not hold the review slot');
  const picks = core.selectReviewDispatch(issues, runs, CFG, reviewInflight, { now: NOW });
  assert.equal(picks.length, 1);
  assert.equal(picks[0].identifier, 'FFE-46');
  assert.equal(picks[0].action, 'dispatch-review');
});

test('computeReviewInflight: counts exactly the reviewer-assigned tickets selectReviewDispatch processes — PANT-843', () => {
  // Every skip reason in selectReviewDispatch (smoke, human-todo label, waiting_on
  // a human, seed) must also be excluded from inflight. A blocked_reason no longer
  // skips an in_review ticket (PANT-1172), so it is not in this set.
  const skipped = [
    inReview('SK-1', 1, 'RV', { title: '[smoke] test ticket' }),
    inReview('SK-2', 2, 'RV', { labels: ['human-todo'] }),
    inReview('SK-3', 3, 'RV', { labels: [{ name: 'human-todo' }] }),
    inReview('SK-4', 4, 'RV', { metadata: { waiting_on: 'Mathew' } }),
    inReview('SK-5', 5, 'RV', { labels: [{ name: 'needs-plan' }] }),
  ];
  for (const i of skipped) assert.equal(core.isReviewDispatchSkipped(i, CFG), true, `${i.identifier} is skipped`);
  assert.equal(core.computeReviewInflight(skipped, CFG)['auriga-review'], 0);
  const active = inReview('OK-1', 10, 'RV');
  assert.equal(core.computeReviewInflight([...skipped, active], CFG)['auriga-review'], 1, 'a real review still holds its slot');
});

// ---- PANT-930 / GH #244: stale router give-up reason ----------------------

test('isAgentParked: a router give-up reason parks only while the issue is blocked — PANT-930', () => {
  for (const reason of ['zombie-give-up-max-attempts', 'review-give-up-max-attempts']) {
    const md = { blocked_reason: reason };
    assert.equal(core.isAgentParked({ status: 'blocked', metadata: md }), true, `${reason} parks a blocked issue`);
    for (const status of ['in_review', 'todo', 'in_progress']) {
      assert.equal(core.isAgentParked({ status, metadata: md }), false, `${reason} is stale once ${status}`);
      assert.equal(core.isStaleRouterPark({ status, metadata: md }), true);
    }
    assert.equal(core.isStaleRouterPark({ status: 'blocked', metadata: md }), false);
  }
  // Any other reason is an explicit agent/human park and holds outside in_review.
  assert.equal(core.isAgentParked({ status: 'todo', metadata: { blocked_reason: 'needs API key from ops' } }), true);
  assert.equal(core.isStaleRouterPark({ status: 'in_review', metadata: { blocked_reason: 'waiting for human sign-off' } }), false);
});

// ---- PANT-1172 / GH #244: stale prose reason on in_review -----------------

test('isAgentParked: no blocked_reason parks an in_review issue — PANT-1172', () => {
  const prose = { blocked_reason: 'needs-operator: confirm the Stripe webhook secret' };
  for (const status of ['blocked', 'todo', 'in_progress']) {
    assert.equal(core.isAgentParked({ status, metadata: prose }), true, `a prose reason parks a ${status} issue`);
    assert.equal(core.isStalePark({ status, metadata: prose }), false);
  }
  assert.equal(core.isAgentParked({ status: 'in_review', metadata: prose }), false);
  assert.equal(core.isStaleReviewPark({ status: 'in_review', metadata: prose }), true);
  assert.equal(core.isStalePark({ status: 'in_review', metadata: prose }), true);
  for (const reason of ['zombie-give-up-max-attempts', 'dependency:FFE-86']) {
    assert.equal(core.isStalePark({ status: 'in_review', metadata: { blocked_reason: reason } }), true, `${reason} is stale on in_review`);
  }
  assert.equal(core.isStalePark({ status: 'in_review', metadata: { blocked_reason: '  ' } }), false, 'a blank reason is no reason');
  assert.equal(core.isStalePark({ status: 'in_review', metadata: {} }), false);
});

test('selectReviewDispatch: a ticket out of blocked with a prose reason is reviewed — PANT-1172 regression', () => {
  // Live (firefly-events, 2026-10-18): FFE-102/FFE-104 were parked (blocked + a
  // prose blocked_reason), then moved to in_review with the key still set. They
  // sat unreviewable for two hours with the review slot free.
  const stale = inReview('FFE-104', 104, null, { metadata: { blocked_reason: 'needs-operator: confirm the Stripe webhook secret' } });
  assert.equal(core.isReviewDispatchSkipped(stale, CFG), false);
  const reviewInflight = core.computeReviewInflight([stale], CFG);
  const picks = core.selectReviewDispatch([stale], { 'FFE-104': [] }, CFG, reviewInflight, { now: NOW });
  assert.equal(picks.length, 1);
  assert.equal(picks[0].identifier, 'FFE-104');
  assert.equal(picks[0].action, 'dispatch-review');
});

test('selectReviewDispatch: in_review ticket with a stale zombie give-up reason is reviewed — PANT-930 regression', () => {
  // Live (hive, 2026-09-28): PANT-809/812/815/816 were zombie-given-up (blocked +
  // blocked_reason), reworked, and moved back to in_review with the key still set.
  // They were skipped as parked every cycle while the review slot sat free.
  const stale = inReview('PANT-812', 812, null, { metadata: { blocked_reason: 'zombie-give-up-max-attempts' } });
  assert.equal(core.isReviewDispatchSkipped(stale, CFG), false);
  const reviewInflight = core.computeReviewInflight([stale], CFG);
  const picks = core.selectReviewDispatch([stale], { 'PANT-812': [] }, CFG, reviewInflight, { now: NOW });
  assert.equal(picks.length, 1);
  assert.equal(picks[0].identifier, 'PANT-812');
  assert.equal(picks[0].action, 'dispatch-review');
});

// ---- GH #102: anti-starvation fairness ------------------------------------
// A PR-less in_review ticket (a planning-only ticket, or one detectFalseDone
// keeps bouncing done->in_review because a build agent lied about a PR) can
// never actually resolve out of in_review. With perCycleReview capped at 1,
// selectReviewDispatch used to just walk inReviewIssues in caller order and
// dispatch the FIRST one that qualified -- so that one ticket re-consumed the
// lone slot every single cycle forever, starving every other real in_review
// ticket sitting behind it. Live-reproduced: PANT-208 oscillated done/in_review
// for over an hour while PANT-255..260 sat completely unreviewed.

test('selectReviewDispatch: a ticket at the fairness threshold is deprioritized behind a fresher in_review ticket', () => {
  const exhausted = inReview('PANT-208', 1); // many accumulated review runs, never resolves
  const fresh = inReview('PANT-255', 2); // brand-new in_review ticket, no runs yet
  // PANT-531: runs must have agent_id 'RV' to count as review-phase runs.
  const manyRuns = Array.from({ length: 3 }, () => ({ status: 'completed', completed_at: new Date(NOW - 60_000).toISOString(), agent_id: 'RV' }));
  const picks = core.selectReviewDispatch(
    [exhausted, fresh], { 'PANT-208': manyRuns, 'PANT-255': [] }, CFG, {}, { now: NOW }
  );
  assert.equal(picks.length, 1);
  assert.equal(picks[0].identifier, 'PANT-255'); // fresh ticket wins the lone slot, not the exhausted one
});

test('selectReviewDispatch: below the fairness threshold, caller order is preserved (no regression)', () => {
  const a = inReview('PAN-60', 60);
  const b = inReview('PAN-61', 61);
  const picks = core.selectReviewDispatch([a, b], { 'PAN-60': [], 'PAN-61': [] }, CFG, {}, { now: NOW });
  assert.equal(picks.length, 1);
  assert.equal(picks[0].identifier, 'PAN-60'); // stable order unchanged when neither is exhausted
});

test('selectReviewDispatch: a PR-less ticket that never resolves cannot monopolize the slot across many cycles — GH #102', () => {
  // STARVER: every cycle it comes back in_review, unassigned (exactly like a
  // fresh detectFalseDone demotion), so it always LOOKS like a fresh dispatch
  // candidate to selectReviewDispatch -- only its accumulated run history (fed
  // back in below, exactly as the real router would leave runs behind) reveals
  // that it never actually resolves.
  const starver = inReview('PANT-208', 208);
  // Six OTHER genuinely different in_review tickets that need a real review turn.
  const others = [255, 256, 257, 258, 259, 260].map((n) => inReview(`PANT-${n}`, n));

  const runsByIssue = { 'PANT-208': [] };
  for (const o of others) runsByIssue[o.identifier] = [];

  const dispatchedOther = new Set();
  const CYCLES = 40;
  for (let c = 0; c < CYCLES; c++) {
    const remainingOthers = others.filter((o) => !dispatchedOther.has(o.identifier));
    const inReviewNow = [starver, ...remainingOthers];
    const picks = core.selectReviewDispatch(inReviewNow, runsByIssue, CFG, {}, { now: NOW + c * 1000 });
    assert.ok(picks.length <= 1); // perCycleReview cap still respected every cycle
    for (const p of picks) {
      // A real dispatch always leaves a run behind -- feed that back in so the
      // fairness signal (accumulated review-run count) grows exactly like production.
      // PANT-531: agent_id 'RV' marks this as a review-phase run.
      runsByIssue[p.identifier].push({ status: 'completed', completed_at: new Date(NOW + c * 1000).toISOString(), agent_id: 'RV' });
      if (p.identifier === starver.identifier) continue; // never resolves -- stays in_review
      dispatchedOther.add(p.identifier); // a real ticket resolved -> leaves in_review
    }
    if (dispatchedOther.size === others.length) break;
  }

  // Every genuinely different in_review ticket eventually got a real dispatch
  // turn -- not just the starver, forever.
  assert.equal(dispatchedOther.size, others.length);
});

// ---- PANT-921 (GH #242): oldest-waiting in_review ticket is reviewed first ----
// The board lists in_review newest-first. Walking it in caller order with one review
// slot handed every slot to the newest arrival, so with a steady inflow the tail was
// never reached (live: PANT-697 waited 25h while the lane ran 10 reviews/hour).

const HOUR = 60 * 60 * 1000;
const buildDone = (msAgo) => ({ status: 'completed', completed_at: new Date(NOW - msAgo).toISOString(), agent_id: 'AB' });

test('reviewWaitingSinceMs: latest run timestamp, created_at fallback, Infinity when undated — PANT-921', () => {
  const created = new Date(NOW - 48 * HOUR).toISOString();
  assert.equal(core.reviewWaitingSinceMs({ created_at: created }, []), NOW - 48 * HOUR);
  assert.equal(core.reviewWaitingSinceMs({ created_at: created }, [buildDone(30 * HOUR), buildDone(25 * HOUR)]), NOW - 25 * HOUR);
  const active = { status: 'running', started_at: new Date(NOW - HOUR).toISOString(), agent_id: 'RV' };
  assert.equal(core.reviewWaitingSinceMs({ created_at: created }, [buildDone(25 * HOUR), active]), NOW - HOUR);
  assert.equal(core.reviewWaitingSinceMs({ updated_at: new Date(NOW).toISOString() }, []), Infinity, 'updated_at is never used');
});

test('selectReviewDispatch: the oldest-waiting ticket wins the lone slot even when the board lists it last — PANT-921', () => {
  const oldest = inReview('PANT-697', 697);
  const newer = [1, 2, 3].map((h) => inReview(`PANT-9${h}`, 900 + h));
  const runsByIssue = { 'PANT-697': [buildDone(25 * HOUR)] };
  for (const [k, i] of newer.entries()) runsByIssue[i.identifier] = [buildDone((k + 1) * 60_000)];
  const picks = core.selectReviewDispatch([...newer, oldest], runsByIssue, CFG, {}, { now: NOW }); // newest-first, like the board
  assert.equal(picks.length, 1);
  assert.equal(picks[0].identifier, 'PANT-697');
});

test('selectReviewDispatch: under a steady stream of new in_review tickets, a waiting ticket is reviewed within a bounded number of cycles — PANT-921', () => {
  // Live shape: 17 in_review, ~12 new arrivals/hour, perCycleReview 1. The target has
  // 5 tickets older than it and 11 newer; every cycle 3 more arrive at the head.
  const runsByIssue = {};
  let board = []; // newest-first, as GET /api/backlog/issues?status=in_review returns it
  let seq = 0;
  const arrive = (enteredAt) => {
    const i = inReview(`PANT-S${seq}`, seq++);
    runsByIssue[i.identifier] = [{ status: 'completed', completed_at: new Date(enteredAt).toISOString(), agent_id: 'AB' }];
    board.unshift(i);
    return i;
  };
  let target;
  for (let k = 16; k >= 0; k--) {
    const i = arrive(NOW - (k + 1) * HOUR);
    if (k === 11) target = i;
  }
  const olderThanTarget = 5;

  const CYCLE_MS = 5 * 60 * 1000;
  let servedAt = -1;
  for (let c = 0; c < 50 && servedAt < 0; c++) {
    const now = NOW + c * CYCLE_MS;
    for (let n = 0; n < 3; n++) arrive(now - 1000 + n);
    const picks = core.selectReviewDispatch(board, runsByIssue, CFG, {}, { now });
    assert.ok(picks.length <= 1, 'perCycleReview cap still respected');
    for (const p of picks) {
      if (p.identifier === target.identifier) servedAt = c;
      board = board.filter((i) => i.identifier !== p.identifier); // reviewed -> leaves in_review
    }
  }
  assert.ok(servedAt >= 0, 'the waiting ticket was never reviewed (starved by newer arrivals)');
  assert.ok(servedAt <= olderThanTarget, `reviewed at cycle ${servedAt}; bound is ${olderThanTarget} (one per older ticket)`);
});

// ---- PANT-531: build-phase runs must not inflate review thresholds --------

test('selectReviewDispatch: build-phase runs (no review agent_id) do not count toward fairness threshold — PANT-531', () => {
  // Story had 3 build iterations (total runs = 3) but just entered in_review for the first time.
  // Before PANT-531 fix: attemptsOf returned 3 >= fairnessMax(3), so it was deprioritized behind fresh.
  // After fix: only review-phase runs count; attemptsOf = 0, so it competes normally.
  const heavyBuild = inReview('PANT-531A', 1); // entered review after 3 build runs
  const fresh = inReview('PANT-531B', 2);
  const buildRuns = Array.from({ length: 3 }, (_, k) => ({
    status: 'completed', completed_at: new Date(NOW - (3 - k) * 60_000).toISOString(),
    // no agent_id (or a build-lane agent_id) — these are build-phase runs
  }));
  const picks = core.selectReviewDispatch(
    [heavyBuild, fresh], { 'PANT-531A': buildRuns, 'PANT-531B': [] }, CFG, {}, { now: NOW }
  );
  assert.equal(picks.length, 1);
  // With PANT-531 fix: heavyBuild has 0 review runs, NOT deprioritized — wins its natural caller order.
  assert.equal(picks[0].identifier, 'PANT-531A');
});

test('selectReviewDispatch: 5 build-phase runs do not trigger give-up-review on first review dispatch — PANT-531', () => {
  // Story with 5 build runs just entered in_review (assigned to review agent).
  // Before fix: runs.length(5) >= reviewMaxAttempts(5) -> immediate give-up-review.
  // After fix: reviewRunCount = 0 < 5, so it gets rerun-review (the stale path).
  const heavyBuild = inReview('PANT-531C', 3, 'RV'); // assigned to review agent
  const buildOnlyRuns = Array.from({ length: 5 }, (_, k) => ({
    status: 'completed', completed_at: new Date(NOW - (5 - k + 1) * 60 * 60_000).toISOString(),
    // no agent_id — build runs, not review runs
  }));
  const picks = core.selectReviewDispatch(
    [heavyBuild], { 'PANT-531C': buildOnlyRuns }, CFG, { 'auriga-review': 1 }, { now: NOW }
  );
  assert.equal(picks.length, 1);
  assert.equal(picks[0].action, 'rerun-review'); // NOT give-up-review
  assert.equal(picks[0].identifier, 'PANT-531C');
});

test('selectReviewDispatch: give-up-review does not consume a perCycleReview slot — PANT-584', () => {
  // Scenario: perCycleReview=1, two issues both exhausted (reviewRunCount >= reviewMaxAttempts).
  // Before fix: A's give-up-review pushed to actions[] -> actions.length reaches cap -> break,
  // B's give-up-review never queued.
  // After fix: give-ups go to giveUps[] (not actions[]), so both A and B get give-up-review
  // and the actions[] budget is still free for any real dispatch in the same cycle.
  const reviewMaxAttempts = CFG.CAPS.reviewMaxAttempts ?? 5;
  const exhaustedRuns = Array.from({ length: reviewMaxAttempts }, (_, k) => ({
    status: 'completed',
    completed_at: new Date(NOW - (k + 2) * 30 * 60_000).toISOString(),
    created_at: new Date(NOW - (k + 2) * 30 * 60_000).toISOString(),
    agent_id: 'RV',
  }));
  const issueA = inReview('PANT-584A', 100, 'RV');
  const issueB = inReview('PANT-584B', 101, 'RV');
  // Both A and B are exhausted AND above the fairness threshold, so they sort last.
  // No fresh-unassigned issue ahead of them: both give-ups must fire despite perCycleReview=1.
  const picks = core.selectReviewDispatch(
    [issueA, issueB],
    { 'PANT-584A': exhaustedRuns, 'PANT-584B': exhaustedRuns },
    CFG, {}, { now: NOW },
  );
  const giveUps = picks.filter((p) => p.action === 'give-up-review');
  // Both exhausted issues must produce give-up-review regardless of perCycleReview cap
  assert.equal(giveUps.length, 2);
  assert.ok(giveUps.some((p) => p.identifier === 'PANT-584A'));
  assert.ok(giveUps.some((p) => p.identifier === 'PANT-584B'));
});


// ---- PANT-588: blocked-runtime rerun-review must not starve healthy dispatch-review ----

test('selectReviewDispatch: rerun-review for blocked-runtime agent does not consume the slot — PANT-588', () => {
  // Issue A: already assigned to auriga-review (runtime: claude-review), run stale.
  // Issue B: unassigned, eligible for dispatch-review.
  // blockedRuntimes includes 'claude-review'.
  // With fix: A's rerun-review is skipped (slot not consumed), B gets dispatch-review.
  // Without fix: A consumes the sole perCycleReview=1 slot; B is never evaluated.
  // A second review agent on a healthy runtime is needed for B: since PANT-587,
  // chooseReviewAgent itself also skips blocked runtimes, so with only
  // auriga-review in the lane B would (correctly) get no agent either.
  const cfg588 = {
    ...CFG,
    AGENTS: { ...CFG.AGENTS, 'auriga-review-2': { id: 'RV2', runtime: 'claude-review-2', maxInflight: 1 } },
    REVIEW_LANE: [...CFG.REVIEW_LANE, 'auriga-review-2'],
  };
  const issueA = inReview('PANT-588A', 588, 'RV'); // assigned to auriga-review
  const issueB = inReview('PANT-588B', 589);        // unassigned
  const picks = core.selectReviewDispatch(
    [issueA, issueB],
    { 'PANT-588A': [doneStale], 'PANT-588B': [] },
    cfg588,
    {},
    { now: NOW, blockedRuntimes: new Set(['claude-review']) },
  );
  assert.equal(picks.length, 1);
  assert.equal(picks[0].identifier, 'PANT-588B');
  assert.equal(picks[0].action, 'dispatch-review');
  assert.equal(picks[0].agent, 'auriga-review-2');
});

test('selectReviewDispatch: rerun-review fires normally when runtime is NOT blocked — PANT-588', () => {
  // Same setup but blockedRuntimes is empty: A should still get rerun-review.
  const issueA = inReview('PANT-588C', 590, 'RV');
  const picks = core.selectReviewDispatch(
    [issueA],
    { 'PANT-588C': [doneStale] },
    CFG,
    { 'auriga-review': 1 },
    { now: NOW, blockedRuntimes: new Set() },
  );
  assert.equal(picks.length, 1);
  assert.equal(picks[0].action, 'rerun-review');
});

// ---- PANT-658: review-phase accounting across a REVIEW_LANE change ---------------

const OLD_RV = 'OLD-RV';
const CFG_FORMER = { ...CFG, FORMER_REVIEW_AGENT_IDS: [OLD_RV] };
const runBy = (agentId, minsAgo, status = 'completed') => {
  const at = new Date(NOW - minsAgo * 60_000).toISOString();
  return status === 'running'
    ? { status, started_at: at, agent_id: agentId }
    : { status, started_at: at, completed_at: at, agent_id: agentId };
};
const runsBy = (agentId, n, fromMinsAgo = 60) => Array.from({ length: n }, (_, k) => runBy(agentId, fromMinsAgo + k * 60));

test('selectReviewDispatch: builder still assigned after handoff gets dispatch-review to a lane reviewer — PANT-658', () => {
  // Normal build->review handoff: builder AB (registered, not in REVIEW_LANE) is still the
  // assignee and has a recent build run. It must NOT be treated as a (former) reviewer.
  const i = inReview('PANT-658-BLD', 700, 'AB');
  const picks = core.selectReviewDispatch([i], { 'PANT-658-BLD': [runBy('AB', 10)] }, CFG_FORMER, {}, { now: NOW });
  assert.equal(picks.length, 1);
  assert.equal(picks[0].action, 'dispatch-review');
  assert.equal(picks[0].agent, 'auriga-review');
});

test('selectReviewDispatch: builder runs never count toward reviewRunCount or fairness — PANT-658/PANT-531', () => {
  const heavy = inReview('PANT-658-HEAVYBLD', 701, 'AB'); // 5 build runs, never reviewed
  const fresh = inReview('PANT-658-FRESH', 702);
  const picks = core.selectReviewDispatch(
    [heavy, fresh], { 'PANT-658-HEAVYBLD': runsBy('AB', 5), 'PANT-658-FRESH': [] }, CFG_FORMER, {}, { now: NOW },
  );
  assert.equal(picks.filter((p) => p.action === 'give-up-review').length, 0, 'never-reviewed ticket must not be given up');
  assert.equal(picks.length, 1);
  assert.equal(picks[0].identifier, 'PANT-658-HEAVYBLD', 'build runs must not deprioritize it behind the fresh ticket');
  assert.equal(picks[0].action, 'dispatch-review');
});

test('selectReviewDispatch: issue held by a former reviewer is re-dispatched to a current lane reviewer, not rerun on it — PANT-658', () => {
  const i = inReview('PANT-658-FORMER', 703, OLD_RV);
  const picks = core.selectReviewDispatch([i], { 'PANT-658-FORMER': [runBy(OLD_RV, 30)] }, CFG_FORMER, {}, { now: NOW });
  assert.equal(picks.length, 1);
  assert.equal(picks[0].action, 'dispatch-review');
  assert.equal(picks[0].agent, 'auriga-review');
});

test('selectReviewDispatch: former reviewer with a live run is left alone — PANT-658', () => {
  const i = inReview('PANT-658-LIVE', 704, OLD_RV);
  const picks = core.selectReviewDispatch([i], { 'PANT-658-LIVE': [runBy(OLD_RV, 1, 'running')] }, CFG_FORMER, {}, { now: NOW });
  assert.equal(picks.length, 0);
});

test('selectReviewDispatch: in_review ticket held by a non-lane reviewer with a live run is left alone — PANT-3272', () => {
  // PANT-3162: pantheon-review-hive (not in REVIEW_LANE) was mid-review when Auriga
  // dispatched auriga-review over it, a duplicate review that drove reassign churn.
  const i = inReview('PANT-3272-LIVE', 3272, 'HIVE-RV');
  const live = core.selectReviewDispatch([i], { 'PANT-3272-LIVE': [runBy('HIVE-RV', 5, 'running')] }, CFG, {}, { now: NOW });
  assert.equal(live.length, 0);
  const done = core.selectReviewDispatch([i], { 'PANT-3272-LIVE': [runBy('HIVE-RV', 5)] }, CFG, {}, { now: NOW });
  assert.equal(done.length, 1);
  assert.equal(done[0].action, 'dispatch-review');
});

test('selectReviewDispatch: former reviewer with exhausted runs gets give-up-review with a string agent — PANT-658', () => {
  const max = CFG.CAPS.reviewMaxAttempts ?? 5;
  const i = inReview('PANT-658-EXHA', 705, OLD_RV);
  const picks = core.selectReviewDispatch([i], { 'PANT-658-EXHA': runsBy(OLD_RV, max) }, CFG_FORMER, {}, { now: NOW });
  assert.equal(picks.length, 1);
  assert.equal(picks[0].action, 'give-up-review');
  assert.equal(typeof picks[0].agent, 'string');
});

test('selectReviewDispatch: give-up cap counts former + current reviewer runs together — PANT-658', () => {
  const max = CFG.CAPS.reviewMaxAttempts ?? 5;
  const i = inReview('PANT-658-MIX', 706, 'RV');
  const runs = [...runsBy(OLD_RV, max - 1, 120), runBy('RV', 30)];
  const picks = core.selectReviewDispatch([i], { 'PANT-658-MIX': runs }, CFG_FORMER, { 'auriga-review': 1 }, { now: NOW });
  assert.equal(picks.length, 1);
  assert.equal(picks[0].action, 'give-up-review');
  // Without the former-reviewer list the old runs don't count: plain rerun-review.
  const plain = core.selectReviewDispatch([i], { 'PANT-658-MIX': runs }, CFG, { 'auriga-review': 1 }, { now: NOW });
  assert.equal(plain[0].action, 'rerun-review');
});

test('selectReviewDispatch: former-reviewer runs count toward fairness — PANT-658', () => {
  const fairnessMax = CFG.CAPS.reviewFairnessMaxAttempts ?? 3;
  const heavy = inReview('PANT-658-FAIRH', 707, OLD_RV);
  const fresh = inReview('PANT-658-FAIRF', 708);
  const picks = core.selectReviewDispatch(
    [heavy, fresh], { 'PANT-658-FAIRH': runsBy(OLD_RV, fairnessMax), 'PANT-658-FAIRF': [] }, CFG_FORMER, {}, { now: NOW },
  );
  assert.equal(picks.length, 1);
  assert.equal(picks[0].identifier, 'PANT-658-FAIRF');
});

// ---- PANT-667: give-up-review must not consume the perCycleReview budget ----

test('selectReviewDispatch: give-up-review does not consume the perCycleReview slot — PANT-667', () => {
  // perCycleReview=1 (maxTotal=1). Two issues both at reviewMaxAttempts stale runs.
  // Before fix: A's give-up pushed to actions[], actions.length=1 >= maxTotal=1 → break,
  // B's give-up was never queued — each cycle drained only one give-up, starving the queue.
  // After fix: give-ups accumulate in giveUps[] (outside the budget), so both are returned
  // in a single cycle regardless of perCycleReview.
  const reviewMaxAttempts = CFG.CAPS.reviewMaxAttempts ?? 5;
  const staleReviewRuns = (n) => Array.from({ length: n }, (_, k) => ({
    status: 'completed', completed_at: new Date(NOW - (n - k) * 60 * 60_000).toISOString(),
    agent_id: 'RV',
  }));
  const issueA = inReview('PANT-667A', 100, 'RV'); // assigned, stale, reviewMaxAttempts runs
  const issueB = inReview('PANT-667B', 101, 'RV'); // same — both need give-up-review

  const picks = core.selectReviewDispatch(
    [issueA, issueB],
    { 'PANT-667A': staleReviewRuns(reviewMaxAttempts), 'PANT-667B': staleReviewRuns(reviewMaxAttempts) },
    CFG, { 'auriga-review': 2 }, { now: NOW },
  );

  const giveUps = picks.filter((p) => p.action === 'give-up-review');
  assert.equal(giveUps.length, 2, 'both exhausted issues must get give-up-review in the same cycle — PANT-667');
  assert.ok(giveUps.some((p) => p.identifier === 'PANT-667A'));
  assert.ok(giveUps.some((p) => p.identifier === 'PANT-667B'));
});

// ---- PANT-675: give-up-review must still fire when perCycleReview budget is consumed ----

test('selectReviewDispatch: exhausted issue gets give-up-review even after perCycleReview budget consumed — PANT-675', () => {
  // Before fix: the loop used 'break' when actions.length >= maxTotal (perCycleReview=1),
  // so an already-assigned-to-review issue past reviewMaxAttempts was silently dropped
  // whenever a fresh dispatch-review consumed the single slot first.
  // After fix: 'continue' is used (only skip issues NOT assigned to a review agent);
  // already-assigned issues are still evaluated and emit give-up-review.
  const reviewMaxAttempts = CFG.CAPS.reviewMaxAttempts ?? 5;
  const staleReviewRuns = Array.from({ length: reviewMaxAttempts }, (_, k) => ({
    status: 'completed', completed_at: new Date(NOW - (reviewMaxAttempts - k) * 60 * 60_000).toISOString(),
    agent_id: 'RV',
  }));
  const freshIssue = inReview('PANT-675-FRESH', 200);      // unassigned — will consume budget
  const exhaustedIssue = inReview('PANT-675-EXHA', 201, 'RV'); // assigned, past attempt cap

  const picks = core.selectReviewDispatch(
    [freshIssue, exhaustedIssue],
    { 'PANT-675-FRESH': [], 'PANT-675-EXHA': staleReviewRuns },
    CFG, {}, { now: NOW },
  );

  const dispatch = picks.filter((p) => p.action === 'dispatch-review');
  const giveUp = picks.filter((p) => p.action === 'give-up-review');
  assert.equal(dispatch.length, 1, 'fresh issue must get dispatch-review');
  assert.equal(dispatch[0].identifier, 'PANT-675-FRESH');
  assert.equal(giveUp.length, 1, 'exhausted issue must get give-up-review even after budget consumed — PANT-675');
  assert.equal(giveUp[0].identifier, 'PANT-675-EXHA');
});

test('selectReviewDispatch: rerun-review does not exceed perCycleReview once the budget is spent — PANT-675', () => {
  // A stale rerun-review candidate with >= fairnessMax (but < reviewMaxAttempts) review
  // runs sorts last. Once a fresh dispatch-review has used the only slot it must wait:
  // only give-up-review bypasses the budget.
  const fairnessMax = CFG.CAPS.reviewFairnessMaxAttempts ?? 3;
  const staleReviewRuns = Array.from({ length: fairnessMax }, (_, k) => ({
    status: 'completed', completed_at: new Date(NOW - (fairnessMax - k) * 60 * 60_000).toISOString(),
    agent_id: 'RV',
  }));
  const freshIssue = inReview('PANT-675-FRSH2', 202);          // unassigned — uses the slot
  const staleIssue = inReview('PANT-675-STALE', 203, 'RV');    // assigned, stale, under the cap

  const picks = core.selectReviewDispatch(
    [freshIssue, staleIssue],
    { 'PANT-675-FRSH2': [], 'PANT-675-STALE': staleReviewRuns },
    { ...CFG, CAPS: { ...CFG.CAPS, perCycleReview: 1 } }, {}, { now: NOW },
  );

  assert.equal(picks.filter((p) => p.action === 'dispatch-review').length, 1, 'fresh issue gets dispatch-review');
  assert.equal(picks.filter((p) => p.action === 'rerun-review').length, 0, 'rerun-review must wait for a free slot — PANT-675');
  assert.equal(picks.filter((p) => p.action === 'give-up-review').length, 0, 'not at reviewMaxAttempts yet');
});

test('computeReviewInflight: counts in_review issues held by review agents', () => {
  const held = inReview('PAN-7', 7, 'RV');
  const other = inReview('PAN-8', 8, 'AB'); // held by a non-review agent
  const counts = core.computeReviewInflight([held, other], CFG);
  assert.equal(counts['auriga-review'], 1);
});

test('chooseReviewAgent: returns null when the lane is at capacity', () => {
  assert.equal(core.chooseReviewAgent(CFG, {}, {}), 'auriga-review');
  assert.equal(core.chooseReviewAgent(CFG, { 'auriga-review': 1 }, {}), null);
});

// ---- BACK-HALF: PR-eligibility + broad PR matching (2026-07-31 fix) --------

test('prReferencesIssue: matches ticket id in head branch, title, or body (case-insensitive)', () => {
  assert.ok(core.prReferencesIssue({ headRefName: 'feat/pan-6667-triage-seeds' }, 'PAN-6667'));
  assert.ok(core.prReferencesIssue({ title: 'PAN-6667: do the thing' }, 'PAN-6667'));
  assert.ok(core.prReferencesIssue({ body: 'closes PAN-6667' }, 'PAN-6667'));
  assert.ok(!core.prReferencesIssue({ headRefName: 'feat/other', title: 'unrelated' }, 'PAN-6667'));
  assert.ok(!core.prReferencesIssue({ headRefName: 'x' }, ''));
});

test('hasOpenPrForIssue: true only for an OPEN PR that references the id', () => {
  const prs = [
    { state: 'OPEN', headRefName: 'feat/pan-6962', title: 'PAN-6962: loader' },
    { state: 'MERGED', headRefName: 'feat/pan-1', title: 'PAN-1' },
  ];
  assert.ok(core.hasOpenPrForIssue('PAN-6962', prs));
  assert.ok(!core.hasOpenPrForIssue('PAN-1', prs));      // referenced PR is merged, not open
  assert.ok(!core.hasOpenPrForIssue('PAN-9999', prs));   // no PR references it
});

test('normalizeRepoSlug: normalizes slug / url / github.com / ssh; junk -> null', () => {
  assert.equal(core.normalizeRepoSlug('mdostal/cron-maker'), 'mdostal/cron-maker');
  assert.equal(core.normalizeRepoSlug('github.com/mdostal/consus'), 'mdostal/consus');
  assert.equal(core.normalizeRepoSlug('https://github.com/mdostal/auriga.git'), 'mdostal/auriga');
  assert.equal(core.normalizeRepoSlug('git@github.com:mdostal/heimdall.git'), 'mdostal/heimdall');
  assert.equal(core.normalizeRepoSlug('/Users/dostal/minerva-verify/target'), null);
  assert.equal(core.normalizeRepoSlug(''), null);
});

test('targetRepoValue: metadata wins, else the description target_repo line', () => {
  assert.equal(core.targetRepoValue({ metadata: { target_repo: 'mdostal/cron-maker' } }), 'mdostal/cron-maker');
  assert.equal(core.targetRepoValue({ description: 'x\ntarget_repo: github.com/mdostal/consus\ny' }), 'github.com/mdostal/consus');
  assert.equal(core.targetRepoValue({ description: 'no repo here' }), null);
});

test('selectReviewDispatch: dispatches an in_review story regardless of any PR shape — status is the only signal', () => {
  const s = inReview('PAN-6962', 43);
  const picks = core.selectReviewDispatch([s], { 'PAN-6962': [] }, CFG, {}, { now: NOW });
  assert.equal(picks.length, 1);
  assert.equal(picks[0].action, 'dispatch-review');
  assert.equal(picks[0].agent, 'auriga-review');
});

// ---- blocked -> todo auto-unblock (PAN-6662) --------------------------------
test('detectUnblocks: blocked story with satisfied declared deps -> unblock', () => {
  const statusById = new Map([['dep1', 'done'], ['dep2', 'done']]);
  const b = { id: 'S', identifier: 'PAN-1', project_id: 'PCORE', status: 'blocked', title: 'work', parent_issue_id: 'EPIC', metadata: { depends_on: 'dep1,dep2' } };
  const acts = core.detectUnblocks([b], statusById);
  assert.equal(acts.length, 1);
  assert.equal(acts[0].action, 'unblock-to-todo');
  assert.equal(acts[0].identifier, 'PAN-1');
});

test('detectUnblocks: an unsatisfied declared dep keeps the story blocked', () => {
  const statusById = new Map([['dep1', 'done'], ['dep2', 'in_progress']]);
  const b = { id: 'S', identifier: 'PAN-1', project_id: 'PCORE', status: 'blocked', title: 'work', parent_issue_id: 'EPIC', metadata: { depends_on: 'dep1,dep2' } };
  assert.equal(core.detectUnblocks([b], statusById).length, 0);
});

test('detectUnblocks: blocked story with NO declared deps is left untouched', () => {
  const b = { id: 'S', identifier: 'PAN-1', project_id: 'PCORE', status: 'blocked', title: 'parked by human', parent_issue_id: 'EPIC', metadata: {} };
  assert.equal(core.detectUnblocks([b], new Map()).length, 0);
});

test('detectUnblocks: smoke/scratch blocked story ignored even with satisfied deps', () => {
  const statusById = new Map([['dep1', 'done']]);
  const b = { id: 'S', identifier: 'PAN-1', project_id: 'PCORE', status: 'blocked', title: 'SMOKE: test', parent_issue_id: 'parent-x', metadata: { depends_on: 'dep1' } };
  assert.equal(core.detectUnblocks([b], statusById).length, 0);
});

test('detectUnblocks: cancelled dep counts as satisfied (terminal)', () => {
  const statusById = new Map([['dep1', 'cancelled']]);
  const b = { id: 'S', identifier: 'PAN-1', project_id: 'PCORE', status: 'blocked', title: 'work', parent_issue_id: 'parent-x', metadata: { depends_on: 'dep1' } };
  assert.equal(core.detectUnblocks([b], statusById).length, 1);
});

test('detectUnblocks: seed blocked with satisfied deps is NOT auto-unblocked (PANT-669)', () => {
  const statusById = new Map([['dep1', 'done']]);
  const seed = { id: 'S', identifier: 'PAN-1', project_id: 'PCORE', status: 'blocked', title: 'plan something', labels: [{ id: 'l1', name: 'idea' }], metadata: { depends_on: 'dep1' } };
  assert.equal(core.detectUnblocks([seed], statusById, [seed]).length, 0);
});

test('detectUnblocks: needs-plan seed blocked with satisfied deps is NOT auto-unblocked (PANT-669)', () => {
  const statusById = new Map([['dep1', 'done']]);
  const seed = { id: 'S', identifier: 'PAN-1', project_id: 'PCORE', status: 'blocked', title: 'plan something', labels: [{ id: 'l1', name: 'needs-plan' }], metadata: { depends_on: 'dep1' } };
  assert.equal(core.detectUnblocks([seed], statusById, [seed]).length, 0);
});

// PANT-1052: PANT-1031 was parked in `blocked` by its build agent with a
// `[needs-decision]` comment but no metadata.blocked_reason. Its deps were all done,
// so the unblock pass flipped it to todo three times and each flip re-dispatched it.
test('detectUnblocks: blocked story that already has runs is NOT unblocked (PANT-1031 repro)', () => {
  const statusById = new Map([['dep1', 'done']]);
  const b = { id: 'S', identifier: 'PANT-1031', project_id: 'PCORE', status: 'blocked', title: 'work', labels: ['not-a-seed'], metadata: { depends_on: 'dep1' } };
  const runs = { 'PANT-1031': [{ status: 'completed' }, { status: 'completed' }, { status: 'completed' }] };
  assert.equal(core.detectUnblocks([b], statusById, [b], {}, (i) => runs[i.identifier] || []).length, 0);
});

test('detectUnblocks: blocked story with zero runs still unblocks when runsOf is given (PANT-1052)', () => {
  const statusById = new Map([['dep1', 'done']]);
  const b = { id: 'S', identifier: 'PAN-1', project_id: 'PCORE', status: 'blocked', title: 'work', labels: ['not-a-seed'], metadata: { depends_on: 'dep1' } };
  const acts = core.detectUnblocks([b], statusById, [b], {}, () => []);
  assert.equal(acts.length, 1);
  assert.equal(acts[0].action, 'unblock-to-todo');
});

test('detectUnblocks: unknown runs (failed fetch) keep the story blocked (PANT-1052)', () => {
  const statusById = new Map([['dep1', 'done']]);
  const b = { id: 'S', identifier: 'PAN-1', project_id: 'PCORE', status: 'blocked', title: 'work', labels: ['not-a-seed'], metadata: { depends_on: 'dep1' } };
  assert.equal(core.detectUnblocks([b], statusById, [b], {}, () => null).length, 0);
});

test('detectUnblocks: runsOf is only consulted for stories that pass every other check (PANT-1052)', () => {
  const statusById = new Map([['dep1', 'in_progress']]);
  const b = { id: 'S', identifier: 'PAN-1', project_id: 'PCORE', status: 'blocked', title: 'work', labels: ['not-a-seed'], metadata: { depends_on: 'dep1' } };
  const noDeps = { id: 'T', identifier: 'PAN-2', project_id: 'PCORE', status: 'blocked', title: 'parked', labels: ['not-a-seed'], metadata: {} };
  const asked = [];
  core.detectUnblocks([b, noDeps], statusById, [b, noDeps], {}, (i) => { asked.push(i.identifier); return []; });
  assert.deepEqual(asked, []);
});

test('detectUnblocks: seed issue with all deps satisfied is NOT unblocked', () => {
  const statusById = new Map([['dep1', 'done']]);
  const seed = { id: 'S2', identifier: 'PAN-2', project_id: 'PCORE', status: 'blocked', title: 'epic plan', labels: ['needs-plan'], metadata: { depends_on: 'dep1' } };
  assert.equal(core.detectUnblocks([seed], statusById, [seed]).length, 0);
});

// ---- parent roll-up (all children terminal -> parent done) ------------------
test('detectParentDone: parent rolls up once every child is done', () => {
  const issues = [
    { id: 'P', identifier: 'PAN-P', project_id: 'PCORE', status: 'blocked', title: 'epic' },
    { id: 'c1', identifier: 'PAN-c1', project_id: 'PCORE', status: 'done', title: 'a', parent_issue_id: 'P' },
    { id: 'c2', identifier: 'PAN-c2', project_id: 'PCORE', status: 'done', title: 'b', parent_issue_id: 'P' },
  ];
  const acts = core.detectParentDone(issues);
  assert.equal(acts.length, 1);
  assert.equal(acts[0].identifier, 'PAN-P');
  assert.equal(acts[0].action, 'advance-parent-done');
});

test('detectParentDone: a not-yet-done child keeps the parent open', () => {
  const issues = [
    { id: 'P', identifier: 'PAN-P', project_id: 'PCORE', status: 'blocked', title: 'epic' },
    { id: 'c1', identifier: 'PAN-c1', project_id: 'PCORE', status: 'done', title: 'a', parent_issue_id: 'P' },
    { id: 'c2', identifier: 'PAN-c2', project_id: 'PCORE', status: 'in_progress', title: 'b', parent_issue_id: 'P' },
  ];
  assert.equal(core.detectParentDone(issues).length, 0);
});

test('detectParentDone: an already-done parent is not re-emitted', () => {
  const issues = [
    { id: 'P', identifier: 'PAN-P', project_id: 'PCORE', status: 'done', title: 'epic' },
    { id: 'c1', identifier: 'PAN-c1', project_id: 'PCORE', status: 'done', title: 'a', parent_issue_id: 'P' },
  ];
  assert.equal(core.detectParentDone(issues).length, 0);
});

test('detectParentDone: child in discovered-only project keeps parent open (cross-project children)', () => {
  // Epic E in PROJECT_IDS-set A. C1 in set A (done), C2 in discovered-only set B (in_progress).
  // detectParentDone must receive the full board — C2 must remain visible — so the
  // rollup does NOT fire while C2 is still active.
  const issues = [
    { id: 'E', identifier: 'PAN-E', project_id: 'proj-A', status: 'in_progress', title: 'epic' },
    { id: 'c1', identifier: 'PAN-c1', project_id: 'proj-A', status: 'done', title: 'task-a', parent_issue_id: 'E' },
    { id: 'c2', identifier: 'PAN-c2', project_id: 'proj-B', status: 'in_progress', title: 'task-b', parent_issue_id: 'E' },
  ];
  assert.equal(core.detectParentDone(issues).length, 0);
});

test('detectParentDone: skips agent-parked parent (isAgentParked guard)', () => {
  const issues = [
    { id: 'P', identifier: 'PAN-P', project_id: 'PCORE', status: 'blocked', title: 'epic', metadata: { blocked_reason: 'needs human approval before closing' } },
    { id: 'c1', identifier: 'PAN-c1', project_id: 'PCORE', status: 'done', title: 'a', parent_issue_id: 'P' },
    { id: 'c2', identifier: 'PAN-c2', project_id: 'PCORE', status: 'done', title: 'b', parent_issue_id: 'P' },
  ];
  assert.equal(core.detectParentDone(issues).length, 0);
});

test('detectParentDone: a seed stays open mid-planning even when every current child is done — PANT-627', () => {
  const issues = [
    { id: 'S', identifier: 'PAN-S', project_id: 'PCORE', status: 'in_progress', title: 'seed', labels: [{ name: 'idea' }] },
    { id: 'c1', identifier: 'PAN-c1', project_id: 'PCORE', status: 'done', title: 'stage 1', parent_issue_id: 'S' },
  ];
  assert.equal(core.detectParentDone(issues).length, 0);
});

test('detectParentDone: a finished seed in in_review rolls up once every stage is done — PANT-930', () => {
  // Live: PANT-173/178/179 (label idea) sat in_review for days with all stages done.
  // The review lane skips seeds, so the planning rollup must close them.
  const issues = [
    { id: 'S', identifier: 'PANT-179', project_id: 'PCORE', status: 'in_review', title: 'seed', labels: [{ name: 'idea' }] },
    { id: 'c1', identifier: 'PANT-209', project_id: 'PCORE', status: 'done', title: 'stage 1', parent_issue_id: 'S' },
    { id: 'c2', identifier: 'PANT-210', project_id: 'PCORE', status: 'cancelled', title: 'stage 2', parent_issue_id: 'S' },
  ];
  const acts = core.detectParentDone(issues);
  assert.equal(acts.length, 1);
  assert.equal(acts[0].identifier, 'PANT-179');
  assert.equal(acts[0].action, 'advance-parent-done');
});

test('detectParentDone: an in_review seed with an unfinished stage stays open — PANT-930', () => {
  // Live: PANT-176 is in_review but its stage PANT-757 is blocked.
  const issues = [
    { id: 'S', identifier: 'PANT-176', project_id: 'PCORE', status: 'in_review', title: 'seed', labels: [{ name: 'idea' }] },
    { id: 'c1', identifier: 'PANT-754', project_id: 'PCORE', status: 'done', title: 'stage 1', parent_issue_id: 'S' },
    { id: 'c2', identifier: 'PANT-757', project_id: 'PCORE', status: 'blocked', title: 'stage 2', parent_issue_id: 'S' },
  ];
  assert.equal(core.detectParentDone(issues).length, 0);
});

test('detectParentDone: skips human-todo parent (isHumanTodo guard)', () => {
  const issues = [
    { id: 'P', identifier: 'PAN-P', project_id: 'PCORE', status: 'blocked', title: 'epic', labels: ['human-todo'], metadata: {} },
    { id: 'c1', identifier: 'PAN-c1', project_id: 'PCORE', status: 'done', title: 'a', parent_issue_id: 'P' },
    { id: 'c2', identifier: 'PAN-c2', project_id: 'PCORE', status: 'done', title: 'b', parent_issue_id: 'P' },
  ];
  assert.equal(core.detectParentDone(issues, CFG).length, 0);
});

// =====================================================================});

// Loop-integrity fixes (2026-07-31): story-key matching, description-declared
// dep resolution, false-done demotion, hive-lane zombie reroute.
// ============================================================================

test('storyKey extracts the short epic key from a [key-NN-...] title', () => {
  assert.equal(core.storyKey({ title: '[m-02-file-layer-implementation] Implement file layer' }), 'm-02');
  assert.equal(core.storyKey({ title: '[cm-07-e2e-integration] End-to-end' }), 'cm-07');
  assert.equal(core.storyKey({ title: '[hf-01-data-persistence-layer] SQLite' }), 'hf-01');
  assert.equal(core.storyKey({ title: 'No bracket here' }), null);
});

test('slugKey reduces a full dep slug to its short key', () => {
  assert.equal(core.slugKey('m-01-core-recall-interface'), 'm-01');
  assert.equal(core.slugKey('research'), null);
});

test('descStoryDeps reads the story-level depends_on and drops hive phase tokens', () => {
  const dep = { description: 'id: m-02\ndepends_on: [m-01-core-recall-interface]\nsteps:\n  - id: research\n    depends_on: [research]\n' };
  assert.deepEqual(core.descStoryDeps(dep), ['m-01-core-recall-interface']);
  const root = { description: 'id: m-01\ndepends_on: []\nsteps:\n' };
  assert.deepEqual(core.descStoryDeps(root), []);
  const none = { description: 'no deps at all' };
  assert.deepEqual(core.descStoryDeps(none), []);
});

test('prMatchesStory matches on PAN id OR the short story key (slug-branched PRs)', () => {
  const m01 = { identifier: 'PAN-6439', title: '[m-01-core-recall-interface] recall iface' };
  assert.ok(core.prMatchesStory({ headRefName: 'feat/m-01-service' }, m01)); // slug-branch, no PAN id
  const s = { identifier: 'PAN-6952', title: '[s1-project-scaffold] scaffold' };
  assert.ok(core.prMatchesStory({ headRefName: 'feat/PAN-6952' }, s)); // PAN id (uppercase)
  // must NOT match a longer-numbered key (m-01 vs m-010)
  assert.ok(!core.prMatchesStory({ headRefName: 'feat/m-010-other' }, m01));
  assert.ok(!core.prMatchesStory({ headRefName: 'docs/oss-launch' }, m01));
});

test('descDepsSatisfied resolves slug deps against siblings by short key', () => {
  const parent = 'P';
  const m01done = { id: 'a', title: '[m-01-core-recall-interface] x', status: 'done', parent_issue_id: parent };
  const m01todo = { ...m01done, status: 'todo' };
  const m02 = { id: 'b', title: '[m-02-file-layer] y', status: 'blocked', parent_issue_id: parent, description: 'depends_on: [m-01-core-recall-interface]\n' };
  assert.equal(core.descDepsSatisfied(m02, [m02, m01done]), true);
  assert.equal(core.descDepsSatisfied(m02, [m02, m01todo]), false);
  // unresolved dep (no sibling) -> does not block (anti-deadlock)
  assert.equal(core.descDepsSatisfied(m02, [m02]), true);
});

// Regression (PAN-6664, 2026-07-31): the "p1-<name>" epic convention has NO short
// "prefix-NN" key — the whole slug is the id — so storyKey/slugKey both return
// null for it and the short-key lookup above silently skipped every dep, making
// descDepsSatisfied vacuously true regardless of the real dependency's status.
// This produced a live blocked->todo->blocked loop on PAN-6664 every router cycle.
test('descStoryId reads the story-level `id:` front-matter slug', () => {
  const s = { description: 'id: p1-triage-bulk-reassign\nepic: p1-dispatch-throughput\ntitle: x\ndepends_on: [p1-router-capability-routing]\n' };
  assert.equal(core.descStoryId(s), 'p1-triage-bulk-reassign');
  assert.equal(core.descStoryId({ description: 'no id line here' }), null);
});

test('descDepsSatisfied resolves "p1-<name>" slug deps by exact `id:` match, not short key', () => {
  const parent = 'P';
  // slugKey/storyKey both return null for this convention (epic tag "p1" mixes a
  // letter and a digit before the hyphen) — confirms the short-key path can't help here.
  assert.equal(core.slugKey('p1-router-capability-routing'), null);
  assert.equal(core.storyKey({ title: '[p1-router-capability-routing] Fix capability-aware routing' }), null);

  const capRoutingDone = {
    id: 'a', status: 'done', parent_issue_id: parent,
    title: '[p1-router-capability-routing] Fix capability-aware routing for hive stories',
    description: 'id: p1-router-capability-routing\ndepends_on: []\n',
  };
  const stateMachineBlocked = {
    id: 'c', status: 'blocked', parent_issue_id: parent,
    title: '[p1-state-machine-transitions] Implement pure-code state-machine transitions',
    description: 'id: p1-state-machine-transitions\ndepends_on: []\n',
  };
  const bulkReassign = {
    id: 'b', status: 'blocked', parent_issue_id: parent,
    title: '[p1-triage-bulk-reassign] Bulk reassign codex-self-blocked stories',
    description: 'id: p1-triage-bulk-reassign\ndepends_on: [p1-router-capability-routing, p1-state-machine-transitions]\n',
  };
  // one dep done, one still blocked -> must NOT be satisfied
  assert.equal(core.descDepsSatisfied(bulkReassign, [bulkReassign, capRoutingDone, stateMachineBlocked]), false);
  // both deps done -> satisfied
  const stateMachineDone = { ...stateMachineBlocked, status: 'done' };
  assert.equal(core.descDepsSatisfied(bulkReassign, [bulkReassign, capRoutingDone, stateMachineDone]), true);
});

// Regression (PANT-446): top-level issues (parent_issue_id === null) had an always-empty
// sibling list because the filter required s.parent_issue_id to be truthy before comparing
// it to null, making null === null unreachable.
test('descDepsSatisfied resolves p1-style deps for top-level issues (no parent_issue_id)', () => {
  const depDone = {
    id: 'x', status: 'done', parent_issue_id: null,
    title: '[p1-routing-capability] Routing capability',
    description: 'id: p1-routing-capability\n',
  };
  const depTodo = { ...depDone, id: 'x2', status: 'todo' };
  const issue = {
    id: 'y', status: 'blocked', parent_issue_id: null,
    title: '[p1-dependent-story] Dependent story',
    description: 'id: p1-dependent-story\ndepends_on: [p1-routing-capability]\n',
  };
  assert.equal(core.descDepsSatisfied(issue, [issue, depDone]), true);
  assert.equal(core.descDepsSatisfied(issue, [issue, depTodo]), false);
});

test('detectUnblocks fires on a blocked story whose DESCRIPTION dep (not metadata) is done', () => {
  const parent = 'P';
  const m01 = { id: 'a', identifier: 'PAN-6439', project_id: 'MEM', title: '[m-01-core-recall-interface] x', status: 'done', parent_issue_id: parent };
  const m02 = { id: 'b', identifier: 'PAN-6440', project_id: 'MEM', title: '[m-02-file-layer] y', status: 'blocked', parent_issue_id: parent, metadata: {}, description: 'depends_on: [m-01-core-recall-interface]\n' };
  const all = [m01, m02];
  const statusById = new Map(all.map((i) => [i.id, i.status]));
  const acts = core.detectUnblocks([m02], statusById, all);
  assert.equal(acts.length, 1);
  assert.equal(acts[0].identifier, 'PAN-6440');
  assert.equal(acts[0].action, 'unblock-to-todo');
  // if the dep is not done, it stays blocked
  const m01todo = { ...m01, status: 'todo' };
  const all2 = [m01todo, m02];
  const s2 = new Map(all2.map((i) => [i.id, i.status]));
  assert.equal(core.detectUnblocks([m02], s2, all2).length, 0);
});

test('detectFalseDone demotes a done story that still has an OPEN matching PR', () => {
  const m01 = { id: 'a', identifier: 'PAN-6439', project_id: 'MEM', title: '[m-01-core-recall-interface] x', status: 'done' };
  const openPrs = [{ headRefName: 'feat/m-01-service', state: 'open', url: 'u' }];
  const acts = core.detectFalseDone([m01], openPrs);
  assert.equal(acts.length, 1);
  assert.equal(acts[0].action, 'demote-to-in-review');
  // a merged PR (not open) does NOT demote
  assert.equal(core.detectFalseDone([m01], [{ headRefName: 'feat/m-01-service', state: 'merged', merged_at: 'x' }]).length, 0);
  // no PR at all -> leave the done story alone (may be a legit non-code task)
  assert.equal(core.detectFalseDone([m01], []).length, 0);
});

test('detectFalseDone does NOT demote when a merged identity-matching PR coexists with a stray open identity-matching PR in the same repo (GitHub issue #76 / PANT-4 thrash guard)', () => {
  // PANT-4 repro: a real merged PR (mdostal/heimdall#85) advances the story to done
  // via detectVerifiedDone, but a SEPARATE, unrelated-but-loosely-identity-matching
  // still-open PR in the SAME repo used to demote it right back every cycle. The
  // merged PR must win: no demotion.
  const pant4 = {
    id: 'p4', identifier: 'PANT-4', project_id: 'AURIGA',
    title: '[p4-router-loop] fix thrash', status: 'done',
    metadata: { target_repo: 'mdostal/heimdall' },
  };
  const mergedOwn = {
    headRefName: 'feat/pant-4-router-loop', title: 'PANT-4: fix thrash',
    state: 'merged', merged_at: '2026-09-01T00:00:00Z',
    _repo: 'mdostal/heimdall', url: 'https://github.com/mdostal/heimdall/pull/85',
  };
  const strayOpen = {
    headRefName: 'agent/retry/abc123', title: 'retry: PANT-4 router loop attempt',
    state: 'open', _repo: 'mdostal/heimdall',
    url: 'https://github.com/mdostal/heimdall/pull/99',
  };
  const acts = core.detectFalseDone([pant4], [mergedOwn, strayOpen]);
  assert.equal(acts.length, 0);
});

test('detectFalseDone still demotes on an open identity-matching PR when NO merged identity-matching PR exists (no regression)', () => {
  const pant4 = {
    id: 'p4b', identifier: 'PANT-4', project_id: 'AURIGA',
    title: '[p4-router-loop] fix thrash', status: 'done',
    metadata: { target_repo: 'mdostal/heimdall' },
  };
  const strayOpen = {
    headRefName: 'agent/retry/abc123', title: 'retry: PANT-4 router loop attempt',
    state: 'open', _repo: 'mdostal/heimdall',
    url: 'https://github.com/mdostal/heimdall/pull/99',
  };
  const acts = core.detectFalseDone([pant4], [strayOpen]);
  assert.equal(acts.length, 1);
  assert.equal(acts[0].action, 'demote-to-in-review');
  assert.equal(acts[0].prUrl, 'https://github.com/mdostal/heimdall/pull/99');
});

test('detectFalseDone: merged identity-matching PR supplied via mergedPrs suppresses demotion from an open-only list (PANT-656)', () => {
  // The router's PR scan is open-only, so the merged PR can never appear in openPrs;
  // before PANT-656 the thrash guard searched openPrs only and was dead code.
  const pan50 = {
    id: 'p50', identifier: 'PAN-50', project_id: 'AURIGA',
    title: 'impl', status: 'done', metadata: { target_repo: 'mdostal/heimdall' },
  };
  const merged = {
    headRefName: 'feat/pan-50-impl', state: 'MERGED', mergedAt: '2026-09-01T00:00:00Z',
    _repo: 'mdostal/heimdall', url: 'https://github.com/mdostal/heimdall/pull/10',
  };
  const staleOpen = {
    headRefName: 'feat/pan-50-retry', state: 'OPEN',
    _repo: 'mdostal/heimdall', url: 'https://github.com/mdostal/heimdall/pull/7',
  };
  assert.equal(core.detectFalseDone([pan50], [staleOpen]).length, 1, 'without mergedPrs the stale open PR demotes');
  assert.equal(core.detectFalseDone([pan50], [staleOpen], {}, [], [merged]).length, 0);
});

test('detectFalseDone: mergedPrs only suppresses when the merged PR matches the story and repo (PANT-656)', () => {
  const pan50 = {
    id: 'p50', identifier: 'PAN-50', project_id: 'AURIGA',
    title: 'impl', status: 'done', metadata: { target_repo: 'mdostal/heimdall' },
  };
  const staleOpen = {
    headRefName: 'feat/pan-50-retry', state: 'OPEN',
    _repo: 'mdostal/heimdall', url: 'https://github.com/mdostal/heimdall/pull/7',
  };
  const otherStory = {
    headRefName: 'feat/pan-51-impl', state: 'MERGED', mergedAt: '2026-09-01T00:00:00Z',
    _repo: 'mdostal/heimdall', url: 'https://github.com/mdostal/heimdall/pull/11',
  };
  const otherRepo = {
    headRefName: 'feat/pan-50-impl', state: 'MERGED', mergedAt: '2026-09-01T00:00:00Z',
    _repo: 'mdostal/auriga', url: 'https://github.com/mdostal/auriga/pull/12',
  };
  const notMerged = { ...staleOpen, url: 'https://github.com/mdostal/heimdall/pull/8' };
  const acts = core.detectFalseDone([pan50], [staleOpen], {}, [], [otherStory, otherRepo, notMerged]);
  assert.equal(acts.length, 1);
  assert.equal(acts[0].prUrl, 'https://github.com/mdostal/heimdall/pull/7');
});

test('isHiveCapableAssignee is true only for hive/review lane agent ids', () => {
  assert.ok(core.isHiveCapableAssignee('AB', CFG));  // auriga-build
  assert.ok(core.isHiveCapableAssignee('RV', CFG));  // auriga-review
  assert.ok(!core.isHiveCapableAssignee('A', CFG));  // auriga-dev (codex)
  assert.ok(!core.isHiveCapableAssignee('HC', CFG)); // heimdall-dev-codex
  assert.ok(!core.isHiveCapableAssignee(null, CFG));
});

test('detectZombies reroutes a hive story stuck on a codex lane instead of rerunning it', () => {
  const stale = Date.now() - (60 * 60 * 1000); // 1h old
  const hiveOnCodex = { id: 'z1', identifier: 'PAN-z1', project_id: 'MEM', title: '[m-05-x] y', status: 'in_progress', assignee_id: 'A', description: HIVE_DESCRIPTION, parent_issue_id: 'parent-x' };
  const runs = { 'PAN-z1': [{ status: 'running', started_at: new Date(stale).toISOString() }] };
  const acts = core.detectZombies([hiveOnCodex], runs, CFG, Date.now());
  assert.equal(acts.length, 1);
  assert.equal(acts[0].action, 'assign'); // reroute, NOT rerun
  assert.equal(acts[0].reason, 'hive-on-noncapable-lane');
  // a non-hive story on codex is a normal rerun
  const plainOnCodex = { id: 'z2', identifier: 'PAN-z2', project_id: 'AURIGA', title: 'plain task', status: 'in_progress', assignee_id: 'A', parent_issue_id: 'parent-x' };
  const runs2 = { 'PAN-z2': [{ status: 'running', started_at: new Date(stale).toISOString() }] };
  const a2 = core.detectZombies([plainOnCodex], runs2, CFG, Date.now());
  assert.equal(a2[0].action, 'rerun');
});

test('prIdentityMatchesStory ignores body mentions (branch/title only)', () => {
  const s = { identifier: 'PAN-6659', title: '[p1-router-human-filter] x' };
  // body merely references the ticket -> NOT this PR's identity
  assert.ok(!core.prIdentityMatchesStory({ headRefName: 'feat/other', title: 'unrelated', body: 'builds on PAN-6659' }, s));
  // branch carrying the id IS identity
  assert.ok(core.prIdentityMatchesStory({ headRefName: 'feat/pan-6659-router', title: 'x' }, s));
});

test('detectFalseDone does not demote on a body-only mention or a wrong-repo PR', () => {
  const m01 = { id: 'a', identifier: 'PAN-6439', project_id: 'MEM', title: '[m-01-core-recall-interface] x', status: 'done', metadata: { target_repo: 'mdostal/mnemosyne' } };
  // right key but WRONG repo -> no demote
  assert.equal(core.detectFalseDone([m01], [{ headRefName: 'feat/m-01-thing', state: 'open', _repo: 'mdostal/other' }]).length, 0);
  // body-only mention -> no demote
  assert.equal(core.detectFalseDone([m01], [{ headRefName: 'feat/z', title: 'z', body: 'PAN-6439 referenced', state: 'open', _repo: 'mdostal/mnemosyne' }]).length, 0);
  // right key AND right repo (branch identity) -> demote
  assert.equal(core.detectFalseDone([m01], [{ headRefName: 'feat/m-01-service', state: 'open', _repo: 'mdostal/mnemosyne', url: 'https://github.com/mdostal/mnemosyne/pull/1' }]).length, 1);
});

test('repoFromPrUrl parses owner/repo from a PR url', () => {
  assert.equal(core.repoFromPrUrl({ url: 'https://github.com/mdostal/mnemosyne/pull/1' }), 'mdostal/mnemosyne');
  assert.equal(core.repoFromPrUrl({}), null);
});


test('detectFalseDone never demotes a done story whose OWN recorded PR is merged (generic-key collision guard)', () => {
  // PAN-6952 regression: story keyed "s1" whose OWN PR (logic-loops#1) is MERGED.
  const s1 = {
    id: 's', identifier: 'PAN-6952', project_id: 'LL',
    title: '[s1-project-scaffold] Scaffold TypeScript project with npm dependencies',
    status: 'done', metadata: { pr_url: 'https://github.com/mdostal/logic-loops/pull/1' },
  };
  // an UNRELATED open PR that merely says "S1 ..." in its title -> must NOT demote.
  const unrelated = {
    headRefName: 'agent/fractional-cto/f5876a10',
    title: 'docs: S1 pipeline-contract CBA (DOS-1198/DOS-1206)',
    state: 'open', _repo: 'mdostal/dostal-swarm',
    url: 'https://github.com/mdostal/dostal-swarm/pull/96',
  };
  assert.equal(core.detectFalseDone([s1], [unrelated]).length, 0);
  // own PR merged (absent from open set) -> genuinely done -> no demote.
  assert.equal(core.detectFalseDone([s1], []).length, 0);
  // but if the story's OWN PR is the one still open -> genuine false-done -> demote.
  const ownOpen = {
    headRefName: 'feat/PAN-6952', title: 'PAN-6952: Scaffold', state: 'open',
    _repo: 'mdostal/logic-loops', url: 'https://github.com/mdostal/logic-loops/pull/1',
  };
  const acts = core.detectFalseDone([s1], [ownOpen]);
  assert.equal(acts.length, 1);
  assert.equal(acts[0].action, 'demote-to-in-review');
  assert.equal(acts[0].prUrl, 'https://github.com/mdostal/logic-loops/pull/1');
});

test('detectFalseDone does not demote a seed issue (PANT-567)', () => {
  // top-level, childless -> isSeed() returns true -> no demotion regardless of open PR
  const seed = { id: 'seed1', identifier: 'PANT-X', project_id: 'AURIGA', title: 'top-level planning ticket', status: 'done', parent_issue_id: null };
  const openPr = { headRefName: 'feat/pant-x-planning', state: 'open', url: 'https://github.com/mdostal/auriga/pull/42' };
  const allIssues = [seed]; // no children -> isChildless=true -> isSeed=true
  assert.equal(core.detectFalseDone([seed], [openPr], {}, allIssues).length, 0);
  // a non-seed (has a child) with the same open PR should still be demoted
  const child = { id: 'child1', identifier: 'PANT-X-1', project_id: 'AURIGA', title: 'child task', status: 'todo', parent_issue_id: 'seed1' };
  const allWithChild = [seed, child];
  assert.equal(core.detectFalseDone([seed], [openPr], {}, allWithChild).length, 1);
});

test('ownPrUrl reads metadata.pr_url then a description pr_url line', () => {
  assert.equal(core.ownPrUrl({ metadata: { pr_url: 'https://github.com/o/r/pull/3' } }), 'https://github.com/o/r/pull/3');
  assert.equal(core.ownPrUrl({ description: 'x\npr_url: https://github.com/o/r/pull/4\ny' }), 'https://github.com/o/r/pull/4');
  assert.equal(core.ownPrUrl({}), null);
});

// --- isHandUp / selectAssignments hand-up routing (t015) --------------------

test("isHandUp: true only for the 'hand-up' label, both plain-string and real {name,...} object shapes", () => {
  assert.equal(core.isHandUp({ labels: ['hand-up'] }), true);
  assert.equal(core.isHandUp({ labels: [{ id: 'l1', name: 'hand-up', color: '#fff' }] }), true);
  assert.equal(core.isHandUp({ labels: ['idea'] }), false);
  assert.equal(core.isHandUp({ labels: [] }), false);
  assert.equal(core.isHandUp({}), false);
});

// Uses story() (sets parent_issue_id), not todo(), so these fixtures are
// NOT seed-classified and actually reach chooseAgentForProject -- isSeed()
// is checked before the hand-up branch and would otherwise route an
// unmarked top-level/childless issue to minerva-dev regardless of the
// hand-up label, masking every assertion below.

test('selectAssignments: a hand-up-labeled issue with NO local capacity and a configured parent board lands in picks.handUps, not in picks itself', () => {
  const issue = { ...story('hu1', 'AURIGA', 1, 'epic1'), labels: ['hand-up'] };
  // Saturate AURIGA's sole lane agent (auriga-dev, maxInflight 3) so
  // chooseAgentForProject returns null -- no normal local route exists.
  const inflight = { 'auriga-dev': 3 };
  const picks = core.selectAssignments([issue], CFG, inflight, {
    parentBoardConfig: { baseUrl: 'http://core-api:3012', projectId: 'parent-proj' },
  });
  assert.equal(picks.length, 0, 'must NOT be dispatched to a local agent');
  assert.deepEqual(picks.handUps, [{ identifier: 'hu1', issueId: 'hu1', reason: 'no-local-route' }]);
});

test('selectAssignments: a hand-up-labeled issue that HAS a working local route dispatches normally -- the label never preempts a resolvable dispatch', () => {
  const issue = { ...story('hu2', 'AURIGA', 1, 'epic1'), labels: ['hand-up'] };
  const picks = core.selectAssignments([issue], CFG, {}, {
    parentBoardConfig: { baseUrl: 'http://core-api:3012', projectId: 'parent-proj' },
  });
  assert.equal(picks.length, 1);
  assert.equal(picks[0].agent, 'auriga-dev');
  assert.deepEqual(picks.handUps, []);
});

test('selectAssignments: a hand-up-labeled issue with NO local capacity and NO configured parent board produces zero handUps -- falls through unchanged to the existing human-todo path', () => {
  const issue = { ...story('hu3', 'AURIGA', 1, 'epic1'), labels: ['hand-up'] };
  const inflight = { 'auriga-dev': 3 };
  const picks = core.selectAssignments([issue], CFG, inflight, {});
  assert.equal(picks.length, 0);
  assert.deepEqual(picks.handUps, []);
});

test('selectAssignments: a NON-hand-up-labeled issue with no local capacity produces zero handUps regardless of parentBoardConfig', () => {
  const issue = story('hu4', 'AURIGA', 1, 'epic1');
  const inflight = { 'auriga-dev': 3 };
  const picks = core.selectAssignments([issue], CFG, inflight, {
    parentBoardConfig: { baseUrl: 'http://core-api:3012', projectId: 'parent-proj' },
  });
  assert.equal(picks.length, 0);
  assert.deepEqual(picks.handUps, []);
});

// ============================================================================
// detectChangesRequested — changes_requested -> todo (review loop-back)
// ============================================================================

const cr = (id, num, assigneeId = 'RV', title = 'work') => ({
  id, identifier: id, project_id: 'PCORE', number: num,
  status: 'changes_requested', assignee_id: assigneeId, title,
  parent_issue_id: 'PCORE-EPIC', labels: [],
});

test('detectChangesRequested: a changes_requested issue returns a changeback-to-todo action', () => {
  const issue = cr('PAN-50', 50);
  const actions = core.detectChangesRequested([issue]);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].identifier, 'PAN-50');
  assert.equal(actions[0].action, 'changeback-to-todo');
});

test('detectChangesRequested: multiple changes_requested issues all get changeback actions', () => {
  const issues = [cr('PAN-51', 51), cr('PAN-52', 52)];
  const actions = core.detectChangesRequested(issues);
  assert.equal(actions.length, 2);
  assert.deepEqual(actions.map((a) => a.identifier), ['PAN-51', 'PAN-52']);
});

test('detectChangesRequested: smoke/scratch issues are skipped', () => {
  const smokeIssue = cr('PAN-53', 53, 'RV', 'SMOKE: dispatch probe');
  const realIssue = cr('PAN-54', 54);
  const actions = core.detectChangesRequested([smokeIssue, realIssue]);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].identifier, 'PAN-54');
});

test('detectChangesRequested: empty input returns empty array', () => {
  assert.deepEqual(core.detectChangesRequested([]), []);
});

test('detectChangesRequested: seed issues (idea label) in changes_requested are skipped', () => {
  const seedIssue = { ...cr('PAN-55', 55), labels: [{ id: 'l1', name: 'idea' }], parent_issue_id: null };
  const actions = core.detectChangesRequested([seedIssue], {}, [seedIssue]);
  assert.deepEqual(actions, []);
});

// ============================================================================
// PANT-456: chooseAgentForIssue — tree-path routing restored
// ============================================================================

const TREE_CFG = {
  ...CFG,
  TREE_AGENT_ATTACHMENTS: {
    'firefly-events/events/api': ['consus-dev'],
    'firefly-events/events': ['heimdall-dev'],
  },
};

test('chooseAgentForIssue: issue with matching tree_path routes to the attached agent — PANT-456', () => {
  const issue = { ...story('t1', 'AURIGA', 1, 'EPIC1'), tree_path: 'firefly-events/events/api' };
  const empty = { perAgent: {}, perRuntime: {} };
  const agent = core.chooseAgentForIssue(issue, TREE_CFG, {}, {}, empty);
  assert.equal(agent, 'consus-dev', 'tree-path match must win over PROJECT_LANE');
});

test('chooseAgentForIssue: ancestor path matches when exact path has no attachment — PANT-456', () => {
  const issue = { ...story('t2', 'AURIGA', 1, 'EPIC1'), tree_path: 'firefly-events/events/api/v2' };
  const empty = { perAgent: {}, perRuntime: {} };
  const agent = core.chooseAgentForIssue(issue, TREE_CFG, {}, {}, empty);
  assert.equal(agent, 'consus-dev', 'most-specific ancestor attachment must be used');
});

test('chooseAgentForIssue: no tree_path falls back to PROJECT_LANE — PANT-456', () => {
  const issue = story('t3', 'AURIGA', 1, 'EPIC1');
  const empty = { perAgent: {}, perRuntime: {} };
  const agent = core.chooseAgentForIssue(issue, TREE_CFG, {}, {}, empty);
  assert.equal(agent, 'auriga-dev', 'no tree_path -> falls back to PROJECT_LANE');
});

test('chooseAgentForIssue: tree_path with no matching attachment falls back to PROJECT_LANE — PANT-456', () => {
  const issue = { ...story('t4', 'AURIGA', 1, 'EPIC1'), tree_path: 'unrelated/path' };
  const empty = { perAgent: {}, perRuntime: {} };
  const agent = core.chooseAgentForIssue(issue, TREE_CFG, {}, {}, empty);
  assert.equal(agent, 'auriga-dev', 'unmatched tree_path -> falls back to PROJECT_LANE');
});

test('chooseAgentForIssue: tree-path agent at capacity tries ancestor attachment, then falls back to PROJECT_LANE — PANT-456', () => {
  // firefly-events/events/api -> consus-dev; ancestor firefly-events/events -> heimdall-dev.
  // Exhaust both to confirm PROJECT_LANE fallback fires only when ALL tree-path agents are at capacity.
  const issue = { ...story('t5', 'AURIGA', 1, 'EPIC1'), tree_path: 'firefly-events/events/api' };
  const empty = { perAgent: {}, perRuntime: {} };
  const inflightFull = { 'consus-dev': 2, 'heimdall-dev': 3 }; // both at maxInflight
  const rtFull = { claude: 2, opencode: 3 };
  const agent = core.chooseAgentForIssue(issue, TREE_CFG, inflightFull, rtFull, empty);
  assert.equal(agent, 'auriga-dev', 'all tree-path agents at capacity -> falls back to PROJECT_LANE');
});

test('chooseAgentForIssue: tree-path agent on blocked runtime falls back to ancestor, then PROJECT_LANE — PANT-456', () => {
  // Block both claude (consus-dev) and opencode (heimdall-dev) to force PROJECT_LANE fallback.
  const issue = { ...story('t6', 'AURIGA', 1, 'EPIC1'), tree_path: 'firefly-events/events/api' };
  const empty = { perAgent: {}, perRuntime: {} };
  const agent = core.chooseAgentForIssue(issue, TREE_CFG, {}, {}, empty, new Set(['claude', 'opencode']));
  assert.equal(agent, 'auriga-dev', 'all tree-path agent runtimes blocked -> falls back to PROJECT_LANE');
});

test('chooseAgentForIssue: hive story bypasses tree-path routing, routes to HIVE_LANE — PANT-456', () => {
  // Even with a tree_path that matches an attachment, hive stories must always go to HIVE_LANE
  const issue = { ...story('t7', 'AURIGA', 1, 'EPIC1'), tree_path: 'firefly-events/events/api', description: HIVE_DESCRIPTION };
  const empty = { perAgent: {}, perRuntime: {} };
  const agent = core.chooseAgentForIssue(issue, TREE_CFG, {}, {}, empty);
  assert.ok(CFG.HIVE_LANE.includes(agent), `hive story must route to HIVE_LANE, got ${agent}`);
});

test('selectAssignments: issue with matching tree_path routes to attached agent, not PROJECT_LANE — PANT-456', () => {
  const issue = { ...story('ta1', 'AURIGA', 1, 'EPIC1'), tree_path: 'firefly-events/events/api' };
  const picks = core.selectAssignments([issue], TREE_CFG, {}, {});
  assert.equal(picks.length, 1);
  assert.equal(picks[0].agent, 'consus-dev', 'selectAssignments must use tree-path routing when configured');
});

test('selectAssignments: issue without tree_path still routes to PROJECT_LANE after tree-path fix — PANT-456 regression', () => {
  const issues = [story('c1', 'CONSUS', 1, 'EPIC1'), story('a1', 'AURIGA', 2, 'EPIC1')];
  const picks = core.selectAssignments(issues, TREE_CFG, {}, {});
  const byId = Object.fromEntries(picks.map((p) => [p.identifier, p.agent]));
  assert.equal(byId['c1'], 'consus-dev');
  assert.equal(byId['a1'], 'auriga-dev');
});

// PANT-472: the per-cycle cap must fall through within the tree-path lane too.
const TREE_MULTI_CFG = { ...CFG, TREE_AGENT_ATTACHMENTS: { 'firefly-events/venues': ['consus-dev', 'heimdall-dev'] } };

test('chooseAgentForIssue: first tree-attached agent at perAgentCycle cap -> second tree agent picked (PANT-472)', () => {
  const issue = { ...story('tc1', 'AURIGA', 1, 'EPIC1'), tree_path: 'firefly-events/venues' };
  const projected = { perAgent: {}, perRuntime: {}, perAgentCycle: { 'consus-dev': 2 } };
  const agent = core.chooseAgentForIssue(issue, TREE_MULTI_CFG, {}, {}, projected, new Set(), 2);
  assert.equal(agent, 'heimdall-dev');
});

test('selectAssignments: tree-path lane falls back to second attached agent when first is at cap (PANT-472)', () => {
  const issue = { ...story('tc2', 'AURIGA', 1, 'EPIC1'), tree_path: 'firefly-events/venues' };
  const picks = core.selectAssignments([issue], TREE_MULTI_CFG, {}, {
    priorAgentCycleAssigns: { 'consus-dev': CFG.CAPS.perCyclePerAgent },
  });
  assert.equal(picks.length, 1, 'issue must not be silently skipped');
  assert.equal(picks[0].agent, 'heimdall-dev');
});

// ---- PANT-660: isHiveStory label check must handle object labels (API shape) ----

test('isHiveStory: detects hive labels when labels are API objects with .name, not plain strings — PANT-660', () => {
  // Before fix: String({name:'build'}) === '[object Object]', not in HIVE_LABELS -> always false.
  // After fix: (l && l.name) || '' is used, so object labels work.
  assert.ok(core.isHiveStory({ labels: [{ id: 1, name: 'build', color: 'green' }] }),
    'object label with name:"build" must match HIVE_LABELS');
  assert.ok(core.isHiveStory({ labels: [{ id: 2, name: 'implementation', color: 'blue' }] }),
    'object label with name:"implementation" must match');
  assert.ok(core.isHiveStory({ labels: [{ id: 3, name: 'classic-methodology' }] }),
    'object label with name:"classic-methodology" must match');
  assert.ok(!core.isHiveStory({ labels: [{ id: 4, name: 'bug' }] }),
    'object label with name:"bug" must NOT match HIVE_LABELS');
  assert.ok(!core.isHiveStory({ labels: [{ id: 5, name: 'feature' }] }),
    'object label with name:"feature" must NOT match HIVE_LABELS');
});

// ---- PANT-1117: identifier deps, foundations first, dependency-park re-queue ----
test('descIdentifierDeps parses Depends on / Depends-on / Blocked by identifier lines', () => {
  const desc = [
    'Intro mentions FFE-1 but not as a dependency.',
    'Depends on: FFE-86',
    '**Depends-on:** FFE-87, [FFE-88](mention://issue/abc)',
    '- blocked by: PANT-12 PANT-13',
    'depends_on: [m-01-core]',
  ].join('\n');
  assert.deepEqual(core.descIdentifierDeps({ description: desc }), ['FFE-86', 'FFE-87', 'FFE-88', 'PANT-12', 'PANT-13']);
  assert.deepEqual(core.descIdentifierDeps({ description: 'depends_on: [m-01-core, cm-07-e2e]' }), [], 'lowercase slugs are not identifiers');
  assert.deepEqual(core.descIdentifierDeps({}), []);
});

test('identifier deps resolve across parents and gate allDepsSatisfied', () => {
  const foundation = { id: 'u86', identifier: 'FFE-86', status: 'in_progress', parent_issue_id: 'EPIC-A', project_id: 'FLAYR' };
  const dependent = { id: 'u90', identifier: 'FFE-90', status: 'todo', parent_issue_id: 'EPIC-B', project_id: 'FLAYR', description: 'Depends on: FFE-86' };
  const all = [foundation, dependent];
  const statusById = new Map(all.map((i) => [i.id, i.status]));
  assert.equal(core.hasDeclaredDeps(dependent), true);
  assert.equal(core.allDepsSatisfied(dependent, statusById, all), false, 'cross-parent dep in progress blocks');
  const done = [{ ...foundation, status: 'done' }, dependent];
  assert.equal(core.allDepsSatisfied(dependent, new Map(done.map((i) => [i.id, i.status])), done), true);
  assert.equal(core.allDepsSatisfied({ ...dependent, description: 'Depends on: ZZZ-1' }, statusById, all), true, 'unseen identifier does not block');
  assert.deepEqual([...core.dependedOnIds(all)], ['u86']);
});

test('selectAssignments: foundation first, unmet identifier dependents held back — PANT-1117', () => {
  const issues = [
    { ...story('u1', 'AURIGA', 1, 'EPIC1'), identifier: 'AUR-1' },
    { ...story('u90', 'AURIGA', 90, 'EPIC2'), identifier: 'AUR-90', description: 'Depends on: AUR-100' },
    { ...story('u100', 'AURIGA', 100, 'EPIC3'), identifier: 'AUR-100' },
  ];
  const picks = core.selectAssignments(issues, CFG, {}, {});
  assert.deepEqual(picks.map((p) => p.identifier), ['AUR-100', 'AUR-1']);
});

test('isAgentParked: a dependency: blocked_reason is not a human park — PANT-1117', () => {
  assert.equal(core.isAgentParked({ status: 'blocked', metadata: { blocked_reason: 'dependency:FFE-86' } }), false);
  assert.equal(core.isAgentParked({ status: 'blocked', metadata: { blocked_reason: 'needs-operator: pick a vendor' } }), true);
  assert.deepEqual(core.dependencyParkIds({ metadata: { blocked_reason: 'dependency: FFE-86, FFE-87 u-123' } }), ['FFE-86', 'FFE-87', 'u-123']);
  assert.equal(core.dependencyParkIds({ metadata: { blocked_reason: 'needs-operator: x' } }), null);
});

test('detectUnblocks: dependency-parked story with prior runs is re-queued once deps are terminal — PANT-1117', () => {
  const dep = { id: 'u86', identifier: 'FFE-86', status: 'done', project_id: 'PCORE' };
  const b = { id: 'u90', identifier: 'FFE-90', project_id: 'PCORE', status: 'blocked', title: 'work', parent_issue_id: 'EPIC', metadata: { blocked_reason: 'dependency:FFE-86' } };
  const all = [dep, b];
  const statusById = new Map(all.map((i) => [i.id, i.status]));
  const acts = core.detectUnblocks([b], statusById, all, {}, () => [{ id: 'r1', status: 'completed' }]);
  assert.equal(acts.length, 1);
  assert.equal(acts[0].action, 'unblock-to-todo');
  assert.equal(acts[0].clearBlockedReason, true);

  const pending = [{ ...dep, status: 'in_review' }, b];
  assert.equal(core.detectUnblocks([b], new Map(pending.map((i) => [i.id, i.status])), pending, {}, () => [{ id: 'r1' }]).length, 0, 'unmet dep keeps it blocked');

  const humanPark = { ...b, metadata: { blocked_reason: 'needs-operator: x' }, description: 'Depends on: FFE-86' };
  assert.equal(core.detectUnblocks([humanPark], statusById, [dep, humanPark], {}, () => []).length, 0, 'non-dependency reasons stay parked');

  const descOnly = { ...b, metadata: {}, description: 'Depends on: FFE-86' };
  assert.equal(core.detectUnblocks([descOnly], statusById, [dep, descOnly], {}, () => [{ id: 'r1' }]).length, 0, 'zero-runs guard still applies without a dependency: park');
  assert.equal(core.detectUnblocks([descOnly], statusById, [dep, descOnly], {}, () => []).length, 1);
});

// PANT-1174 / auriga#270: FFE-103 was filed flat (top-level, childless -> heuristic
// seed) and parked on `dependency:FFE-104`. FFE-104 reached done but the seed guard
// fired before the dependency legs, so FFE-103 never left blocked.
test('detectUnblocks: dependency-parked top-level childless story is re-queued once deps are terminal — PANT-1174', () => {
  const dep = { id: 'u104', identifier: 'FFE-104', status: 'done', project_id: 'PCORE' };
  const b = { id: 'u103', identifier: 'FFE-103', project_id: 'PCORE', status: 'blocked', title: 'voice v2 story', parent_issue_id: null, metadata: { blocked_reason: 'dependency:FFE-104' } };
  const all = [dep, b];
  assert.equal(core.isSeedForTenant(b, all, {}), true, 'precondition: heuristic seed');
  const statusById = new Map(all.map((i) => [i.id, i.status]));
  const acts = core.detectUnblocks([b], statusById, all, {}, () => [{ id: 'r1', status: 'completed' }]);
  assert.equal(acts.length, 1);
  assert.equal(acts[0].identifier, 'FFE-103');
  assert.equal(acts[0].action, 'unblock-to-todo');
  assert.equal(acts[0].clearBlockedReason, true);

  // Several ids, all terminal (done + cancelled) -> re-queued; one still open -> stays blocked.
  const d2 = { id: 'u105', identifier: 'FFE-105', status: 'cancelled', project_id: 'PCORE' };
  const multi = { ...b, metadata: { blocked_reason: 'dependency:FFE-104,FFE-105' } };
  const all2 = [dep, d2, multi];
  assert.equal(core.detectUnblocks([multi], new Map(all2.map((i) => [i.id, i.status])), all2, {}, () => []).length, 1);
  const open = [dep, { ...d2, status: 'in_progress' }, multi];
  assert.equal(core.detectUnblocks([multi], new Map(open.map((i) => [i.id, i.status])), open, {}, () => []).length, 0, 'unmet dep keeps it blocked');

  // A seed without a dependency park keeps the PANT-669 guard.
  const descOnly = { ...b, metadata: {}, description: 'Depends on: FFE-104' };
  assert.equal(core.detectUnblocks([descOnly], statusById, [dep, descOnly], {}, () => []).length, 0, 'non-dependency-park seed stays blocked');
});

test('routing waits on native blockers even when the blocker is outside the scan', () => {
  const waiting = {
    ...story('waiting', 'AURIGA', 1, 'epicX'),
    blocked_by: [{ identifier: 'OTHER-1', status: 'in_review' }],
  };
  assert.deepEqual(core.selectAssignments([waiting], CFG, {}, {}).map((p) => p.identifier), []);

  for (const status of ['done', 'cancelled']) {
    waiting.blocked_by[0].status = status;
    assert.deepEqual(core.selectAssignments([waiting], CFG, {}, {}).map((p) => p.identifier), ['waiting']);
  }
});
