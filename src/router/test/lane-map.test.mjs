// PANT-1676 (PANT-1602): Auriga routes by Pantheon's derived lane map
// (GET /api/runners/lane-map) instead of the hand-kept agent-lanes.json, which
// stays as the fallback when the endpoint is unreachable or has no report yet.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cycle } from '../auriga-router.mjs';
import * as cfg from '../lib/config.mjs';
import { flattenAgentAssignments, readDerivedLaneMap, withDerivedAgentLanes } from '../lib/lane-map.mjs';
import { withLaneState } from '../lib/lane-state.mjs';
import { chooseAgentForProject } from '../lib/core.mjs';
import { createLogSink } from './support/mock-mca.mjs';

const REPORT = {
  enabled: true,
  mode: 'report',
  generatedAt: '2026-12-09T07:00:00.000Z',
  laneRunnerMap: { codex: ['id-a'], 'claude@ffevents': ['id-b'] },
  agents: { 'id-a': { laneId: 'codex', source: 'runtime', name: 'a' }, 'id-b': { laneId: 'claude@ffevents', source: 'pinned' } },
  unmappedAgents: [], laneRuntimes: {}, actions: [], conflicts: [], applied: [],
};
const okJson = (body) => async () => ({ ok: true, status: 200, json: async () => body });
const refused = async (_url, options) => { assert.ok(options?.signal, 'the read is bounded'); throw new Error('connection refused'); };

test('readDerivedLaneMap flattens a full report to agentId->laneId', async () => {
  const urls = [];
  const snap = await readDerivedLaneMap({
    baseUrl: 'http://core-api.test:3012/',
    fetchImpl: async (url, opts) => { urls.push(url); assert.ok(opts.signal); return { ok: true, status: 200, json: async () => REPORT }; },
  });
  assert.equal(urls[0], 'http://core-api.test:3012/api/runners/lane-map');
  assert.equal(snap.source, 'live');
  assert.equal(snap.error, null);
  assert.equal(snap.generatedAt, REPORT.generatedAt);
  assert.equal(snap.mode, 'report');
  assert.deepEqual(snap.agents, { 'id-a': 'codex', 'id-b': 'claude@ffevents' });
});

test('readDerivedLaneMap falls back on refusal, HTTP error, sync off, pending tick and malformed bodies', async () => {
  for (const fetchImpl of [
    refused,
    async () => ({ ok: false, status: 502, json: async () => ({}) }),
    okJson({ enabled: false, laneRunnerMap: { codex: ['id-a'] } }),
    okJson({ enabled: true, pending: true, laneRunnerMap: { codex: ['id-a'] } }),
    okJson({ enabled: true, generatedAt: 'x' }),
    okJson(null),
  ]) {
    const snap = await readDerivedLaneMap({ fetchImpl });
    assert.equal(snap.source, 'fallback');
    assert.deepEqual(snap.agents, {});
    assert.ok(snap.error, 'the fallback carries why');
  }
});

test('flattenAgentAssignments accepts records and plain strings, drops junk', () => {
  assert.deepEqual(
    flattenAgentAssignments({ a: { laneId: 'codex' }, b: 'gemini', c: { laneId: '' }, d: null, e: 42 }),
    { a: 'codex', b: 'gemini' },
  );
  assert.deepEqual(flattenAgentAssignments(undefined), {});
});

const FALLBACK = { 'id-a': 'claude@ffevents', 'id-old': 'gemini' };
const baseCfg = { AGENT_LANES: { ...FALLBACK, 'id-pin': 'claude@pin' }, AGENTS: {} };

test('withDerivedAgentLanes: derived map replaces file entries; operator pins win; file-only agents keep their fallback lane', () => {
  const live = { agents: { 'id-a': 'codex', 'id-new': 'kimi' }, generatedAt: 'g', mode: 'report', error: null, source: 'live' };
  const out = withDerivedAgentLanes(baseCfg, live, FALLBACK);
  assert.deepEqual(out.AGENT_LANES, {
    'id-a': 'codex', // derived wins over the file's claude@ffevents
    'id-old': 'gemini', // not in the report: fallback entry kept
    'id-new': 'kimi', // a route added in Heimdall/Multica, no hand edit
    'id-pin': 'claude@pin', // operator pin outranks everything
  });
  assert.equal(out.derivedLaneMap, live);
  assert.equal(baseCfg.AGENT_LANES['id-a'], 'claude@ffevents', 'input cfg untouched');
});

test('withDerivedAgentLanes: a pin that is also in the report is still an operator pin', () => {
  const live = { agents: { 'id-pin': 'codex' }, generatedAt: 'g', mode: 'report', error: null, source: 'live' };
  const out = withDerivedAgentLanes(baseCfg, live, FALLBACK);
  assert.equal(out.AGENT_LANES['id-pin'], 'claude@pin');
});

test('withDerivedAgentLanes: fallback or missing snapshot changes nothing', () => {
  for (const snap of [null, undefined, { agents: { 'id-a': 'codex' }, error: 'connection refused', source: 'fallback' }]) {
    assert.equal(withDerivedAgentLanes(baseCfg, snap, FALLBACK), baseCfg);
  }
});

test('derived lanes gate dispatch exactly like configured ones', () => {
  const unit = {
    AGENTS: { a: { id: 'id-a', runtime: 'r1', maxInflight: 5 }, b: { id: 'id-b', runtime: 'r2', maxInflight: 5 } },
    AGENT_LANES: {}, PROJECT_LANE: { p: ['a', 'b'] }, RUNTIME_CAP: {},
  };
  const live = { agents: { 'id-a': 'codex' }, generatedAt: 'g', mode: 'report', error: null, source: 'live' };
  const merged = withDerivedAgentLanes(unit, live, {});
  const projected = { perAgent: {}, perRuntime: {}, perAgentCycle: {} };
  const gated = withLaneState(merged, { lanes: [{ lane_id: 'codex', status: 'out_of_credit', reason: 'weekly limit' }], error: null });
  assert.equal(chooseAgentForProject('p', gated, {}, {}, projected), 'b');
  assert.match(gated.AGENTS.a.availabilityReason, /^heimdall:codex:/);
});

// ---- whole cycle -------------------------------------------------------------
const NOOP_SLEEP = async () => {};
const FIXTURE_PROJECT = 'fixture-lane-map-project';
const fixtureCfg = {
  ...cfg,
  PROJECT_IDS: [...cfg.PROJECT_IDS, FIXTURE_PROJECT],
  PROJECT_LANE: { ...cfg.PROJECT_LANE, [FIXTURE_PROJECT]: ['consus-dev', 'auriga-build'] },
  AGENT_LANES: {},
};
let seq = 8100;
const issue = (o = {}) => ({
  id: `id-${seq}`, identifier: `PAN-${seq++}`, title: 't', description: '', labels: [], status: 'todo',
  assignee_id: null, parent_issue_id: 'fake-parent', project_id: FIXTURE_PROJECT, metadata: {}, ...o,
});

function adapters(board) {
  const calls = { assign: [], unassign: [] };
  const runs = {};
  const find = (id) => board.find((i) => i.identifier === id);
  const backlog = {
    listAllProjectIds: () => [],
    listAllIssues: (ids) => board.filter((i) => ids.includes(i.project_id)),
    getIssueRuns: (id) => runs[id] || [],
    getIssuePullRequests: () => [],
    setIssueStatus: () => {}, commentOnIssue: () => {}, setIssueMetadata: () => {},
    listAgents: () => null,
  };
  const spawn = {
    assignIssue: (id, agentName) => {
      calls.assign.push({ identifier: id, agentName });
      find(id).assignee_id = fixtureCfg.AGENTS[agentName].id;
      runs[id] = [{ status: 'in_progress', created_at: new Date().toISOString(), dispatched_at: new Date().toISOString() }];
    },
    rerunIssue: () => {},
    unassignIssue: (id) => { calls.unassign.push({ identifier: id }); find(id).assignee_id = null; },
    describeLanes: () => ({}),
  };
  return { backlog, spawn, calls };
}

const consusId = () => fixtureCfg.AGENTS['consus-dev'].id;
const aurigaId = () => fixtureCfg.AGENTS['auriga-build'].id;
const laneUp = async () => ({ lanes: [{ lane_id: 'codex', status: 'up' }, { lane_id: 'claude@ffevents', status: 'up' }], error: null, source: 'live', fetchedAt: null, ageMs: 0 });

test('cycle: a derived route gates the first agent without any AGENT_LANES edit', async () => {
  const story = issue();
  const { backlog, spawn, calls } = adapters([story]);
  const log = createLogSink();
  const readDerivedLaneMap = async () => ({
    agents: { [consusId()]: 'codex' }, generatedAt: '2026-12-09T07:00:00.000Z', mode: 'report', error: null, source: 'live',
  });
  const readLaneState = async () => ({ lanes: [{ lane_id: 'codex', status: 'out_of_credit', reason: 'weekly limit' }], error: null, source: 'live', fetchedAt: null, ageMs: 0 });
  await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP, readDerivedLaneMap, readLaneState });
  assert.deepEqual(calls.assign.map((a) => a.agentName), ['auriga-build']);
  const scan = log.byEvent('scan')[0];
  assert.equal(scan.laneMapSource, 'live');
  assert.equal(scan.laneMapGeneratedAt, '2026-12-09T07:00:00.000Z');
  assert.equal(scan.agentLanes, 1);
});

test('cycle: a brand-new agent id in the report is mapped with no config entry at all', async () => {
  const story = issue();
  const { backlog, spawn, calls } = adapters([story]);
  const log = createLogSink();
  const readDerivedLaneMap = async () => ({
    agents: { [consusId()]: 'brand-new-lane', [aurigaId()]: 'claude@ffevents' }, generatedAt: 'g', mode: 'apply', error: null, source: 'live',
  });
  const readLaneState = async () => ({ lanes: [{ lane_id: 'brand-new-lane', effective_enabled: false }, { lane_id: 'claude@ffevents', status: 'up' }], error: null, source: 'live', fetchedAt: null, ageMs: 0 });
  await cycle({ backlog, spawn, cfg: fixtureCfg, log, sleep: NOOP_SLEEP, readDerivedLaneMap, readLaneState });
  assert.deepEqual(calls.assign.map((a) => a.agentName), ['auriga-build']);
});

test('cycle: Pantheon unreachable keeps routing from the JSON fallback and logs it once across cycles', async () => {
  const fallback = { [consusId()]: 'codex' };
  const cfgWithFile = { ...fixtureCfg, AGENT_LANES: { ...fallback } };
  const readDerivedLaneMap = async () => ({ agents: {}, generatedAt: null, mode: null, error: 'connection refused', source: 'fallback' });
  const readLaneState = async () => ({ lanes: [{ lane_id: 'codex', status: 'out_of_credit', reason: 'weekly limit' }], error: null, source: 'live', fetchedAt: null, ageMs: 0 });
  const log = createLogSink();
  const laneMapLogState = {};
  for (let i = 0; i < 2; i++) {
    const { backlog, spawn, calls } = adapters([issue()]);
    await cycle({ backlog, spawn, cfg: cfgWithFile, agentLanesFallback: fallback, laneMapLogState, log, sleep: NOOP_SLEEP, readDerivedLaneMap, readLaneState });
    assert.deepEqual(calls.assign.map((a) => a.agentName), ['auriga-build'], 'the fallback map still gates');
  }
  const fallbackLogs = log.byEvent('lane_map_fallback');
  assert.equal(fallbackLogs.length, 1, 'logged once, not every cycle of the outage');
  assert.match(fallbackLogs[0].error, /connection refused/);
  assert.equal(log.byEvent('scan')[0].laneMapSource, 'fallback');
});

test('cycle: operator pins outrank the derived map', async () => {
  const story = issue();
  const { backlog, spawn, calls } = adapters([story]);
  const pinnedCfg = { ...fixtureCfg, AGENT_LANES: { [consusId()]: 'claude@pin' } };
  const readDerivedLaneMap = async () => ({ agents: { [consusId()]: 'codex' }, generatedAt: 'g', mode: 'report', error: null, source: 'live' });
  const readLaneState = async () => ({ lanes: [{ lane_id: 'codex', status: 'up' }, { lane_id: 'claude@pin', status: 'out_of_credit' }], error: null, source: 'live', fetchedAt: null, ageMs: 0 });
  await cycle({ backlog, spawn, cfg: pinnedCfg, log: createLogSink(), sleep: NOOP_SLEEP, readDerivedLaneMap, readLaneState });
  assert.deepEqual(calls.assign.map((a) => a.agentName), ['auriga-build'], 'the pin (down lane) wins over the derived up lane');
});

test('cycle: recovery after an outage logs the fallback again only if it returns', async () => {
  const fallback = { [consusId()]: 'codex' };
  const cfgWithFile = { ...fixtureCfg, AGENT_LANES: { ...fallback } };
  let up = false;
  const readDerivedLaneMap = async () => up
    ? { agents: { [consusId()]: 'codex' }, generatedAt: 'g', mode: 'report', error: null, source: 'live' }
    : { agents: {}, generatedAt: null, mode: null, error: 'connection refused', source: 'fallback' };
  const log = createLogSink();
  const laneMapLogState = {};
  const run = async () => {
    const { backlog, spawn } = adapters([issue()]);
    await cycle({ backlog, spawn, cfg: cfgWithFile, agentLanesFallback: fallback, laneMapLogState, log, sleep: NOOP_SLEEP, readDerivedLaneMap, readLaneState: laneUp });
  };
  await run(); // down -> logged
  up = true; await run(); // recovered -> flag reset
  up = false; await run(); // down again -> logged again
  assert.equal(log.byEvent('lane_map_fallback').length, 2);
});