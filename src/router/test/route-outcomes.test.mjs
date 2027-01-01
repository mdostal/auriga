import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decisionKey, keyPass, routePass, failedRunOutcomes } from '../lib/route-outcomes.mjs';

const CFG = { AGENTS: { dev: { id: 'agent-dev' }, rev: { id: 'agent-rev' } } };
const T0 = Date.parse('2026-12-01T00:00:00Z');
const at = (ms) => new Date(T0 + ms).toISOString();

test('decision keys carry the pass; a bare identifier key is a build decision', () => {
  assert.equal(decisionKey('PAN-1', 'review'), 'PAN-1#review');
  assert.equal(decisionKey('PAN-1'), 'PAN-1#build');
  assert.equal(routePass('anything'), 'build');
  assert.equal(keyPass('PAN-1#review', 'PAN-1'), 'review');
  assert.equal(keyPass('PAN-1', 'PAN-1'), 'build');
  assert.equal(keyPass('PAN-10#build', 'PAN-1'), null);
  assert.equal(keyPass('PAN-1#other', 'PAN-1'), null);
});

test('failedRunOutcomes reports the newest run by the dispatched agent after the decision, when it failed', () => {
  const pending = [
    { identifier: 'A', pass: 'build', agent: 'dev', at: T0 },
    { identifier: 'B', pass: 'review', agent: 'rev', at: T0 },
    { identifier: 'C', pass: 'build', agent: 'dev', at: T0 },
    { identifier: 'D', pass: 'build', agent: 'dev', at: T0 },
    { identifier: 'E', pass: 'build', agent: 'dev', at: T0 },
    { identifier: 'F', pass: 'build', agent: null, at: T0 },
  ];
  const runLists = [
    ['A', [{ id: 'a1', agent_id: 'agent-dev', status: 'failed', error: { message: 'boom' }, created_at: at(1000) }]],
    // B: the newest run by the review agent succeeded.
    ['B', [{ id: 'b1', agent_id: 'agent-rev', status: 'failed', error: 'x', created_at: at(1000) },
           { id: 'b2', agent_id: 'agent-rev', status: 'completed', completed_at: at(2000) }]],
    // C: the failure predates the decision.
    ['C', [{ id: 'c1', agent_id: 'agent-dev', status: 'failed', error: 'old', created_at: at(-1000) }]],
    // D: cancelled by the router, not a lane failure.
    ['D', [{ id: 'd1', agent_id: 'agent-dev', status: 'cancelled', created_at: at(1000) }]],
    // E: another agent's failed run.
    ['E', [{ id: 'e1', agent_id: 'agent-rev', status: 'failed', error: 'x', created_at: at(1000) }]],
    ['F', [{ id: 'f1', agent_id: 'agent-dev', status: 'failed', error: 'x', created_at: at(1000) }]],
  ];
  assert.deepEqual(failedRunOutcomes(pending, runLists, CFG, T0 + 5000), [
    { identifier: 'A', pass: 'build', agent: 'dev', runId: 'a1', error: 'boom' },
  ]);
});
