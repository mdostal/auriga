// Tests for lib/review-squad.mjs (t011 decomposition) — the module's own
// direct contract test (core.test.mjs already covers these functions
// extensively via core.mjs's re-export).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SQUAD_RULES, reviewSquadPlan, squadPlanSummary } from '../lib/review-squad.mjs';

test('reviewSquadPlan: a UI signal wins -> full squad + Playwright', () => {
  const plan = reviewSquadPlan({ title: 'Add a new dashboard button', description: '' }, {});
  assert.equal(plan.tier, 'full');
  assert.equal(plan.playwright, true);
  assert.equal(plan.perspectives.ux, true);
});

test('reviewSquadPlan: a light-only signal (docs/chore) with no backend signal -> technical+qa only', () => {
  const plan = reviewSquadPlan({ title: 'Update README typo', description: '' }, {});
  assert.equal(plan.tier, 'light');
  assert.equal(plan.perspectives.product, false);
  assert.equal(plan.perspectives.ux, false);
});

test('reviewSquadPlan: a backend signal with no UI -> product+technical+qa, no ux', () => {
  const plan = reviewSquadPlan({ title: 'Add a new API endpoint', description: '' }, {});
  assert.equal(plan.tier, 'backend');
  assert.equal(plan.perspectives.ux, false);
  assert.equal(plan.perspectives.product, true);
});

test('reviewSquadPlan: no decisive signal -> standard (full four, safe default)', () => {
  const plan = reviewSquadPlan({ title: 'Some vague ticket', description: '' }, {});
  assert.equal(plan.tier, 'standard');
  assert.equal(plan.perspectives.ux, true);
});

test('reviewSquadPlan: works with the built-in DEFAULT_SQUAD_RULES when cfg has none', () => {
  const plan = reviewSquadPlan({ title: 'ui component work' }, {});
  assert.deepEqual(Object.keys(plan.perspectives).sort(), ['product', 'qa', 'technical', 'ux']);
  assert.ok(DEFAULT_SQUAD_RULES.ui.includes('ui'));
});

test('squadPlanSummary: renders enabled perspectives + qa/Playwright tag', () => {
  const plan = reviewSquadPlan({ title: 'new UI page' }, {});
  const summary = squadPlanSummary(plan);
  assert.match(summary, /squad\[full\]/);
  assert.match(summary, /qa\+Playwright/);
});

// ---- PANT-1794: rigor integration -------------------------------------------

test('reviewSquadPlan: default rigor -> no independent_review', () => {
  const plan = reviewSquadPlan({ title: 'Add a new API endpoint' }, {});
  assert.equal(plan.rigor, 'default');
  assert.equal(plan.independent_review, false);
});

test('reviewSquadPlan: quick rigor -> no independent_review', () => {
  const plan = reviewSquadPlan({ title: 'Add a new API endpoint', description: 'rigor: quick' }, {});
  assert.equal(plan.rigor, 'quick');
  assert.equal(plan.independent_review, false);
});

test('reviewSquadPlan: careful rigor -> independent_review=true', () => {
  const plan = reviewSquadPlan({ title: 'Add a new API endpoint', description: 'rigor: careful' }, {});
  assert.equal(plan.rigor, 'careful');
  assert.equal(plan.independent_review, true);
});

test('reviewSquadPlan: careful rigor from metadata', () => {
  const plan = reviewSquadPlan({ title: 'Fix bug', metadata: { rigor: 'careful' } }, {});
  assert.equal(plan.rigor, 'careful');
  assert.equal(plan.independent_review, true);
});

test('reviewSquadPlan: repo default rigor is used', () => {
  const cfg = { RIGOR_DEFAULTS: { 'proj-1': 'careful' } };
  const plan = reviewSquadPlan({ title: 'Fix bug', project_id: 'proj-1' }, cfg);
  assert.equal(plan.rigor, 'careful');
  assert.equal(plan.independent_review, true);
});

test('reviewSquadPlan: explicit rigor overrides repo default', () => {
  const cfg = { RIGOR_DEFAULTS: { 'proj-1': 'careful' } };
  const plan = reviewSquadPlan({ title: 'Fix bug', project_id: 'proj-1', description: 'rigor: quick' }, cfg);
  assert.equal(plan.rigor, 'quick');
  assert.equal(plan.independent_review, false);
});

test('reviewSquadPlan: rigor does not change tier classification', () => {
  const quick = reviewSquadPlan({ title: 'Add a dashboard button', description: 'rigor: quick' }, {});
  const careful = reviewSquadPlan({ title: 'Add a dashboard button', description: 'rigor: careful' }, {});
  assert.equal(quick.tier, careful.tier, 'rigor does not affect tier');
  assert.deepEqual(quick.perspectives, careful.perspectives, 'rigor does not affect perspectives');
});

test('reviewSquadPlan: required checks apply at every rigor level', () => {
  // Required repository checks, approval rules and merge policy apply at every
  // level — rigor scales the *extra* verification, never the floor. The plan
  // always includes technical + qa perspectives regardless of rigor.
  for (const level of ['quick', 'default', 'careful']) {
    const plan = reviewSquadPlan({ title: 'Fix a bug', description: `rigor: ${level}` }, {});
    assert.equal(plan.perspectives.technical, true, `${level}: technical always on`);
    assert.equal(plan.perspectives.qa, true, `${level}: qa always on`);
  }
});

test('squadPlanSummary: includes rigor level', () => {
  const plan = reviewSquadPlan({ title: 'new UI page', description: 'rigor: careful' }, {});
  const summary = squadPlanSummary(plan);
  assert.match(summary, /rigor\[careful\]/);
  assert.match(summary, /independent-review/);
});

test('squadPlanSummary: quick rigor omits independent-review', () => {
  const plan = reviewSquadPlan({ title: 'new UI page', description: 'rigor: quick' }, {});
  const summary = squadPlanSummary(plan);
  assert.match(summary, /rigor\[quick\]/);
  assert.ok(!summary.includes('independent-review'));
});
