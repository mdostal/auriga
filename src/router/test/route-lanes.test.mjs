// PANT-4626 (auriga#281): agent <-> Heimdall lane helpers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { laneForAgent, agentsForLane, candidateLanes } from '../lib/route-lanes.mjs';
import { withLaneState } from '../lib/lane-state.mjs';

const CFG = {
  AGENTS: {
    opus: { id: 'id-opus', heimdall_lane: 'claude-opus' },
    sonnet: { id: 'id-sonnet' },
    codex: { id: 'id-codex' },
    pinned: { id: 'id-pinned', heimdall_lane: 'claude-fable' },
    loose: { id: 'id-loose' },
    blank: { id: 'id-blank', heimdall_lane: '  ' },
  },
  AGENT_LANES: { sonnet: 'claude-sonnet', 'id-codex': 'codex-std', pinned: 'claude-sonnet' },
};

test('laneForAgent: heimdall_lane, then AGENT_LANES by name, then by agent id, else null', () => {
  assert.equal(laneForAgent('opus', CFG), 'claude-opus');
  assert.equal(laneForAgent('sonnet', CFG), 'claude-sonnet');
  assert.equal(laneForAgent('codex', CFG), 'codex-std');
  assert.equal(laneForAgent('pinned', CFG), 'claude-fable', 'explicit heimdall_lane beats the map');
  assert.equal(laneForAgent('loose', CFG), null);
  assert.equal(laneForAgent('blank', CFG), null, 'a blank heimdall_lane is no lane');
  assert.equal(laneForAgent('nobody', CFG), null);
  assert.equal(laneForAgent('opus', {}), null);
});

test('laneForAgent agrees with withLaneState, which honors heimdall_lane too', () => {
  const lit = withLaneState(CFG, { lanes: [] });
  for (const name of Object.keys(CFG.AGENTS)) {
    assert.equal(laneForAgent(name, lit), laneForAgent(name, CFG), name);
  }
  assert.equal(lit.AGENTS.pinned.laneId, 'claude-fable');
  assert.equal(lit.AGENTS.loose.laneId, null);
});

test('agentsForLane keeps candidate order and only that lane\'s agents', () => {
  const all = ['codex', 'opus', 'sonnet', 'pinned', 'loose'];
  assert.deepEqual(agentsForLane('claude-opus', all, CFG), ['opus']);
  assert.deepEqual(agentsForLane('codex-std', all, CFG), ['codex']);
  assert.deepEqual(agentsForLane('claude-sonnet', all, CFG), ['sonnet']);
  assert.deepEqual(agentsForLane('nowhere', all, CFG), []);
  assert.deepEqual(agentsForLane(null, all, CFG), []);
  assert.deepEqual(agentsForLane('claude-opus', [], CFG), []);
});

test('candidateLanes: unique lanes in order; agents with no lane are unbound, not sent', () => {
  assert.deepEqual(candidateLanes(['codex', 'opus', 'loose', 'sonnet', 'blank'], CFG), {
    candidate_lanes: ['codex-std', 'claude-opus', 'claude-sonnet'],
    unbound: ['loose', 'blank'],
  });
  const two = { AGENTS: { a: { heimdall_lane: 'L' }, b: { heimdall_lane: 'L' } } };
  assert.deepEqual(candidateLanes(['a', 'b'], two), { candidate_lanes: ['L'], unbound: [] });
  assert.deepEqual(candidateLanes(['loose'], CFG), { candidate_lanes: [], unbound: ['loose'] });
});
