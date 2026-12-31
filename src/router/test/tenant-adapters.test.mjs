// PANT-388: mainMultiTenant() used to call buildAdaptersForTenant() inside
// its do...while, so every cycle got a fresh spawn adapter with an empty
// _decisions Map and reportRouteOutcome() silently no-op'd for every
// multi-tenant run. getTenantAdapters() keeps one adapter pair per tenant
// across cycles; these tests pin that a decision recorded by selectRoute()
// in cycle N is still reported in a later cycle, including across a
// config-driven rebuild.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

// These suites pin the request each adapter method makes, so the operator-token
// lookup (an extra POST /api/secrets/inject before the first write) stays off
// here; operator-token.test.mjs covers it.
process.env.AURIGA_OPERATOR_TOKEN_SOURCE = 'none';

let handler = () => { throw new Error('no handler set'); };
const calls = [];
mock.module('node:child_process', {
  namedExports: {
    execFileSync: (cmd, args) => {
      if (cmd !== 'curl') throw new Error('unexpected exec cmd: ' + cmd);
      const xIdx = args.indexOf('-X');
      const dIdx = args.indexOf('-d');
      const call = { method: args[xIdx + 1], url: args[xIdx + 2], body: dIdx === -1 ? undefined : JSON.parse(args[dIdx + 1]) };
      calls.push(call);
      const result = handler(call);
      return `${JSON.stringify(result.body)}\n${result.status}`;
    },
  },
});

const { getTenantAdapters } = await import('../auriga-router.mjs');

const TENANT_CFG = {
  CAPS: { verifyDelayMs: 0 },
  PROJECT_LANE: {},
  DEFAULT_LANE: ['default-lane'],
  HIVE_LANE: ['hive-lane'],
  REVIEW_LANE: ['review-lane'],
  RUNTIME_CAP: { codex: 5 },
};

function routeHandler({ url }) {
  if (url.includes('/api/route/select')) return { status: 200, body: { decision_id: 'dec-7', chosen_lane: 'build' } };
  if (url.includes('/api/route/dec-7/outcome')) return { status: 200, body: { ok: true } };
  throw new Error('unexpected url: ' + url);
}

function outcomeCalls() {
  return calls.filter((c) => c.url.includes('/api/route/dec-7/outcome'));
}

test('getTenantAdapters: same tenant + unchanged config returns the same adapter instances across cycles', () => {
  const cache = new Map();
  const a = getTenantAdapters(cache, 't1', TENANT_CFG);
  const b = getTenantAdapters(cache, 't1', { ...TENANT_CFG });
  assert.equal(a.spawn, b.spawn);
  assert.equal(a.backlog, b.backlog);
  const other = getTenantAdapters(cache, 't2', TENANT_CFG);
  assert.notEqual(other.spawn, a.spawn);
});

test('getTenantAdapters: decision_id stored in cycle N is reported in cycle N+1', () => {
  calls.length = 0;
  handler = routeHandler;
  const cache = new Map();

  // cycle N: dispatch
  getTenantAdapters(cache, 't1', TENANT_CFG).spawn.selectRoute('PAN-1', 'build', 'build');
  // cycle N+1: verified done -> outcome report
  getTenantAdapters(cache, 't1', TENANT_CFG).spawn.reportRouteOutcome('PAN-1', 'success');

  assert.equal(outcomeCalls().length, 1);
  assert.deepEqual(outcomeCalls()[0].body, { outcome: 'success', dispatched_lane: 'build', agent: null, pass: 'build', metadata: { dispatched_lane: 'build', agent: null, pass: 'build' } });
});

test('getTenantAdapters: a tenant config change rebuilds the adapters but keeps pending decisions', () => {
  calls.length = 0;
  handler = routeHandler;
  const cache = new Map();

  const before = getTenantAdapters(cache, 't1', TENANT_CFG);
  before.spawn.selectRoute('PAN-1', 'build', 'build');

  const changedCfg = { ...TENANT_CFG, DEFAULT_LANE: ['new-lane'] };
  const after = getTenantAdapters(cache, 't1', changedCfg);
  assert.notEqual(after.spawn, before.spawn, 'changed lane config must rebuild the spawn adapter');
  assert.deepEqual(after.spawn.describeLanes().defaultLane, ['new-lane']);

  after.spawn.reportRouteOutcome('PAN-1', 'success');
  assert.equal(outcomeCalls().length, 1);
});

test('getTenantAdapters: decision stores are per tenant', () => {
  calls.length = 0;
  handler = routeHandler;
  const cache = new Map();

  getTenantAdapters(cache, 't1', TENANT_CFG).spawn.selectRoute('PAN-1', 'build', 'build');
  assert.equal(getTenantAdapters(cache, 't2', TENANT_CFG).spawn.reportRouteOutcome('PAN-1', 'success'), null);
  assert.equal(outcomeCalls().length, 0);
});

// ---- PANT-2966 (auriga#283): identifier+pass keys, attribution, restarts ----
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDecisionStore, defaultDecisionsFile } from '../lib/lane-state.mjs';

// Each select gets its own decision id, named after the pass it came from.
function perPassHandler({ url, body }) {
  if (url.includes('/api/route/select')) {
    const lane = body.task_type === 'review' ? 'review-lane' : 'build-lane';
    return { status: 200, body: { decision_id: `dec-${body.task_type}`, chosen_lane: lane } };
  }
  if (url.includes('/outcome')) return { status: 200, body: { ok: true } };
  throw new Error('unexpected url: ' + url);
}
const outcomesTo = (id) => calls.filter((c) => c.url.includes(`/api/route/${id}/outcome`));

test('PANT-2966: a review selectRoute keeps the build decision; each outcome goes to its own pass with dispatched_lane, agent and pass', () => {
  calls.length = 0;
  handler = perPassHandler;
  const { spawn } = getTenantAdapters(new Map(), 't1', TENANT_CFG);
  spawn.selectRoute('PAN-1', 'build', 'build-lane', { agent: 'dev-agent', pass: 'build' });
  spawn.selectRoute('PAN-1', 'review', 'review-lane', { agent: 'review-agent', pass: 'review' });
  assert.deepEqual(spawn.pendingRouteOutcomes().map((p) => [p.identifier, p.pass, p.agent, p.dispatched_lane]).sort(), [
    ['PAN-1', 'build', 'dev-agent', 'build-lane'],
    ['PAN-1', 'review', 'review-agent', 'review-lane'],
  ]);

  spawn.reportRouteOutcome('PAN-1', 'failure', { error: { message: 'exit 1' } }, { pass: 'build' });
  assert.equal(outcomesTo('dec-build').length, 1);
  assert.equal(outcomesTo('dec-review').length, 0, 'a build failure never touches the review decision');
  assert.deepEqual(outcomesTo('dec-build')[0].body, {
    outcome: 'failure', dispatched_lane: 'build-lane', agent: 'dev-agent', pass: 'build',
    metadata: { error: { message: 'exit 1' }, dispatched_lane: 'build-lane', agent: 'dev-agent', pass: 'build' },
  });

  // agent filter: a report for another agent's run leaves the decision pending.
  assert.equal(spawn.reportRouteOutcome('PAN-1', 'failure', undefined, { agent: 'someone-else' }), null);
  spawn.reportRouteOutcome('PAN-1', 'success');
  assert.equal(outcomesTo('dec-review').length, 1);
  assert.equal(outcomesTo('dec-review')[0].body.dispatched_lane, 'review-lane');
  assert.equal(outcomesTo('dec-review')[0].body.pass, 'review');
  assert.deepEqual(spawn.pendingRouteOutcomes(), []);
});

test('PANT-2966: pending outcomes survive a tenant adapter rebuild and a process restart (file-backed store per tenant)', () => {
  calls.length = 0;
  handler = perPassHandler;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auriga-2966-'));
  try {
    const env = { AURIGA_DECISIONS_FILE: path.join(dir, 'heimdall-decisions.json') };
    const makeDecisions = (tenantId) => createDecisionStore(defaultDecisionsFile(env, tenantId));
    const cache = new Map();
    getTenantAdapters(cache, 't1', TENANT_CFG, undefined, { makeDecisions })
      .spawn.selectRoute('PAN-1', 'build', 'build-lane', { agent: 'dev-agent' });
    getTenantAdapters(cache, 't1', TENANT_CFG, undefined, { makeDecisions })
      .spawn.selectRoute('PAN-1', 'review', 'review-lane', { agent: 'review-agent' });
    assert.ok(fs.existsSync(path.join(dir, 'heimdall-decisions.t1.json')), 'one file per tenant');

    // Rebuild on a config change: same store.
    const rebuilt = getTenantAdapters(cache, 't1', { ...TENANT_CFG, DEFAULT_LANE: ['x'] }, undefined, { makeDecisions });
    rebuilt.spawn.reportRouteOutcome('PAN-1', 'timeout', { source: 'test' }, { pass: 'review' });
    assert.equal(outcomesTo('dec-review').length, 1);

    // Restart: a fresh cache and a store read back from disk.
    const restarted = getTenantAdapters(new Map(), 't1', TENANT_CFG, undefined, { makeDecisions });
    assert.deepEqual(restarted.spawn.pendingRouteOutcomes().map((p) => p.pass), ['build']);
    restarted.spawn.reportRouteOutcome('PAN-1', 'success');
    assert.equal(outcomesTo('dec-build').length, 1);
    assert.equal(outcomesTo('dec-build')[0].body.dispatched_lane, 'build-lane');
    assert.equal(outcomesTo('dec-build')[0].body.agent, 'dev-agent');
    // Another tenant never sees t1's decisions.
    assert.deepEqual(getTenantAdapters(new Map(), 't2', TENANT_CFG, undefined, { makeDecisions }).spawn.pendingRouteOutcomes(), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PANT-2966: a decisions file written before identifier+pass keys still reports, as the build decision', () => {
  calls.length = 0;
  handler = perPassHandler;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auriga-2966-'));
  try {
    const file = path.join(dir, 'heimdall-decisions.json');
    fs.writeFileSync(file, JSON.stringify({ 'PAN-9': { decision_id: 'dec-legacy', at: Date.now() } }));
    const { spawn } = getTenantAdapters(new Map(), 't1', TENANT_CFG, undefined, { makeDecisions: () => createDecisionStore(file) });
    assert.equal(spawn.reportRouteOutcome('PAN-9', 'success', undefined, { pass: 'review' }), null);
    spawn.reportRouteOutcome('PAN-9', 'success', undefined, { pass: 'build' });
    assert.equal(outcomesTo('dec-legacy').length, 1);
    assert.equal(outcomesTo('dec-legacy')[0].body.pass, 'build');
    assert.ok('dispatched_lane' in outcomesTo('dec-legacy')[0].body);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PANT-4768: no decision is kept for an agent whose lane is picked per run; the runtime reports that lane', () => {
  calls.length = 0;
  handler = perPassHandler;
  const { spawn } = getTenantAdapters(new Map(), 't1', TENANT_CFG);
  const route = spawn.selectRoute('PAN-1', 'build', 'build-lane', { agent: 'dev-agent', pass: 'build', perRunLane: true });
  assert.equal(route.decision_id, 'dec-build');
  assert.deepEqual(spawn.pendingRouteOutcomes(), []);
  spawn.reportRouteOutcome('PAN-1', 'failure', { error: { message: 'exit 1' } }, { pass: 'build' });
  assert.equal(outcomesTo('dec-build').length, 0);
});
