import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ticketHosts,
  teamsRoutingRefusal,
  chooseAgentForIssue,
  selectAssignments,
} from '../lib/core.mjs';

function makeCfg(overrides = {}) {
  return {
    AGENTS: {
      'founder-dragon': { id: 'a-fd', runtime: 'rt-dragon', maxInflight: 2, available: true },
      'founder-hive': { id: 'a-fh', runtime: 'rt-hive', maxInflight: 2, available: true },
      'don-box-claude': { id: 'a-db', runtime: 'rt-don', maxInflight: 2, available: true },
    },
    RUNTIME_CAP: { 'rt-dragon': 4, 'rt-hive': 4, 'rt-don': 4 },
    PROJECT_IDS: ['proj-flayr'],
    PROJECT_NAMES: { 'proj-flayr': 'flayr' },
    PROJECT_LANE: {
      'proj-flayr': ['founder-dragon', 'don-box-claude', 'founder-hive'],
    },
    DEFAULT_LANE: ['founder-dragon', 'don-box-claude', 'founder-hive'],
    HIVE_LANE: ['founder-hive', 'don-box-claude'],
    CAPS: { perCycleTotal: 5, perCyclePerAgent: 2 },
    SKIP_STATUSES: new Set(),
    SKIP_TITLE_PATTERNS: [],
    PRIORITY_RANK: { urgent: 0, high: 1, medium: 2, low: 3 },
    TEAMS: {
      flayr: { members: ['founder', 'don'] },
      pantheon: { members: ['founder'] },
    },
    TEAM: 'flayr',
    HOST_CAPABILITIES: {
      'founder-dragon': {
        hosts: ['dragon'],
        operator: 'founder',
        machine: 'dragon',
        lane: { id: 'founder-max', owner: 'founder', provider: 'anthropic', tier: 'max', client: 'claude', end_date: '2999-01-01' },
        teams: ['flayr', 'pantheon'],
        projects: [],
        paused: false,
      },
      'founder-hive': {
        hosts: ['hive'],
        operator: 'founder',
        machine: 'hive',
        lane: { id: 'founder-codex', owner: 'founder', provider: 'openai', tier: 'pro', client: 'codex', end_date: '2999-01-01' },
        teams: ['flayr', 'pantheon'],
        projects: [],
        paused: false,
      },
      'don-box-claude': {
        hosts: ['don-box'],
        operator: 'don',
        machine: 'don-box',
        lane: { id: 'don-max', owner: 'don', provider: 'anthropic', tier: 'max', client: 'claude', end_date: '2999-01-01' },
        teams: ['flayr'],
        projects: ['proj-flayr'],
        paused: false,
      },
    },
    ...overrides,
  };
}

describe('teams-routing (PANT-2422)', () => {
  it('extracts required hosts from labels and title prefixes', () => {
    assert.deepEqual([...ticketHosts({ title: '[Mac session] release' })], ['mac']);
    assert.deepEqual([...ticketHosts({ title: '[dragon host] cleanup' })], ['dragon']);
    assert.deepEqual([...ticketHosts({ title: 'x', labels: ['host:Don-Box', 'bug'] })], ['don-box']);
  });

  it('enforces team membership, operator opt-in, project opt-in, paused state, and lane invariants', () => {
    const cfg = makeCfg();
    const pantheonIssue = { id: 'i-1', title: 'core fix', labels: ['team:pantheon'], project_id: 'proj-flayr' };
    assert.equal(teamsRoutingRefusal('founder-dragon', pantheonIssue, cfg), null);
    assert.equal(teamsRoutingRefusal('don-box-claude', pantheonIssue, cfg), 'team_not_member');

    // Add don to pantheon members, but machine still not opted in
    cfg.TEAMS.pantheon.members.push('don');
    assert.equal(teamsRoutingRefusal('don-box-claude', pantheonIssue, cfg), 'team_not_opted_in');

    // Project restriction
    const otherProj = { id: 'i-2', title: 'other', labels: ['team:flayr'], project_id: 'proj-other' };
    assert.equal(teamsRoutingRefusal('don-box-claude', otherProj, cfg), 'project_not_opted_in');

    // Paused machine
    cfg.HOST_CAPABILITIES['don-box-claude'].paused = true;
    const flayrIssue = { id: 'i-3', title: 'ok', labels: ['team:flayr'], project_id: 'proj-flayr' };
    assert.equal(teamsRoutingRefusal('don-box-claude', flayrIssue, cfg), 'machine_paused');

    // Expired lane & lane owner mismatch
    cfg.HOST_CAPABILITIES['don-box-claude'].paused = false;
    cfg.HOST_CAPABILITIES['don-box-claude'].lane.end_date = '2020-01-01';
    assert.equal(teamsRoutingRefusal('don-box-claude', flayrIssue, cfg, { today: '2026-12-13' }), 'lane_expired');

    cfg.HOST_CAPABILITIES['don-box-claude'].lane.end_date = '2999-01-01';
    cfg.HOST_CAPABILITIES['don-box-claude'].lane.owner = 'founder';
    assert.equal(teamsRoutingRefusal('don-box-claude', flayrIssue, cfg), 'lane_invariant_violation');
  });

  it('routes host-tagged and operator-tagged tickets strictly to matching workers', () => {
    const cfg = makeCfg();
    const projected = { perAgent: {}, perRuntime: {}, perAgentCycle: {} };
    const trace = {};

    const donHostIssue = { id: 'i-10', title: 'box task', labels: ['host:don-box'], project_id: 'proj-flayr' };
    const chosen1 = chooseAgentForIssue(donHostIssue, cfg, {}, {}, projected, new Set(), Infinity, trace);
    assert.equal(chosen1, 'don-box-claude');

    const donOpIssue = { id: 'i-11', title: 'assigned to don', labels: ['operator:don'], project_id: 'proj-flayr' };
    const chosen2 = chooseAgentForIssue(donOpIssue, cfg, {}, {}, projected, new Set(), Infinity, trace);
    assert.equal(chosen2, 'don-box-claude');
  });

  it('prevents cross-operator fallback when an operator lane is rate-limited, while allowing same-operator failover', () => {
    const cfg = makeCfg();
    const projected = { perAgent: {}, perRuntime: {}, perAgentCycle: {} };

    // Ticket previously assigned to Don's worker; Don's runtime is rate-limited (blocked)
    const donTicket = {
      id: 'i-20',
      identifier: 'FFE-20',
      title: 'don task',
      status: 'todo',
      project_id: 'proj-flayr',
      parent_issue_id: 'epic-1',
      metadata: { router_assignment_agent: 'don-box-claude' },
    };
    const trace = {};
    const chosenCross = chooseAgentForIssue(donTicket, cfg, {}, {}, projected, new Set(['rt-don']), Infinity, trace);
    assert.equal(chosenCross, null);
    assert.equal(
      trace.candidates.find((c) => c.agent === 'founder-dragon')?.skip,
      'cross_operator_fallback_blocked',
    );
    assert.equal(
      trace.candidates.find((c) => c.agent === 'founder-hive')?.skip,
      'cross_operator_fallback_blocked',
    );

    // Ticket previously assigned to founder-dragon; rt-dragon is rate-limited -> founder-hive CAN take it
    const founderTicket = {
      id: 'i-21',
      identifier: 'FFE-21',
      title: 'founder task',
      status: 'todo',
      project_id: 'proj-flayr',
      parent_issue_id: 'epic-1',
      metadata: { router_assignment_agent: 'founder-dragon' },
    };
    const chosenSame = chooseAgentForIssue(founderTicket, cfg, {}, {}, projected, new Set(['rt-dragon']), Infinity, trace);
    assert.equal(chosenSame, 'founder-hive');
  });

  it('selectAssignments respects multi-operator boundaries end-to-end', () => {
    const cfg = makeCfg();
    const issues = [
      { id: 'epic-1', identifier: 'FFE-1', title: 'Epic', status: 'in_progress', project_id: 'proj-flayr' },
      { id: 'i-30', identifier: 'FFE-30', title: 'Don work', status: 'todo', project_id: 'proj-flayr', parent_issue_id: 'epic-1', labels: ['operator:don'] },
      { id: 'i-31', identifier: 'FFE-31', title: 'Blocked cross-op', status: 'todo', project_id: 'proj-flayr', parent_issue_id: 'epic-1', metadata: { router_assignment_agent: 'don-box-claude' } },
      { id: 'i-32', identifier: 'FFE-32', title: 'Pantheon work', status: 'todo', project_id: 'proj-flayr', parent_issue_id: 'epic-1', labels: ['team:pantheon'] },
    ];
    // Don's runtime is blocked: i-30 and i-31 must NOT be dispatched to founder; i-32 goes to founder-dragon
    const picks = selectAssignments(issues, cfg, {}, { blockedRuntimes: new Set(['rt-don']) });
    assert.deepEqual(
      picks.map((p) => [p.identifier, p.agent]),
      [['FFE-32', 'founder-dragon']],
    );
  });
});
