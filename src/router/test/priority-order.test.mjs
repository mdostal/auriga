// PANT-2967 (auriga#280): priority-aware candidate ordering with aging and a
// per-band share. Pure-function tests on lib/priority-order.mjs plus
// selectAssignments' use of it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as core from '../lib/core.mjs';
import {
  issuePriority, effectivePriority, interleaveByShare, recordShare, parsePriorityConfig, shareBand,
} from '../lib/priority-order.mjs';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-12-22T12:00:00Z');
const ago = (ms) => new Date(NOW - ms).toISOString();

const CFG = {
  AGENTS: { 'auriga-dev': { id: 'A', runtime: 'codex', maxInflight: 50 } },
  RUNTIME_CAP: { codex: 50 },
  PROJECT_LANE: { AURIGA: ['auriga-dev'], HEIMDALL: ['auriga-dev'] },
  DEFAULT_LANE: ['auriga-dev'],
  HIVE_LANE: [],
  REVIEW_LANE: [],
  PROJECT_IDS: ['AURIGA', 'HEIMDALL'],
  PROJECT_NAMES: { AURIGA: 'Auriga', HEIMDALL: 'Heimdall' },
  CAPS: { perCyclePerAgent: 50, perCycleTotal: 50 },
  HUMAN_NAMES: [],
};
const withPrio = (prio) => ({ ...CFG, PRIORITY_ORDER: { ...parsePriorityConfig(), ...prio } });

// A planned story (parent set, so not a seed) in todo.
const story = (identifier, number, extra = {}) => ({
  id: `u-${identifier}`, identifier, project_id: 'AURIGA', number, status: 'todo',
  assignee_id: null, title: 'work', parent_issue_id: 'EPIC', created_at: ago(HOUR), ...extra,
});
const pick = (issues, cfg, opts = {}) => core.selectAssignments(issues, cfg, {}, { now: NOW, ...opts }).map((p) => p.identifier);

test('issuePriority: label beats board field beats default p2', () => {
  assert.equal(issuePriority({}), 2);
  assert.equal(issuePriority({ priority: 'none' }), 2);
  assert.equal(issuePriority({ priority: 'urgent' }), 0);
  assert.equal(issuePriority({ priority: 'high' }), 1);
  assert.equal(issuePriority({ priority: 'medium' }), 2);
  assert.equal(issuePriority({ priority: 'low' }), 3);
  assert.equal(issuePriority({ priority: 'low', labels: [{ name: 'P0' }] }), 0);
  assert.equal(issuePriority({ priority: 'urgent', labels: ['priority:p3'] }), 3);
  assert.equal(issuePriority({ labels: ['p2', 'priority:p1'] }), 1, 'most urgent label wins');
  assert.equal(issuePriority({ labels: ['p9', 'pp1', 'priority:high'] }), 2, 'non-matching labels ignored');
});

test('effectivePriority: one level per aging interval in todo, floored at p0', () => {
  const p3 = { labels: ['p3'], created_at: ago(0) };
  assert.equal(effectivePriority(p3, NOW, DAY), 3);
  assert.equal(effectivePriority({ ...p3, created_at: ago(DAY - 1) }, NOW, DAY), 3);
  assert.equal(effectivePriority({ ...p3, created_at: ago(DAY) }, NOW, DAY), 2);
  assert.equal(effectivePriority({ ...p3, created_at: ago(2.5 * DAY) }, NOW, DAY), 1);
  assert.equal(effectivePriority({ ...p3, created_at: ago(30 * DAY) }, NOW, DAY), 0);
  assert.equal(effectivePriority({ labels: ['p3'] }, NOW, DAY), 3, 'no timestamp, no aging');
  assert.equal(effectivePriority({ ...p3, created_at: ago(30 * DAY) }, NOW, 0), 3, 'interval 0 = aging off');
  assert.equal(effectivePriority({ ...p3, created_at: ago(30 * DAY), todo_since: ago(HOUR) }, NOW, DAY), 3, 'todo_since wins over created_at');
});

test('selectAssignments: a p0 jumps ahead of an older p2', () => {
  const issues = [
    story('AUR-1', 1, { created_at: ago(20 * HOUR) }), // p2 by default, older and lower number
    story('AUR-2', 2, { created_at: ago(10 * HOUR) }),
    story('AUR-9', 9, { labels: ['priority:p0'], created_at: ago(HOUR) }),
  ];
  assert.deepEqual(pick(issues, withPrio({})), ['AUR-9', 'AUR-1', 'AUR-2']);
  assert.deepEqual(pick(issues, withPrio({}), { maxTotal: 1 }), ['AUR-9']);
});

test('selectAssignments: the board priority field orders too (Multica urgent/high/...)', () => {
  const issues = [story('AUR-1', 1, { priority: 'low' }), story('AUR-2', 2, { priority: 'high' }), story('AUR-3', 3)];
  assert.deepEqual(pick(issues, withPrio({})), ['AUR-2', 'AUR-3', 'AUR-1']);
});

test('selectAssignments: aging lifts a stale p3 past fresh p2s', () => {
  const fresh = [story('AUR-1', 1), story('AUR-2', 2)];
  const stale = story('AUR-50', 50, { labels: ['p3'], created_at: ago(2 * DAY) }); // p3 -> p1
  assert.deepEqual(pick([...fresh, stale], withPrio({})), ['AUR-50', 'AUR-1', 'AUR-2']);
  const young = { ...stale, created_at: ago(HOUR) };
  assert.deepEqual(pick([...fresh, young], withPrio({})), ['AUR-1', 'AUR-2', 'AUR-50'], 'not aged yet: stays last');
  assert.deepEqual(pick([...fresh, stale], withPrio({ agingIntervalMs: 0 })), ['AUR-1', 'AUR-2', 'AUR-50'], 'aging off');
});

test('selectAssignments: foundations-first still breaks ties inside a band, then project, then number', () => {
  const issues = [
    story('AUR-1', 1, { labels: ['p1'] }),
    story('AUR-5', 5, { labels: ['p1'], description: 'Depends on: AUR-7' }), // held: AUR-7 not done
    story('AUR-7', 7, { labels: ['p1'] }), // foundation of AUR-5
    { ...story('HEI-2', 2, { labels: ['p1'] }), project_id: 'HEIMDALL' },
    story('AUR-3', 3, { labels: ['p0'] }),
    story('AUR-4', 4), // p2
  ];
  assert.deepEqual(pick(issues, withPrio({})), ['AUR-3', 'AUR-7', 'AUR-1', 'HEI-2', 'AUR-4']);
});

test('selectAssignments: PRIORITY_SHARE lets a p2 through after N p0 cycles (one slot per cycle)', () => {
  const share = { p0: 0.6, p1: 0.25, rest: 0.15 };
  const cfg = withPrio({ share });
  const counts = {};
  const p0s = Array.from({ length: 10 }, (_, k) => story(`AUR-${100 + k}`, 100 + k, { labels: ['p0'] }));
  const p2 = story('AUR-1', 1, { created_at: ago(HOUR) });
  const served = [];
  let board = [...p0s, p2];
  for (let cycle = 0; cycle < 6; cycle++) {
    const [id] = pick(board, cfg, { maxTotal: 1, priorityShareCounts: counts });
    served.push(id);
    board = board.filter((i) => i.identifier !== id); // dispatched: leaves todo
  }
  // (0+1)/0.15 = 6.67 beats (n+1)/0.6 once n >= 4: four p0 cycles, then the p2.
  assert.deepEqual(served, ['AUR-100', 'AUR-101', 'AUR-102', 'AUR-103', 'AUR-1', 'AUR-104']);
  assert.deepEqual(counts, { p0: 5, p1: 2, rest: 1 }); // p1 had no work: lifted, banks nothing

  // Strict priority (no share) would starve it for all ten p0s.
  const strict = withPrio({});
  assert.equal(pick([...p0s, p2], strict, { maxTotal: 10 }).includes('AUR-1'), false);
});

test('interleaveByShare: weighted order, stable inside a band, unweighted bands fill last', () => {
  const mk = (id, p) => ({ id, p });
  const sorted = [mk('a0', 0), mk('b0', 0), mk('c0', 0), mk('a1', 1), mk('a2', 2), mk('a3', 3)];
  const by = (i) => i.p;
  const out = interleaveByShare(sorted, { p0: 0.5, p1: 0.5 }, {}, by).map((i) => i.id);
  assert.deepEqual(out, ['a0', 'a1', 'b0', 'c0', 'a2', 'a3']);
  assert.equal(shareBand(3, { p0: 1 }), 'rest');
  assert.equal(shareBand(0, { p0: 1 }), 'p0');
});

test('recordShare: a band with no candidates banks no credit', () => {
  const share = { p0: 0.6, p1: 0.25, rest: 0.15 };
  const counts = {};
  // 20 cycles with only rest-band work.
  for (let k = 0; k < 20; k++) recordShare(counts, share, new Set(['rest']), ['rest']);
  assert.equal(counts.rest, 20);
  assert.equal(counts.p0, Math.floor((20 / 0.15) * 0.6), 'p0 lifted to the same served level');
  // A p0 arriving now does not hand rest a burst, nor does p0 take 80 slots in a row.
  const mk = (id, p) => ({ id, p });
  const order = interleaveByShare([mk('x0', 0), mk('y0', 0), mk('z0', 0), mk('r', 2)], share, counts, (i) => i.p).map((i) => i.id);
  assert.equal(order[0], 'x0');
});

test('parsePriorityConfig: defaults, durations, and fail-closed validation', () => {
  assert.deepEqual(parsePriorityConfig({}), { enabled: true, agingIntervalMs: DAY, share: null });
  assert.equal(parsePriorityConfig({ PRIORITY_AGING_INTERVAL: '12h' }).agingIntervalMs, 12 * HOUR);
  assert.equal(parsePriorityConfig({ PRIORITY_AGING_INTERVAL: 0 }).agingIntervalMs, 0);
  assert.deepEqual(parsePriorityConfig({ PRIORITY_SHARE: { p0: 0.6, rest: 0.4 } }).share, { p0: 0.6, rest: 0.4 });
  assert.equal(parsePriorityConfig({ PRIORITY_ORDER_ENABLED: false }).enabled, false);
  for (const bad of [
    { PRIORITY_ORDER_ENABLED: 'yes' },
    { PRIORITY_AGING_INTERVAL: 'soon' },
    { PRIORITY_AGING_INTERVAL: -5 },
    { PRIORITY_SHARE: [0.5] },
    { PRIORITY_SHARE: { urgent: 1 } },
    { PRIORITY_SHARE: { p0: -1 } },
    { PRIORITY_SHARE: { p0: 0 } },
  ]) assert.throws(() => parsePriorityConfig(bad), undefined, JSON.stringify(bad));
});

test('flag off: ordering ignores priority, aging and share (the pre-PANT-2967 order)', () => {
  const issues = [
    story('AUR-1', 1, { labels: ['p3'], created_at: ago(30 * DAY) }),
    { ...story('HEI-2', 2, { labels: ['p0'] }), project_id: 'HEIMDALL' },
    story('AUR-3', 3, { priority: 'urgent' }),
    story('AUR-4', 4, { description: 'Depends on: AUR-5' }),
    story('AUR-5', 5),
  ];
  const counts = {};
  const off = withPrio({ enabled: false, share: { p0: 1, rest: 1 } });
  assert.deepEqual(pick(issues, off, { priorityShareCounts: counts }), ['AUR-5', 'AUR-1', 'AUR-3', 'HEI-2']);
  assert.deepEqual(counts, {}, 'share counters untouched');
});
