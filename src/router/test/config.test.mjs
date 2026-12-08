// Tests for AURIGA_CONFIG-driven config loading (PANT-70).
// AC1: AURIGA_CONFIG unset -> all policy exports use hardcoded defaults
// AC2: partial config with only PROJECT_IDS -> PROJECT_IDS from file, rest from defaults
// AC3: malformed/unreadable AURIGA_CONFIG -> exits non-zero (fail-closed)
// AC4: AURIGA_INSTANCE_ID set -> every log line carries instance_id
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as cfg from '../lib/config.mjs';

// ---- AC1: default-identical resolution (policy keys in config.mjs) ----------

test('AC1: AURIGA_CONFIG unset - CAPS matches expected defaults', () => {
  assert.ok(typeof cfg.CAPS.perCyclePerAgent === 'number', 'perCyclePerAgent must be a number');
  assert.ok(typeof cfg.CAPS.perCycleTotal === 'number', 'perCycleTotal must be a number');
  assert.ok(typeof cfg.CAPS.sweepMs === 'number', 'sweepMs must be a number');
  assert.equal(cfg.CAPS.cycleMs, undefined, 'PANT-2102: no fixed cycle timer');
  assert.ok(typeof cfg.CAPS.verifyDelayMs === 'number', 'verifyDelayMs must be a number');
  assert.ok(typeof cfg.CAPS.perCycleReview === 'number', 'perCycleReview must be a number');
});

test('AC1: AURIGA_CONFIG unset - HUMAN_NAMES is array of strings', () => {
  assert.ok(Array.isArray(cfg.HUMAN_NAMES), 'HUMAN_NAMES must be an array');
  assert.ok(cfg.HUMAN_NAMES.every(n => typeof n === 'string'), 'all HUMAN_NAMES must be strings');
});

test('AC1: AURIGA_CONFIG unset - HIVE_LANE is a non-empty array', () => {
  assert.ok(Array.isArray(cfg.HIVE_LANE) && cfg.HIVE_LANE.length > 0, 'HIVE_LANE must be non-empty');
});

test('AC1: AURIGA_CONFIG unset - AGENTS contains expected built-in entries', () => {
  assert.ok(cfg.AGENTS['auriga-build'], 'auriga-build must exist in AGENTS');
  assert.ok(cfg.AGENTS['auriga-review'], 'auriga-review must exist in AGENTS');
  assert.ok(cfg.AGENTS['mnemosyne-dev'], 'mnemosyne-dev must exist in AGENTS');
});

// GH #79 regression: auriga-review's id was hardcoded stale (verified against
// the wrong, old Multica workspace) AND config.mjs used to add this entry via
// an unconditional `AGENTS['auriga-review'] = {...}` mutation AFTER
// config-substrate.mjs's AGENTS object was already built — silently stomping
// any future tenant-scoped override. It now lives directly in
// config-substrate.mjs's AGENTS default, like every other agent.
test('GH #79: auriga-review carries the live-reverified id, not the stale default', () => {
  assert.equal(cfg.AGENTS['auriga-review'].id, '7545f9ad-41da-4bd9-9674-f0dc223236b9');
  assert.notEqual(cfg.AGENTS['auriga-review'].id, 'c5beb33c-2a6d-4f78-960a-73966f184506');
});

test('GH #79: every review-lane name in REVIEW_LANE resolves to a real AGENTS entry with an id', () => {
  for (const name of cfg.REVIEW_LANE) {
    assert.ok(cfg.AGENTS[name], `REVIEW_LANE name "${name}" must exist in AGENTS`);
    assert.ok(cfg.AGENTS[name].id, `AGENTS["${name}"] must carry a real id`);
  }
});

test('AC1: PROJECT_IDS is an array (registry-derived when AURIGA_CONFIG unset)', () => {
  assert.ok(Array.isArray(cfg.PROJECT_IDS), 'PROJECT_IDS must be an array');
});

// ---- AC2: partial override --------------------------------------------------

function spawnWithConfig(configJson, script) {
  const cfgPath = path.join(os.tmpdir(), `auriga-test-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(cfgPath, JSON.stringify(configJson), 'utf8');
  try {
    return spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
      env: { ...process.env, AURIGA_CONFIG: cfgPath },
      encoding: 'utf8',
    });
  } finally {
    fs.unlinkSync(cfgPath);
  }
}

const PARTIAL_SCRIPT = `
import * as cfg from ${JSON.stringify(new URL('../lib/config.mjs', import.meta.url).pathname)};
console.log(JSON.stringify({
  PROJECT_IDS: cfg.PROJECT_IDS,
  HIVE_LANE: cfg.HIVE_LANE,
}));
`;

const DEFAULT_HIVE_LANE = ['auriga-build', 'mnemosyne-dev', 'votum-dev'];

test('AC2: partial config naming only PROJECT_IDS overrides that key, others use defaults', () => {
  const overrideIds = ['override-id-1', 'override-id-2'];
  const result = spawnWithConfig({ PROJECT_IDS: overrideIds }, PARTIAL_SCRIPT);
  assert.equal(result.status, 0, `child exited ${result.status}: ${result.stderr}`);
  const out = JSON.parse(result.stdout.trim());
  assert.deepEqual(out.PROJECT_IDS, overrideIds, 'PROJECT_IDS should come from config file');
  assert.deepEqual(out.HIVE_LANE, DEFAULT_HIVE_LANE, 'HIVE_LANE should fall back to default');
});

test('AC2: PROJECT_IDS order in override is preserved (array order load-bearing)', () => {
  const overrideIds = ['z-last', 'a-first', 'm-middle'];
  const result = spawnWithConfig({ PROJECT_IDS: overrideIds }, PARTIAL_SCRIPT);
  assert.equal(result.status, 0, `child exited ${result.status}: ${result.stderr}`);
  const out = JSON.parse(result.stdout.trim());
  assert.deepEqual(out.PROJECT_IDS, overrideIds);
});

// ---- PANT-261 regression: tenant-scoped AGENTS + lane override -------------
//
// pantheon-v2's scripts/generate-auriga-configs.ts (buildTenantConfig(), PANT-261)
// now emits AGENTS/HIVE_LANE/DEFAULT_LANE/REVIEW_LANE for a tenant with a real
// lane-agent override configured, on top of the PROJECT_IDS this generator
// already emitted before. This test proves that EXACT combined shape (as
// pantheon-v2 will actually produce it for firefly-events) resolves via THIS
// module's already-generic `_ext.<KEY> ?? <default>` mechanism (PANT-70) with
// no consumer-side code change here -- and, just as important, that none of
// Pantheon's own hardcoded agent names/ids (minerva-dev, auriga-review, ...)
// leak into a tenant-scoped instance's resolved AGENTS map once a full
// override is supplied. This is the real bug diagnosed live: a tenant-scoped
// Auriga container was dispatching to Pantheon's own agent ids because the
// generator only ever sent PROJECT_IDS, never AGENTS/lane overrides.
const FIREFLY_EVENTS_TENANT_CONFIG = {
  PROJECT_IDS: ['ffe-project-1'],
  AGENTS: {
    'flayr-build': {
      id: '0536e2a3-c01b-4525-850a-95d6a564dcc1',
      runtime: 'claude',
      maxInflight: 2,
      repo: 'firefly-events/flayr',
    },
    'flayr-review': {
      id: '62c4ff7c-2d3c-4743-bcb7-8f394de84807',
      runtime: 'claude-review',
      maxInflight: 1,
      repo: null,
    },
  },
  HIVE_LANE: ['flayr-build'],
  DEFAULT_LANE: ['flayr-build'],
  REVIEW_LANE: ['flayr-review'],
};

const FULL_OVERRIDE_SCRIPT = `
import * as cfg from ${JSON.stringify(new URL('../lib/config.mjs', import.meta.url).pathname)};
console.log(JSON.stringify({
  PROJECT_IDS: cfg.PROJECT_IDS,
  AGENTS: cfg.AGENTS,
  HIVE_LANE: cfg.HIVE_LANE,
  DEFAULT_LANE: cfg.DEFAULT_LANE,
  REVIEW_LANE: cfg.REVIEW_LANE,
}));
`;

test('PANT-261: a full tenant lane-agent override (pantheon-v2\'s real emitted shape) resolves exactly, with no Pantheon-default agent leaking through', () => {
  const result = spawnWithConfig(FIREFLY_EVENTS_TENANT_CONFIG, FULL_OVERRIDE_SCRIPT);
  assert.equal(result.status, 0, `child exited ${result.status}: ${result.stderr}`);
  const out = JSON.parse(result.stdout.trim());

  assert.deepEqual(out.PROJECT_IDS, FIREFLY_EVENTS_TENANT_CONFIG.PROJECT_IDS);
  assert.deepEqual(out.AGENTS, FIREFLY_EVENTS_TENANT_CONFIG.AGENTS);
  assert.deepEqual(out.HIVE_LANE, ['flayr-build']);
  assert.deepEqual(out.DEFAULT_LANE, ['flayr-build']);
  assert.deepEqual(out.REVIEW_LANE, ['flayr-review']);

  // The real bug: Pantheon's own default agents (and their real Multica ids) must NOT
  // be present at all once a tenant supplies its own full AGENTS override -- this map
  // replaces, not merges with, the default (see config-substrate.mjs's `_ext.AGENTS ??`).
  assert.ok(!('minerva-dev' in out.AGENTS), 'minerva-dev must not leak into a tenant-scoped AGENTS override');
  assert.ok(!('auriga-review' in out.AGENTS), 'auriga-review must not leak into a tenant-scoped AGENTS override');
  assert.ok(!('auriga-build' in out.AGENTS), 'auriga-build must not leak into a tenant-scoped AGENTS override');

  // And every lane name resolves to a real entry in the (overridden) AGENTS map --
  // the same self-consistency guarantee GH #79's regression test already holds Auriga's
  // own hardcoded default to.
  for (const lane of [out.HIVE_LANE, out.DEFAULT_LANE, out.REVIEW_LANE]) {
    for (const name of lane) {
      assert.ok(out.AGENTS[name], `lane name "${name}" must resolve to a real AGENTS entry`);
      assert.ok(out.AGENTS[name].id, `AGENTS["${name}"] must carry a real id`);
    }
  }
});

// ---- GH #248 / PANT-935: RUNTIME_CAP['claude-review'] must not stomp _ext ----
//
// lib/config.mjs registers the 'claude-review' runtime bucket AFTER
// config-substrate.mjs's `_ext.RUNTIME_CAP ?? {...}`. It used to assign it
// unconditionally (`= 1`), so an operator-set AURIGA_CONFIG value was silently
// reverted to 1 -- review throughput stayed pinned at one per tenant.
const RUNTIME_CAP_SCRIPT = `
import * as cfg from ${JSON.stringify(new URL('../lib/config.mjs', import.meta.url).pathname)};
console.log(JSON.stringify({ RUNTIME_CAP: cfg.RUNTIME_CAP }));
`;

test('GH #248: AURIGA_CONFIG RUNTIME_CAP["claude-review"] wins over the policy default', () => {
  const ext = { RUNTIME_CAP: { claude: 4, codex: 4, opencode: 3, 'claude-review': 2 } };
  const result = spawnWithConfig(ext, RUNTIME_CAP_SCRIPT);
  assert.equal(result.status, 0, `child exited ${result.status}: ${result.stderr}`);
  const out = JSON.parse(result.stdout.trim());
  assert.deepEqual(out.RUNTIME_CAP, ext.RUNTIME_CAP);
});

test('GH #248: AURIGA_CONFIG RUNTIME_CAP without "claude-review" still gets the default bucket of 1', () => {
  const ext = { RUNTIME_CAP: { claude: 4, codex: 4 } };
  const result = spawnWithConfig(ext, RUNTIME_CAP_SCRIPT);
  assert.equal(result.status, 0, `child exited ${result.status}: ${result.stderr}`);
  const out = JSON.parse(result.stdout.trim());
  assert.deepEqual(out.RUNTIME_CAP, { claude: 4, codex: 4, 'claude-review': 1 });
});

test('GH #248: AURIGA_CONFIG unset - RUNTIME_CAP["claude-review"] defaults to 1', () => {
  assert.equal(cfg.RUNTIME_CAP['claude-review'], 1);
});

// ---- AC3: fail-closed on bad AURIGA_CONFIG ----------------------------------

function spawnBadConfig(cfgContent) {
  const cfgPath = path.join(os.tmpdir(), `auriga-bad-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  if (cfgContent !== null) fs.writeFileSync(cfgPath, cfgContent, 'utf8');
  const target = cfgContent === null ? '/no/such/path/does-not-exist-xyz.json' : cfgPath;
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval',
    `import * as cfg from ${JSON.stringify(new URL('../lib/config.mjs', import.meta.url).pathname)}; console.log('loaded');`
  ], {
    env: { ...process.env, AURIGA_CONFIG: target },
    encoding: 'utf8',
  });
  if (cfgContent !== null) { try { fs.unlinkSync(cfgPath); } catch {} }
  return result;
}

test('AC3: unreadable AURIGA_CONFIG exits non-zero (never dispatches)', () => {
  const result = spawnBadConfig(null);
  assert.notEqual(result.status, 0, 'must exit non-zero on unreadable config');
  assert.ok(!result.stdout.includes('loaded'), 'must NOT reach dispatch code');
  assert.ok(result.stderr.includes('AURIGA_CONFIG'), 'error must name the env var');
});

test('AC3: malformed JSON in AURIGA_CONFIG exits non-zero (never dispatches)', () => {
  const result = spawnBadConfig('{ bad json ]]]');
  assert.notEqual(result.status, 0, 'must exit non-zero on malformed JSON');
  assert.ok(!result.stdout.includes('loaded'), 'must NOT reach dispatch code');
});

test('AC3: JSON array in AURIGA_CONFIG exits non-zero (must be object)', () => {
  const result = spawnBadConfig('["a","b"]');
  assert.notEqual(result.status, 0, 'must exit non-zero when config is not an object');
  assert.ok(!result.stdout.includes('loaded'), 'must NOT reach dispatch code');
});

// ---- AC4: AURIGA_INSTANCE_ID stamped on every log line ----------------------

test('AC4: AURIGA_INSTANCE_ID appears in every log line emitted', () => {
  const logPath = path.join(os.tmpdir(), `auriga-log-test-${Date.now()}.jsonl`);
  const result = spawnSync(process.execPath, ['src/router/auriga-router.mjs', '--once', '--dry-run'], {
    env: {
      ...process.env,
      AURIGA_INSTANCE_ID: 'test-instance-42',
      AURIGA_TENANT_ID: 'test-tenant-99',
      AURIGA_LOG: logPath,
      AURIGA_PIDFILE: path.join(os.tmpdir(), `auriga-pid-test-${Date.now()}.pid`),
    },
    cwd: new URL('../../..', import.meta.url).pathname,
    encoding: 'utf8',
    timeout: 15000,
  });

  const lines = [];
  try {
    const raw = fs.readFileSync(logPath, 'utf8');
    for (const line of raw.split('\n').filter(Boolean)) {
      try { lines.push(JSON.parse(line)); } catch { /* skip unparseable */ }
    }
  } catch { /* log file may not exist if router failed very early */ }

  for (const line of (result.stdout || '').split('\n').filter(Boolean)) {
    try { lines.push(JSON.parse(line)); } catch { /* skip */ }
  }

  assert.ok(lines.length > 0, 'expected at least one JSONL log line from the router');
  for (const rec of lines) {
    assert.equal(rec.instance_id, 'test-instance-42', `log line missing instance_id: ${JSON.stringify(rec)}`);
    assert.equal(rec.tenant_id, 'test-tenant-99', `log line missing tenant_id: ${JSON.stringify(rec)}`);
  }

  try { fs.unlinkSync(logPath); } catch {}
});
