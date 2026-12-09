// PANT-1794: tests for lib/rigor.mjs — three task rigor levels.
// Covers: explicit setting (metadata/description/label), repository default,
// Default fallback, precedence, helper predicates, and metadata stamping.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  RIGOR_LEVELS, DEFAULT_RIGOR, RIGOR_METADATA_KEY, RIGOR_REASON_METADATA_KEY,
  explicitRigor, repoDefaultRigor, resolveRigor, rigorMetadata, rigorSummary,
  requiresIndependentReview, requiresChangedViewEvidence, requiresFullTests,
} from '../lib/rigor.mjs';

// ---- constants --------------------------------------------------------------

test('RIGOR_LEVELS contains exactly quick, default, careful', () => {
  assert.deepEqual([...RIGOR_LEVELS], ['quick', 'default', 'careful']);
});

test('DEFAULT_RIGOR is default', () => {
  assert.equal(DEFAULT_RIGOR, 'default');
});

// ---- explicitRigor: metadata ------------------------------------------------

test('explicitRigor: reads from issue metadata', () => {
  assert.equal(explicitRigor({ metadata: { rigor: 'quick' } }), 'quick');
  assert.equal(explicitRigor({ metadata: { rigor: 'careful' } }), 'careful');
  assert.equal(explicitRigor({ metadata: { rigor: 'default' } }), 'default');
});

test('explicitRigor: metadata is case-insensitive', () => {
  assert.equal(explicitRigor({ metadata: { rigor: 'Quick' } }), 'quick');
  assert.equal(explicitRigor({ metadata: { rigor: 'CAREFUL' } }), 'careful');
});

test('explicitRigor: metadata with invalid value returns null', () => {
  assert.equal(explicitRigor({ metadata: { rigor: 'extreme' } }), null);
  assert.equal(explicitRigor({ metadata: { rigor: '' } }), null);
  assert.equal(explicitRigor({ metadata: { rigor: 42 } }), null);
});

// ---- explicitRigor: description line ----------------------------------------

test('explicitRigor: reads rigor from description line', () => {
  assert.equal(explicitRigor({ description: 'rigor: quick' }), 'quick');
  assert.equal(explicitRigor({ description: 'Some text\nrigor: careful\nMore text' }), 'careful');
  assert.equal(explicitRigor({ description: '  rigor: default  ' }), 'default');
});

test('explicitRigor: description line is case-insensitive', () => {
  assert.equal(explicitRigor({ description: 'Rigor: Quick' }), 'quick');
  assert.equal(explicitRigor({ description: 'RIGOR: CAREFUL' }), 'careful');
});

test('explicitRigor: description with invalid rigor value returns null', () => {
  assert.equal(explicitRigor({ description: 'rigor: extreme' }), null);
  assert.equal(explicitRigor({ description: 'rigor:' }), null);
});

// ---- explicitRigor: labels --------------------------------------------------

test('explicitRigor: reads rigor from string labels', () => {
  assert.equal(explicitRigor({ labels: ['rigor:quick'] }), 'quick');
  assert.equal(explicitRigor({ labels: ['rigor:careful'] }), 'careful');
});

test('explicitRigor: reads rigor from label objects', () => {
  assert.equal(explicitRigor({ labels: [{ name: 'rigor:quick' }] }), 'quick');
  assert.equal(explicitRigor({ labels: [{ name: 'rigor:careful' }] }), 'careful');
});

test('explicitRigor: label is case-insensitive', () => {
  assert.equal(explicitRigor({ labels: ['Rigor:Quick'] }), 'quick');
  assert.equal(explicitRigor({ labels: [{ name: 'RIGOR:CAREFUL' }] }), 'careful');
});

// ---- explicitRigor: precedence ----------------------------------------------

test('explicitRigor: metadata takes precedence over description', () => {
  const issue = { metadata: { rigor: 'careful' }, description: 'rigor: quick' };
  assert.equal(explicitRigor(issue), 'careful');
});

test('explicitRigor: metadata takes precedence over labels', () => {
  const issue = { metadata: { rigor: 'careful' }, labels: ['rigor:quick'] };
  assert.equal(explicitRigor(issue), 'careful');
});

test('explicitRigor: description takes precedence over labels', () => {
  const issue = { description: 'rigor: careful', labels: ['rigor:quick'] };
  assert.equal(explicitRigor(issue), 'careful');
});

test('explicitRigor: returns null for empty issue', () => {
  assert.equal(explicitRigor({}), null);
  assert.equal(explicitRigor(), null);
});

// ---- repoDefaultRigor -------------------------------------------------------

test('repoDefaultRigor: reads from cfg.RIGOR_DEFAULTS by project_id', () => {
  const cfg = { RIGOR_DEFAULTS: { 'proj-1': 'careful', 'proj-2': 'quick' } };
  assert.equal(repoDefaultRigor({ project_id: 'proj-1' }, cfg), 'careful');
  assert.equal(repoDefaultRigor({ project_id: 'proj-2' }, cfg), 'quick');
});

test('repoDefaultRigor: returns null when project has no default', () => {
  const cfg = { RIGOR_DEFAULTS: { 'proj-1': 'careful' } };
  assert.equal(repoDefaultRigor({ project_id: 'proj-99' }, cfg), null);
});

test('repoDefaultRigor: returns null when cfg has no RIGOR_DEFAULTS', () => {
  assert.equal(repoDefaultRigor({ project_id: 'proj-1' }, {}), null);
  assert.equal(repoDefaultRigor({ project_id: 'proj-1' }), null);
});

test('repoDefaultRigor: returns null when issue has no project_id', () => {
  const cfg = { RIGOR_DEFAULTS: { 'proj-1': 'careful' } };
  assert.equal(repoDefaultRigor({}, cfg), null);
});

test('repoDefaultRigor: ignores invalid level in config', () => {
  const cfg = { RIGOR_DEFAULTS: { 'proj-1': 'extreme' } };
  assert.equal(repoDefaultRigor({ project_id: 'proj-1' }, cfg), null);
});

// ---- resolveRigor: precedence chain -----------------------------------------

test('resolveRigor: explicit setting wins over repo default', () => {
  const issue = { project_id: 'proj-1', metadata: { rigor: 'quick' } };
  const cfg = { RIGOR_DEFAULTS: { 'proj-1': 'careful' } };
  const r = resolveRigor(issue, cfg);
  assert.equal(r.level, 'quick');
  assert.equal(r.source, 'explicit');
});

test('resolveRigor: repo default wins over fallback', () => {
  const issue = { project_id: 'proj-1' };
  const cfg = { RIGOR_DEFAULTS: { 'proj-1': 'careful' } };
  const r = resolveRigor(issue, cfg);
  assert.equal(r.level, 'careful');
  assert.equal(r.source, 'repo');
});

test('resolveRigor: falls back to default when nothing is set', () => {
  const r = resolveRigor({}, {});
  assert.equal(r.level, 'default');
  assert.equal(r.source, 'fallback');
});

test('resolveRigor: explicit from description', () => {
  const r = resolveRigor({ description: 'rigor: careful' });
  assert.equal(r.level, 'careful');
  assert.equal(r.source, 'explicit');
});

test('resolveRigor: explicit from label', () => {
  const r = resolveRigor({ labels: ['rigor:quick'] });
  assert.equal(r.level, 'quick');
  assert.equal(r.source, 'explicit');
});

test('resolveRigor: reason describes the source', () => {
  assert.match(resolveRigor({ metadata: { rigor: 'quick' } }).reason, /task declares rigor: quick/);
  assert.match(resolveRigor({ project_id: 'p' }, { RIGOR_DEFAULTS: { p: 'careful' } }).reason, /repository default: careful/);
  assert.match(resolveRigor({}).reason, /Default fallback/);
});

// ---- rigorMetadata ----------------------------------------------------------

test('rigorMetadata: stamps level and reason', () => {
  const resolved = { level: 'careful', source: 'explicit', reason: 'task declares rigor: careful' };
  const meta = rigorMetadata(resolved);
  assert.equal(meta[RIGOR_METADATA_KEY], 'careful');
  assert.equal(meta[RIGOR_REASON_METADATA_KEY], 'task declares rigor: careful');
});

// ---- rigorSummary -----------------------------------------------------------

test('rigorSummary: renders level, source, and reason', () => {
  const s = rigorSummary({ level: 'quick', source: 'explicit', reason: 'task declares rigor: quick' });
  assert.match(s, /rigor\[quick\]/);
  assert.match(s, /explicit/);
  assert.match(s, /task declares rigor: quick/);
});

// ---- helper predicates ------------------------------------------------------

test('requiresIndependentReview: only careful', () => {
  assert.equal(requiresIndependentReview('careful'), true);
  assert.equal(requiresIndependentReview('default'), false);
  assert.equal(requiresIndependentReview('quick'), false);
});

test('requiresChangedViewEvidence: default and careful', () => {
  assert.equal(requiresChangedViewEvidence('careful'), true);
  assert.equal(requiresChangedViewEvidence('default'), true);
  assert.equal(requiresChangedViewEvidence('quick'), false);
});

test('requiresFullTests: default and careful', () => {
  assert.equal(requiresFullTests('careful'), true);
  assert.equal(requiresFullTests('default'), true);
  assert.equal(requiresFullTests('quick'), false);
});

// ---- all three levels on equivalent tasks -----------------------------------

test('all three levels resolve correctly on equivalent tasks', () => {
  const base = { title: 'Fix the widget', description: 'A bug fix', project_id: 'proj-1' };
  const cfg = { RIGOR_DEFAULTS: {} };

  const quick = resolveRigor({ ...base, description: 'rigor: quick\nA bug fix' }, cfg);
  assert.equal(quick.level, 'quick');
  assert.equal(requiresIndependentReview(quick.level), false);
  assert.equal(requiresFullTests(quick.level), false);

  const def = resolveRigor({ ...base }, cfg);
  assert.equal(def.level, 'default');
  assert.equal(requiresIndependentReview(def.level), false);
  assert.equal(requiresFullTests(def.level), true);

  const careful = resolveRigor({ ...base, metadata: { rigor: 'careful' } }, cfg);
  assert.equal(careful.level, 'careful');
  assert.equal(requiresIndependentReview(careful.level), true);
  assert.equal(requiresFullTests(careful.level), true);
});

// ---- edge cases -------------------------------------------------------------

test('resolveRigor: null/undefined issue returns fallback', () => {
  assert.equal(resolveRigor(null).level, 'default');
  assert.equal(resolveRigor(undefined).level, 'default');
});

test('resolveRigor: null/undefined cfg returns fallback', () => {
  assert.equal(resolveRigor({}, null).level, 'default');
  assert.equal(resolveRigor({}, undefined).level, 'default');
});
