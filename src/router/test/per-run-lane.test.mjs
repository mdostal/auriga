// PANT-4768: Pantheon's runtime picks a Claude run's credential per run: the
// subscription first, then the API lanes. An agent on such a lane is out only when
// the whole chain is, and one run's limit says nothing about the next run.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from '../lib/core.mjs';
import { validFallbackLanes, readDerivedLaneMap, withDerivedAgentLanes } from '../lib/lane-map.mjs';
import { observedLaneLimits, withLaneState } from '../lib/lane-state.mjs';

const MIN = 60_000;
const NOW = Date.parse('2026-12-31T12:00:00Z');
const SUB = 'claude@ffevents';
const API = ['claude-api@ffevents', 'claude-api@me.mdostal'];
const FALLBACKS = { [SUB]: API };
const base = {
  AGENTS: { c: { id: 'C', runtime: 'claude', maxInflight: 2 }, x: { id: 'X', runtime: 'codex', maxInflight: 2 } },
  AGENT_LANES: { C: SUB, X: 'codex' }, LANE_FALLBACKS: FALLBACKS,
  REVIEW_LANE: [], HIVE_LANE: [], PROJECT_NAMES: { P: 'Proj' }, PROJECT_LANE: { P: ['c'] }, RUNTIME_CAP: {},
  CAPS: { zombieMaxAttempts: 3, zombieStaleMs: 30 * MIN, redispatchCooldownMs: 15 * MIN, assignedIdleStaleMs: 10 * MIN },
};
const lane = (lane_id, up, extra = {}) => ({ lane_id, status: up ? 'up' : 'out_of_credit', effective_enabled: up, ...extra });
const state = (lanes, extra = {}) => ({ lanes, error: null, ...extra });
const usedUp = lane(SUB, false, { reason: 'quota_exceeded', reset_at: '2027-01-01T19:00:00Z' });

test('subscription used up, an API lane up: the agent stays available', () => {
  const c = withLaneState(base, state([usedUp, lane(API[0], true), lane(API[1], false)]), NOW).AGENTS.c;
  assert.equal(c.available, true);
  assert.equal(c.perRunLane, true);
  assert.equal(c.laneId, SUB);
});

test('an API lane out of credit is skipped for the next; all out takes the agent out and names every lane', () => {
  const next = withLaneState(base, state([usedUp, lane(API[0], false), lane(API[1], true)]), NOW).AGENTS.c;
  assert.equal(next.available, true);
  const c = withLaneState(base, state([usedUp, lane(API[0], false, { reason: 'billing_error' }), lane(API[1], false)]), NOW).AGENTS.c;
  assert.equal(c.available, false);
  assert.ok(core.laneUnavailable(c));
  assert.equal(c.availabilityReason, `heimdall:${SUB}:quota_exceeded; ${API[0]}:billing_error; ${API[1]}:out_of_credit`);
});

test('back on the subscription: available with every API lane out', () => {
  const c = withLaneState(base, state([lane(SUB, true), lane(API[0], false), lane(API[1], false)]), NOW).AGENTS.c;
  assert.equal(c.available, true);
});

test('a fallback Heimdall does not list cannot serve, and lanes without fallbacks behave as before', () => {
  assert.equal(withLaneState(base, state([usedUp]), NOW).AGENTS.c.available, false);
  const x = withLaneState(base, state([lane('codex', false), lane(API[0], true)]), NOW).AGENTS.x;
  assert.equal(x.available, false);
  assert.equal(x.perRunLane, false);
});

test('through a Heimdall outage a passed reset on any lane of the chain lets the agent back in', () => {
  const cached = [usedUp, lane(API[0], false), lane(API[1], false)];
  const at = (now) => withLaneState(base, state(cached, { error: 'refused', ageMs: MIN }), now).AGENTS.c.available;
  assert.equal(at(NOW), false);
  assert.equal(at(Date.parse('2027-01-01T19:00:01Z')), true);
});

const WEEKLY = "You've hit your weekly limit · resets Jan 1, 7pm (UTC)";
const failed = (agentId, at) => ({
  agent_id: agentId, status: 'failed', error: WEEKLY, failure_reason: 'agent_error.unknown',
  created_at: new Date(at - 1000).toISOString(), started_at: new Date(at - 1000).toISOString(), completed_at: new Date(at).toISOString(),
});

test('a limit seen on a per-run agent limits no lane, and a stored one from before is dropped', () => {
  const cfg = withLaneState(base, state([lane(SUB, true)]), NOW);
  const prior = [{ laneId: SUB, untilMs: NOW + 1000 * MIN, failedMs: NOW - 60 * MIN }];
  const limits = observedLaneLimits([['A-1', [failed('C', NOW - MIN)]], ['A-2', [failed('X', NOW - MIN)]]], cfg, NOW, 15 * MIN, prior);
  assert.deepEqual([...limits.keys()], ['codex']);
});

test('a ticket whose run hit the limit waits out the cooldown, not the week', () => {
  const cfg = withLaneState(base, state([usedUp, lane(API[0], true)]), NOW);
  const todo = (id, agent) => ({
    id: `id-${id}`, identifier: id, status: 'todo', assignee_id: agent, project_id: 'P', labels: ['not-a-seed'], metadata: {},
    title: id, description: '', created_at: new Date(NOW - 600 * MIN).toISOString(), updated_at: new Date(NOW - 600 * MIN).toISOString(),
  });
  const idle = (agent, ageMin) => core.detectAssignedIdle(
    [todo('A-1', agent)], { 'A-1': [failed(agent, NOW - ageMin * MIN)] }, cfg, core.agentIdSet(cfg.AGENTS), NOW).length;
  assert.equal(idle('C', 11), 0, 'inside the cooldown');
  assert.equal(idle('C', 16), 1, 'after it');
  assert.equal(idle('X', 16), 0, 'a lane without fallbacks waits for the reset');
});

test('the lane map report supplies the fallbacks; malformed ones are dropped, config wins', async () => {
  const body = { generatedAt: 'x', agents: { C: SUB }, fallbackLanes: { [SUB]: API, bad: 'x', self: ['self', 3] } };
  const snap = await readDerivedLaneMap({ fetchImpl: async () => ({ ok: true, json: async () => body }) });
  assert.deepEqual(snap.fallbackLanes, FALLBACKS);
  assert.deepEqual(withDerivedAgentLanes({ AGENT_LANES: {} }, snap).LANE_FALLBACKS, FALLBACKS);
  assert.deepEqual(withDerivedAgentLanes({ LANE_FALLBACKS: { [SUB]: ['only'] } }, snap).LANE_FALLBACKS, { [SUB]: ['only'] });
  for (const bad of [undefined, null, [], 'x']) assert.deepEqual(validFallbackLanes(bad), {});
  // A core-api from before this change sends no fallbacks.
  const old = await readDerivedLaneMap({ fetchImpl: async () => ({ ok: true, json: async () => ({ generatedAt: 'x', agents: {} }) }) });
  assert.deepEqual(old.fallbackLanes, {});
});
