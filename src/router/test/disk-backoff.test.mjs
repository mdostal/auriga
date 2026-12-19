import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cycle } from '../auriga-router.mjs';
import * as cfg from '../lib/config.mjs';
import { createLogSink } from './support/mock-mca.mjs';
import { linkedOpenPrs } from './support/linked-pr.mjs';
import { readDiskBackoff } from '../lib/disk-backoff.mjs';

const NOOP_SLEEP = async () => {};

function projectId(name) {
  const id = Object.entries(cfg.PROJECT_NAMES).find(([, n]) => n === name)?.[0];
  if (!id) throw new Error(`no project id for ${name}`);
  return id;
}

let seq = 9000;
function makeIssue(overrides = {}) {
  const n = seq++;
  return {
    id: `id-${n}`, identifier: `PAN-${n}`, number: n, title: `story ${n}`,
    description: '', labels: [], status: 'todo', assignee_id: null,
    parent_issue_id: 'not-a-seed', metadata: {}, ...overrides,
  };
}

function createMockAdapters(boardIssues) {
  const calls = { assign: [], rerun: [], unassign: [] };
  const runsByIdentifier = {};
  const findIssue = (identifier) => boardIssues.find((i) => i.identifier === identifier);
  const backlog = {
    listAllProjectIds: () => [],
    listAllIssues: (projectIds) => boardIssues.filter((i) => projectIds.includes(i.project_id)),
    getIssueRuns: (identifier) => runsByIdentifier[identifier] || [],
    getIssuePullRequests: linkedOpenPrs,
    setIssueStatus: () => {},
    commentOnIssue: () => {},
    setIssueMetadata: (identifier, metadataObj) => {
      const issue = findIssue(identifier);
      if (issue) issue.metadata = { ...issue.metadata, ...metadataObj };
    },
  };
  const spawn = {
    assignIssue: (identifier, agentName) => {
      calls.assign.push({ identifier, agentName });
      const issue = findIssue(identifier);
      if (issue) issue.assignee_id = cfg.AGENTS[agentName]?.id;
      runsByIdentifier[identifier] = [{ status: 'in_progress', created_at: new Date().toISOString(), dispatched_at: new Date().toISOString() }];
    },
    rerunIssue: (identifier) => { calls.rerun.push({ identifier }); },
    unassignIssue: (identifier) => {
      calls.unassign.push({ identifier });
      const issue = findIssue(identifier);
      if (issue) issue.assignee_id = null;
    },
    describeLanes: () => ({}),
  };
  return { backlog, spawn, calls };
}

function disk(status, backoff) {
  return async () => ({ backoff, status });
}

test('PANT-1235: 503 /api/disk with backoff skips new assignments and still reviews', async () => {
  const project = projectId('Pantheon Core');
  const todo = makeIssue({ project_id: project });
  const review = makeIssue({ project_id: project, status: 'in_review' });
  const { backlog, spawn, calls } = createMockAdapters([todo, review]);
  const log = createLogSink();

  const result = await cycle({
    backlog, spawn, cfg, log, sleep: NOOP_SLEEP,
    readDiskBackoff: disk(503, true),
  });

  assert.equal(calls.assign.filter((a) => a.identifier === todo.identifier).length, 0);
  assert.equal(result.assigned, 1, 'review dispatch still counts');
  assert.equal(calls.assign.length, 1);
  assert.ok(cfg.REVIEW_LANE.includes(calls.assign[0].agentName));
  assert.equal(calls.assign[0].identifier, review.identifier);
  const skips = log.byEvent('skip').filter((e) => e.reason === 'disk-backoff');
  assert.ok(skips.some((e) => e.identifier === todo.identifier), 'disk-backoff skip for the new assignment');
});

test('PANT-1235: 200 /api/disk leaves dispatch unchanged', async () => {
  const project = projectId('Pantheon Core');
  const todo = makeIssue({ project_id: project });
  const { backlog, spawn, calls } = createMockAdapters([todo]);
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg, log, sleep: NOOP_SLEEP, readDiskBackoff: disk(200, false) });

  assert.equal(calls.assign.length, 1);
  assert.equal(calls.assign[0].identifier, todo.identifier);
  assert.equal(log.byEvent('skip').filter((e) => e.reason === 'disk-backoff').length, 0);
});

test('PANT-1235: 502 /api/disk leaves dispatch unchanged', async () => {
  const project = projectId('Pantheon Core');
  const todo = makeIssue({ project_id: project });
  const { backlog, spawn, calls } = createMockAdapters([todo]);
  const log = createLogSink();

  await cycle({ backlog, spawn, cfg, log, sleep: NOOP_SLEEP, readDiskBackoff: disk(502, false) });

  assert.equal(calls.assign.length, 1);
  assert.equal(calls.assign[0].identifier, todo.identifier);
  assert.equal(log.byEvent('skip').filter((e) => e.reason === 'disk-backoff').length, 0);
});

function fakeRes(status, body) {
  return {
    status,
    json: async () => body,
  };
}

test('readDiskBackoff: 503 with disk.backoff is a back-off; 200 and 502 are not', async () => {
  const held = await readDiskBackoff({
    fetchImpl: async () => fakeRes(503, { disk: { backoff: true } }),
  });
  assert.equal(held.backoff, true);
  assert.equal(held.status, 503);

  const ok = await readDiskBackoff({
    fetchImpl: async () => fakeRes(200, { disk: { backoff: false } }),
  });
  assert.equal(ok.backoff, false);

  const unread = await readDiskBackoff({
    fetchImpl: async () => fakeRes(502, { error: 'docker' }),
  });
  assert.equal(unread.backoff, false);

  const down = await readDiskBackoff({
    fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
  });
  assert.equal(down.backoff, false);
});
