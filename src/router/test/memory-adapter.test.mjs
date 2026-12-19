// Tests for lib/adapters/mnemosyne/memory.mjs (real, HTTP+CLI-fallback
// implementation) and lib/adapters/stub/memory.mjs (in-memory test double)
// against MOCKED fetch/execFile — no live Mnemosyne service or CLI is ever
// invoked, matching this repo's standing "no live [external system] testing"
// rule.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMnemosyneMemoryAdapter } from '../lib/adapters/mnemosyne/memory.mjs';
import { createStubMemoryAdapter } from '../lib/adapters/stub/memory.mjs';
import { createPantheonMemoryAdapter } from '../lib/adapters/pantheon-v2-l2/memory.mjs';
import { OPERATOR_TOKEN_HEADER } from '../lib/adapters/pantheon-v2-l2/operator-token.mjs';

function fakeFetchOk(json) {
  return async () => ({ ok: true, json: async () => json });
}
function fakeFetchFail(status = 500, body = { error: 'boom' }) {
  return async () => ({ ok: false, status, json: async () => body });
}
function fakeFetchThrows() {
  return async () => { throw new Error('network down'); };
}

// ---- createPantheonMemoryAdapter (core-api /api/memory/*, PANT-2104) --------

function recordingFetch(responses) {
  const calls = [];
  const queue = [...responses];
  const fetchFn = async (url, init) => {
    calls.push({ url, init, body: init && init.body ? JSON.parse(init.body) : undefined });
    const next = queue.shift();
    if (next instanceof Error) throw next;
    return { ok: next.status >= 200 && next.status < 300, status: next.status, json: async () => next.json };
  };
  return { fetchFn, calls };
}

test('pantheon recall(): POSTs core-api /api/memory/recall with client/query/hits and the operator token', async () => {
  const { fetchFn, calls } = recordingFetch([{ status: 200, json: {
    client: 'pantheon', query: 'widget', scopes_searched: ['auriga', 'top'], total_hits: 3,
    hits: [{ scope: 'auriga', text: 'a' }, { scope: 'top', text: 'b' }, { scope: 'auriga', text: 'c' }],
  } }]);
  const memory = createPantheonMemoryAdapter({ baseUrl: 'http://core-api:3012/', fetchFn, operatorToken: 'tok-1' });
  const r = await memory.recall('widget', 'pantheon', { hits: 3, repo: 'auriga' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://core-api:3012/api/memory/recall');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers[OPERATOR_TOKEN_HEADER], 'tok-1');
  assert.deepEqual(calls[0].body, { client: 'pantheon', repo: 'auriga', query: 'widget', hits: 3 });
  assert.equal(r.via, 'pantheon');
  assert.equal(r.total_hits, 3);
  // Regrouped into MemoryAdapter's { scope, hits } shape, in core-api's order.
  assert.deepEqual(r.scopes.map((g) => [g.scope, g.hits.map((h) => h.text)]), [['auriga', ['a', 'c']], ['top', ['b']]]);
  assert.deepEqual(r.scopes_searched, ['auriga', 'top']);
});

test('pantheon recall(): never calls Mnemosyne directly', async () => {
  const { fetchFn, calls } = recordingFetch([{ status: 200, json: { total_hits: 0, hits: [] } }]);
  const memory = createPantheonMemoryAdapter({ baseUrl: 'http://core-api:3012', fetchFn, operatorToken: 't' });
  await memory.recall('q', 'acme');
  await memory.remember('x', 'acme').catch(() => {});
  for (const c of calls) {
    assert.match(c.url, /^http:\/\/core-api:3012\/api\/memory\//);
    assert.doesNotMatch(c.url, /8477/);
  }
});

test('pantheon recall(): omits repo when not given, and clamps hits to core-api\'s 1..20', async () => {
  const { fetchFn, calls } = recordingFetch([
    { status: 200, json: { total_hits: 0, hits: [] } },
    { status: 200, json: { total_hits: 0, hits: [] } },
  ]);
  const memory = createPantheonMemoryAdapter({ baseUrl: 'http://c', fetchFn, operatorToken: 't' });
  await memory.recall('q', 'acme', { hits: 99 });
  await memory.recall('q', 'acme');
  assert.deepEqual(calls[0].body, { client: 'acme', query: 'q', hits: 20 });
  assert.equal(calls[1].body.hits, 5);
});

test('pantheon recall(): core-api error -> empty result, via=none, reason kept, never throws', async () => {
  const { fetchFn } = recordingFetch([{ status: 404, json: { error: 'unknown client: nope' } }]);
  const memory = createPantheonMemoryAdapter({ baseUrl: 'http://c', fetchFn, operatorToken: 't' });
  const r = await memory.recall('q', 'nope');
  assert.equal(r.via, 'none');
  assert.equal(r.total_hits, 0);
  assert.deepEqual(r.scopes, []);
  assert.match(r.service_error, /HTTP 404: unknown client: nope/);
});

test('pantheon recall(): network failure -> via=none, never throws', async () => {
  const { fetchFn } = recordingFetch([new Error('connect ECONNREFUSED')]);
  const memory = createPantheonMemoryAdapter({ baseUrl: 'http://c', fetchFn, operatorToken: 't' });
  const r = await memory.recall('q', 'acme');
  assert.equal(r.via, 'none');
  assert.match(r.service_error, /ECONNREFUSED/);
});

test('pantheon: a 401 invalidates the token source so the next call looks it up again', async () => {
  const { fetchFn, calls } = recordingFetch([
    { status: 401, json: { error: 'invalid operator token' } },
    { status: 200, json: { total_hits: 0, hits: [] } },
  ]);
  let current = 'stale';
  let invalidated = 0;
  const source = { tokenFor: () => current, invalidate: () => { invalidated += 1; current = 'fresh'; } };
  const memory = createPantheonMemoryAdapter({ baseUrl: 'http://c', fetchFn, operatorToken: source });
  const first = await memory.recall('q', 'acme');
  assert.equal(first.via, 'none');
  assert.match(first.service_error, /401/);
  assert.equal(invalidated, 1);
  await memory.recall('q', 'acme');
  assert.equal(calls[1].init.headers[OPERATOR_TOKEN_HEADER], 'fresh');
});

test('pantheon: no token available -> request still goes out without the header (core-api decides)', async () => {
  const { fetchFn, calls } = recordingFetch([{ status: 200, json: { total_hits: 0, hits: [] } }]);
  const memory = createPantheonMemoryAdapter({ baseUrl: 'http://c', fetchFn, operatorToken: { tokenFor: () => null } });
  await memory.recall('q', 'acme');
  assert.equal(calls[0].init.headers[OPERATOR_TOKEN_HEADER], undefined);
});

test('pantheon: a token source that throws is treated as no token, never thrown to the caller', async () => {
  const { fetchFn } = recordingFetch([{ status: 200, json: { total_hits: 0, hits: [] } }]);
  const memory = createPantheonMemoryAdapter({ baseUrl: 'http://c', fetchFn, operatorToken: { tokenFor: () => { throw new Error('boom'); } } });
  const r = await memory.recall('q', 'acme');
  assert.equal(r.via, 'pantheon');
});

test('pantheon remember(): POSTs /api/memory/remember with client/repo/text/tag -> remembered=true', async () => {
  const { fetchFn, calls } = recordingFetch([{ status: 201, json: { client: 'acme', repo: 'web', scope: 'acme--web', result: {} } }]);
  const memory = createPantheonMemoryAdapter({ baseUrl: 'http://c', fetchFn, operatorToken: 'tok' });
  const r = await memory.remember('note text', 'acme', { tag: 'incident', repo: 'web' });
  assert.equal(calls[0].url, 'http://c/api/memory/remember');
  assert.equal(calls[0].init.headers[OPERATOR_TOKEN_HEADER], 'tok');
  assert.deepEqual(calls[0].body, { client: 'acme', repo: 'web', text: 'note text', tag: 'incident' });
  assert.equal(r.remembered, true);
  assert.equal(r.via, 'pantheon');
  assert.equal(r.mnemosyne_scope, 'acme--web');
});

test('pantheon remember(): default tag is note; core-api failure -> remembered=false, never throws', async () => {
  const { fetchFn, calls } = recordingFetch([{ status: 502, json: { error: 'Mnemosyne failed' } }]);
  const memory = createPantheonMemoryAdapter({ baseUrl: 'http://c', fetchFn, operatorToken: 't' });
  const r = await memory.remember('x', 'acme');
  assert.equal(calls[0].body.tag, 'note');
  assert.equal(r.remembered, false);
  assert.equal(r.via, 'none');
  assert.match(r.service_error, /502: Mnemosyne failed/);
});

test('pantheon: baseUrl defaults to PANTHEON_API_URL', async () => {
  const prev = process.env.PANTHEON_API_URL;
  process.env.PANTHEON_API_URL = 'http://from-env:9/';
  try {
    const { fetchFn, calls } = recordingFetch([{ status: 200, json: { total_hits: 0, hits: [] } }]);
    const memory = createPantheonMemoryAdapter({ fetchFn, operatorToken: 't' });
    await memory.recall('q', 'acme');
    assert.equal(calls[0].url, 'http://from-env:9/api/memory/recall');
  } finally {
    if (prev === undefined) delete process.env.PANTHEON_API_URL; else process.env.PANTHEON_API_URL = prev;
  }
});

test('pantheon: default token source is the shared one, resolved through the secrets facade', async () => {
  // exec stands in for curl: the facade answers 4xx, a permanent miss, so the
  // request goes out without a token and nothing throws.
  const execCalls = [];
  const exec = (cmd, args) => { execCalls.push({ cmd, args }); return '{"error":"not vaulted"}\n404'; };
  const { fetchFn, calls } = recordingFetch([{ status: 200, json: { total_hits: 0, hits: [] } }]);
  const memory = createPantheonMemoryAdapter({ baseUrl: 'http://pant-2104-shared-source:1', fetchFn, exec });
  const r = await memory.recall('q', 'acme');
  assert.equal(r.via, 'pantheon');
  assert.equal(execCalls[0].cmd, 'curl');
  assert.ok(execCalls[0].args.includes('http://pant-2104-shared-source:1/api/secrets/inject'));
  assert.equal(calls[0].init.headers[OPERATOR_TOKEN_HEADER], undefined);
});

// ---- createMnemosyneMemoryAdapter: recall -----------------------------------

test('recall(): service path succeeds -> via=service, real payload shape', async () => {
  const memory = createMnemosyneMemoryAdapter({
    fetchFn: fakeFetchOk({ total_hits: 2, scopes: [{ scope: 'acme', hits: [{ text: 'a' }, { text: 'b' }] }] }),
  });
  const r = await memory.recall('widget', 'acme');
  assert.equal(r.via, 'service');
  assert.equal(r.total_hits, 2);
  assert.equal(r.scopes[0].hits.length, 2);
});

test('recall(): service down, CLI fallback succeeds -> via=cli', async () => {
  const calls = [];
  const execFile = (cmd, args, opts, cb) => {
    calls.push({ cmd, args });
    cb(null, { stdout: JSON.stringify({ total_hits: 1, scopes: [{ scope: 'acme', hits: [{ text: 'x' }] }] }), stderr: '' });
  };
  const memory = createMnemosyneMemoryAdapter({ fetchFn: fakeFetchThrows(), execFile, cli: 'swarm-memory-test' });
  const r = await memory.recall('widget', 'acme', { hits: 3 });
  assert.equal(r.via, 'cli');
  assert.equal(r.total_hits, 1);
  assert.equal(calls[0].cmd, 'swarm-memory-test');
  assert.ok(calls[0].args.includes('recall'));
  assert.ok(calls[0].args.includes('widget'));
  assert.ok(calls[0].args.includes('--scope'));
  assert.ok(calls[0].args.includes('acme'));
});

test('recall(): both service and CLI fail -> via=none, never throws', async () => {
  const execFile = (cmd, args, opts, cb) => cb(new Error('no such binary'));
  const memory = createMnemosyneMemoryAdapter({ fetchFn: fakeFetchThrows(), execFile });
  const r = await memory.recall('widget', 'acme');
  assert.equal(r.via, 'none');
  assert.equal(r.total_hits, 0);
  assert.deepEqual(r.scopes, []);
  assert.ok(r.service_error);
  assert.ok(r.cli_error);
});

test('recall(): a non-2xx HTTP response is treated as a service failure, not thrown to the caller', async () => {
  const execFile = (cmd, args, opts, cb) => cb(new Error('no such binary'));
  const memory = createMnemosyneMemoryAdapter({ fetchFn: fakeFetchFail(500, { error: 'internal' }), execFile });
  const r = await memory.recall('widget', 'acme');
  assert.equal(r.via, 'none');
  assert.match(r.service_error, /internal/);
});

// ---- createMnemosyneMemoryAdapter: remember ---------------------------------

test('remember(): service path succeeds -> via=service, remembered=true', async () => {
  const memory = createMnemosyneMemoryAdapter({ fetchFn: fakeFetchOk({ remembered: true }) });
  const r = await memory.remember('note text', 'acme', { tag: 'incident' });
  assert.equal(r.via, 'service');
  assert.equal(r.remembered, true);
});

test('remember(): service down -> remembered=false, via=none (no CLI fallback for writes, by design)', async () => {
  const memory = createMnemosyneMemoryAdapter({ fetchFn: fakeFetchThrows() });
  const r = await memory.remember('note text', 'acme');
  assert.equal(r.remembered, false);
  assert.equal(r.via, 'none');
  assert.ok(r.service_error);
});

// ---- createStubMemoryAdapter -------------------------------------------------

test('stub: recall() matches seeded text case-insensitively, scoped', async () => {
  const memory = createStubMemoryAdapter({ byScope: { acme: [{ text: 'The Widget API is deprecated' }, { text: 'unrelated' }] } });
  const r = await memory.recall('widget', 'acme');
  assert.equal(r.via, 'stub');
  assert.equal(r.total_hits, 1);
  assert.equal(r.scopes[0].hits[0].text, 'The Widget API is deprecated');
});

test('stub: recall() against an unseeded scope returns zero hits, not a throw', async () => {
  const memory = createStubMemoryAdapter();
  const r = await memory.recall('anything', 'nonexistent-scope');
  assert.equal(r.total_hits, 0);
});

test('stub: remember() appends to the scope, then recall() finds it (round-trip)', async () => {
  const memory = createStubMemoryAdapter();
  const w = await memory.remember('PANT-4 kept thrashing until the merged-PR guard shipped', 'acme');
  assert.equal(w.remembered, true);
  const r = await memory.recall('thrashing', 'acme');
  assert.equal(r.total_hits, 1);
});
