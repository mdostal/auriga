import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { TOKENS_PATH, build } from './build-tokens.mjs';

const tokens = JSON.parse(fs.readFileSync(TOKENS_PATH, 'utf8'));

function parse(color) {
  if (color.startsWith('#')) {
    const h = color.slice(1);
    return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)).concat(1);
  }
  const [r, g, b, a = 1] = color.match(/[\d.]+/g).map(Number);
  return [r, g, b, a];
}
const over = (fg, bg) => {
  const [r, g, b, a] = parse(fg);
  const base = parse(bg);
  return [0, 1, 2].map((i) => r * 0 + [r, g, b][i] * a + base[i] * (1 - a)).concat(1);
};
const lum = ([r, g, b]) => {
  const f = (c) => ((c /= 255) <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
};
const ratio = (a, b) => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};
const value = (theme, key) => tokens.color[theme][key].$value;

for (const theme of ['night', 'day']) {
  const surfaces = ['bg-void', 'bg-plate', 'bg-plate-raised', 'bg-inset'];
  const text = ['ink-1', 'ink-2', 'ink-3', 'capella', 'star-done', 'star-pending', 'star-progress', 'star-planning', 'nova-high', 'nova-mid', 'nova-low'];

  test(`${theme}: every text colour reaches WCAG AA (4.5:1) on every surface`, () => {
    for (const s of surfaces) {
      for (const t of text) {
        const r = ratio(parse(value(theme, t)), parse(value(theme, s)));
        assert.ok(r >= 4.5, `${t} on ${s} is ${r.toFixed(2)}:1`);
      }
    }
  });

  test(`${theme}: status text stays readable on its own tinted badge`, () => {
    for (const name of ['star-done', 'star-pending', 'star-progress', 'star-planning', 'nova-high', 'nova-mid', 'nova-low', 'capella']) {
      for (const s of surfaces) {
        const bg = over(value(theme, `${name}-soft`) ?? value(theme, 'capella-soft'), value(theme, s));
        const r = ratio(parse(value(theme, name)), bg);
        assert.ok(r >= 4.5, `${name} on ${name}-soft over ${s} is ${r.toFixed(2)}:1`);
      }
    }
  });

  test(`${theme}: the Capella button label reaches AA`, () => {
    const r = ratio(parse(value(theme, 'on-capella')), parse(value(theme, 'capella')));
    assert.ok(r >= 4.5, `on-capella on capella is ${r.toFixed(2)}:1`);
  });
}

test('night and day define the same token names', () => {
  assert.deepEqual(Object.keys(tokens.color.night).sort(), Object.keys(tokens.color.day).sort());
});

test('generated CSS files match tokens.json (run node scripts/build-tokens.mjs)', () => {
  assert.deepEqual(build({ check: true }), []);
});
