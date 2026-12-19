#!/usr/bin/env node
// Generates the dashboard's and the Pages site's CSS custom properties from
// the W3C design tokens in .pHive/brand/tokens.json, so the tokens are the
// single source of truth and cannot drift from what ships.
//
//   node scripts/build-tokens.mjs          write both CSS files
//   node scripts/build-tokens.mjs --check  exit 1 if either file is stale
//
// Night is the default theme. Day applies for prefers-color-scheme: light, and
// either one can be forced with <html data-theme="dark|light">.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const TOKENS_PATH = path.join(ROOT, '.pHive/brand/tokens.json');
export const OUTPUTS = [
  path.join(ROOT, 'src/ui/src/tokens.css'),
  path.join(ROOT, 'docs/docs/assets/auriga-tokens.css'),
];

const unit = (v) => (Array.isArray(v) ? v.map((x) => (/\s/.test(x) ? `'${x}'` : x)).join(', ') : v);

function declarations(group, prefix = '') {
  return Object.entries(group)
    .filter(([key]) => !key.startsWith('$'))
    .map(([key, token]) => `${prefix}--${key}: ${token.$value};`);
}

export function renderTokens(tokens) {
  const night = declarations(tokens.color.night);
  const day = declarations(tokens.color.day);
  const indent = (lines, n) => lines.map((l) => ' '.repeat(n) + l).join('\n');
  const font = Object.entries(tokens.font)
    .filter(([k]) => !k.startsWith('$'))
    .map(([k, t]) => `--font-${k}: ${unit(t.$value)};`);
  const steps = Object.entries(tokens.size).filter(([k]) => !k.startsWith('$')).map(([k, t]) => `--${k}: ${t.$value};`);
  const space = Object.entries(tokens.space).filter(([k]) => !k.startsWith('$')).map(([k, t]) => `--space-${k}: ${t.$value};`);
  const radius = Object.entries(tokens.radius).filter(([k]) => !k.startsWith('$')).map(([k, t]) => `--radius-${k}: ${t.$value};`);
  const dur = Object.entries(tokens.duration).filter(([k]) => !k.startsWith('$')).map(([k, t]) => `--dur-${k}: ${t.$value};`);
  const ease = Object.entries(tokens.easing).filter(([k]) => !k.startsWith('$')).map(([k, t]) => `--ease-${k}: cubic-bezier(${t.$value.join(', ')});`);
  return `/* GENERATED from .pHive/brand/tokens.json by scripts/build-tokens.mjs. Do not edit by hand. */
:root {
  color-scheme: dark;
${indent(night, 2)}
${indent(font, 2)}
${indent(steps, 2)}
${indent(space, 2)}
${indent(radius, 2)}
${indent(dur, 2)}
${indent(ease, 2)}
}

:root[data-theme='dark'] {
  color-scheme: dark;
${indent(night, 2)}
}

@media (prefers-color-scheme: light) {
  :root:not([data-theme='dark']) {
    color-scheme: light;
${indent(day, 4)}
  }
}

:root[data-theme='light'] {
  color-scheme: light;
${indent(day, 2)}
}
`;
}

export function build({ check = false } = {}) {
  const css = renderTokens(JSON.parse(fs.readFileSync(TOKENS_PATH, 'utf8')));
  const stale = [];
  for (const out of OUTPUTS) {
    const current = fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : null;
    if (current === css) continue;
    if (check) stale.push(path.relative(ROOT, out));
    else fs.writeFileSync(out, css);
  }
  return stale;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const check = process.argv.includes('--check');
  const stale = build({ check });
  if (stale.length) {
    console.error(`stale token CSS (run node scripts/build-tokens.mjs): ${stale.join(', ')}`);
    process.exit(1);
  }
  console.log(check ? 'token CSS is up to date' : 'token CSS written');
}
