// PANT-4626 (auriga#279): classifyWork table tests — every default class,
// every priority precedence path, tier pins, and fail-closed config.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyWork, parseWorkClassRules, parseRouteConfig, DEFAULT_WORK_CLASS_RULES,
} from '../lib/classify-work.mjs';
import * as core from '../lib/core.mjs';

const issue = (o = {}) => ({ identifier: 'X-1', title: 'Add a widget', labels: [], ...o });

test('every default class is reachable by label, keyword, pass or seed', () => {
  const cases = [
    [issue({ labels: ['incident'] }), 'incident', 'label'],
    [issue({ labels: ['security'] }), 'security', 'label'],
    [issue({ labels: ['release'] }), 'release', 'label'],
    [issue({ labels: ['architecture'] }), 'architecture', 'label'],
    [issue({ labels: ['review'] }), 'review', 'label'],
    [issue({ labels: ['test'] }), 'test', 'label'],
    [issue({ labels: [{ name: 'Docs' }] }), 'docs', 'label'],
    [issue({ labels: ['class:build'] }), 'build', 'label'],
    [issue({ title: 'Prod down: payments outage' }), 'incident', 'keyword'],
    [issue({ title: 'Fix XSS in the comment form' }), 'security', 'keyword'],
    [issue({ title: 'Release PR for v2.3' }), 'release', 'keyword'],
    [issue({ title: 'Write the ADR for the queue' }), 'architecture', 'keyword'],
    [issue({ title: 'Add e2e tests for login' }), 'test', 'keyword'],
    [issue({ title: 'Update the README' }), 'docs', 'keyword'],
    [issue({ title: 'Add a widget' }), 'build', 'default'],
  ];
  for (const [i, cls, source] of cases) {
    const r = classifyWork(i, {});
    assert.equal(r.work_class, cls, `${i.title} ${JSON.stringify(i.labels)}`);
    assert.equal(r.source, source, `${i.title} source`);
  }
  assert.deepEqual(
    [classifyWork(issue({ labels: ['docs'] }), {}, { pass: 'review' }).work_class,
      classifyWork(issue({ labels: ['docs'] }), {}, { pass: 'review' }).source],
    ['review', 'pass'],
  );
  const seed = classifyWork(issue({ labels: ['docs'] }), {}, { seed: true });
  assert.equal(seed.work_class, 'architecture');
  assert.equal(seed.source, 'seed');
});

test('labels beat keywords; the class order breaks label ties; keywords match whole words', () => {
  assert.equal(classifyWork(issue({ title: 'Update docs', labels: ['security'] }), {}).work_class, 'security');
  assert.equal(classifyWork(issue({ labels: ['docs', 'incident'] }), {}).work_class, 'incident');
  // "latest" contains "test", "contest" too; neither is the word "test".
  assert.equal(classifyWork(issue({ title: 'Show the latest contest' }), {}).work_class, 'build');
});

test('priority precedence: label, then board, then class default, then p2', () => {
  const cases = [
    [issue({ labels: ['priority:p3'], priority: 'urgent' }), 'p3', 'label'],
    [issue({ labels: ['p1', 'p0'] }), 'p0', 'label'],
    [issue({ labels: ['Priority: P1', 'incident'] }), 'p1', 'label'],
    [issue({ priority: 'urgent' }), 'p0', 'board'],
    [issue({ priority: 'high', labels: ['incident'] }), 'p1', 'board'],
    [issue({ priority: 'medium' }), 'p2', 'board'],
    [issue({ priority: 'low' }), 'p3', 'board'],
    [issue({ priority: 'none', labels: ['incident'] }), 'p0', 'class'],
    [issue({ labels: ['security'] }), 'p1', 'class'],
    [issue({ labels: ['release'] }), 'p1', 'class'],
    [issue({ priority: 'none' }), 'p2', 'default'],
    [issue({}), 'p2', 'default'],
  ];
  for (const [i, p, src] of cases) {
    const r = classifyWork(i, {});
    assert.equal(r.priority, p, JSON.stringify(i));
    assert.equal(r.priority_source, src, JSON.stringify(i));
  }
});

test('tier_pin from model:/tier: labels; highest pin wins; premium pins make the work pinned', () => {
  for (const l of ['model:opus', 'model:fable', 'tier:premium']) {
    const r = classifyWork(issue({ labels: [l] }), {});
    assert.equal(r.tier_pin, 'premium', l);
    assert.equal(r.pinned, true, l);
  }
  assert.equal(classifyWork(issue({ labels: ['tier:economy', 'tier:standard'] }), {}).tier_pin, 'standard');
  const plain = classifyWork(issue(), {});
  assert.equal(plain.tier_pin, null);
  assert.equal(plain.pinned, false);
  assert.equal(classifyWork(issue({ labels: ['security'] }), {}).pinned, true);
});

test('WORK_CLASS_RULES overrides replace one class and keep the rest; new classes work', () => {
  const cfg = { WORK_CLASS_RULES: { docs: { labels: ['handbook'], priority: 'p3' }, research: { keywords: ['spike'] } } };
  assert.equal(classifyWork(issue({ labels: ['docs'] }), cfg).work_class, 'build');
  const hb = classifyWork(issue({ labels: ['handbook'] }), cfg);
  assert.deepEqual([hb.work_class, hb.priority], ['docs', 'p3']);
  assert.equal(classifyWork(issue({ title: 'Spike on caching' }), cfg).work_class, 'research');
  assert.equal(classifyWork(issue({ labels: ['incident'] }), cfg).work_class, 'incident');
  // Pre-parsed rules (what config.mjs hands over) are used as they are.
  assert.equal(classifyWork(issue({ labels: ['handbook'] }), { WORK_CLASS_RULES: parseWorkClassRules(cfg.WORK_CLASS_RULES) }).work_class, 'docs');
});

test('bad config fails closed (throws), at parse time and in classifyWork', () => {
  const bad = [
    'docs',
    ['docs'],
    { docs: 'x' },
    { docs: { labels: 'docs' } },
    { docs: { labels: [''] } },
    { docs: { keywords: [1] } },
    { docs: { priority: 'p9' } },
    { docs: { priority: 2 } },
    { docs: { pinned: 'yes' } },
    { docs: { lables: ['docs'] } },
    { 'Bad Name': { labels: ['x'] } },
    { build: null },
  ];
  for (const b of bad) {
    assert.throws(() => parseWorkClassRules(b), /WORK_CLASS_RULES/, JSON.stringify(b));
    assert.throws(() => classifyWork(issue(), { WORK_CLASS_RULES: b }), /WORK_CLASS_RULES/, JSON.stringify(b));
  }
  assert.throws(() => parseRouteConfig({ ROUTE_ENFORCEMENT: 'strict' }), /ROUTE_ENFORCEMENT/);
  assert.throws(() => parseRouteConfig({ ROUTE_UNAVAILABLE_PINNED: 'maybe' }), /ROUTE_UNAVAILABLE_PINNED/);
  assert.throws(() => parseRouteConfig({}, { AURIGA_ROUTE_ENFORCEMENT: 'on' }), /ROUTE_ENFORCEMENT/);
});

test('route config defaults and env override', () => {
  const d = parseRouteConfig({});
  assert.equal(d.ROUTE_ENFORCEMENT, 'advisory');
  assert.equal(d.ROUTE_UNAVAILABLE_PINNED, 'fallback');
  assert.deepEqual(Object.keys(d.WORK_CLASS_RULES.rules).sort(), Object.keys(DEFAULT_WORK_CLASS_RULES).sort());
  const e = parseRouteConfig({ ROUTE_ENFORCEMENT: 'off' }, { AURIGA_ROUTE_ENFORCEMENT: 'Enforced', AURIGA_ROUTE_UNAVAILABLE_PINNED: 'skip' });
  assert.equal(e.ROUTE_ENFORCEMENT, 'enforced');
  assert.equal(e.ROUTE_UNAVAILABLE_PINNED, 'skip');
});

test('core re-exports classifyWork', () => {
  assert.equal(core.classifyWork, classifyWork);
});
