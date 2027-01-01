// createPantheonMemoryAdapter(cfg): the MemoryAdapter (see ../memory-adapter.mjs)
// that recalls and remembers through Pantheon's core-api memory facade,
// /api/memory/* (pantheon-v2 core/api/memory.ts, PANT-966/1047). Auriga's
// production memory path since PANT-2104; Mnemosyne is never called directly
// from here, the same god boundary backlog/spawn follow through this
// directory's index.mjs.
//
//   recall(query, scope, { hits, repo })  -> POST /api/memory/recall   { client: scope, repo?, query, hits }
//   remember(text, scope, { tag, repo })  -> POST /api/memory/remember { client: scope, repo?, text, tag }
//
// `scope` is the core-api CLIENT: a tenant id, or "pantheon" for Pantheon's
// own memory (Auriga is a Pantheon god). core-api decides which Mnemosyne
// scopes that client (and `repo`, when given) may read and write, so Auriga
// never names a Mnemosyne scope itself. An unknown client is a 404 from
// core-api, reported as `service_error`.
//
// Auth: both routes are POSTs, which core-api's operator-token guard checks
// (core/api/middleware/operator-token.ts). This sends the operator token from
// the same process-wide source the backlog/spawn adapters use
// (./operator-token.mjs, PANT-1078), and drops a facade-sourced token core-api
// answered 401 to, so the next call looks it up again. Recall needing a token
// is the open Consus decision memory-recall-gated-as-a-write-2026-10-18;
// Auriga sends the token either way, so either answer to it works here.
//
// Never throws, same contract as the other MemoryAdapters: a down core-api,
// a refused token or a bad answer returns an empty recall (`via: 'none'`) or
// `remembered: false`, with the reason in `service_error`.
//
// No direct-Mnemosyne fallback. Mnemosyne refuses /remember without its admin
// token and, off loopback, every read without its API token; Auriga holds
// neither and should not. The old direct adapter (../mnemosyne/memory.mjs)
// stays only as an explicit opt-in for a standalone Auriga with no Pantheon
// (AURIGA_MEMORY_ADAPTER=mnemosyne, see bin/auriga.mjs).
//
// fetchFn is injected for tests, like the other adapters' exec.

import { OPERATOR_TOKEN_HEADER } from './operator-token.mjs';
import { sharedOperatorTokenSource } from './index.mjs';

const DEFAULT_BASE_URL = 'http://core-api:3012';
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_HITS = 5;
// core-api's recall schema caps hits at 20 and answers 400 above it.
const MAX_HITS = 20;

/**
 * @param {{
 *   baseUrl?: string, fetchFn?: typeof fetch, timeoutMs?: number,
 *   operatorToken?: string | { tokenFor: (method: string) => string | null, invalidate?: () => void },
 *   exec?: Function,
 * }} [cfg]
 *   baseUrl defaults to PANTHEON_API_URL, then core-api's compose hostname.
 *   operatorToken is a fixed token or a token source; default is the shared
 *   source for baseUrl (exec is passed to it, for tests).
 * @returns {import('../memory-adapter.mjs').MemoryAdapter}
 */
export function createPantheonMemoryAdapter(cfg = {}) {
  const BASE_URL = (cfg.baseUrl || process.env.PANTHEON_API_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const fetchFn = cfg.fetchFn || fetch;
  const TIMEOUT_MS = cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let tokenSource = cfg.operatorToken ?? null;

  function token() {
    if (typeof tokenSource === 'string') return tokenSource;
    if (!tokenSource) tokenSource = sharedOperatorTokenSource(BASE_URL, cfg.exec);
    try {
      return tokenSource.tokenFor('POST');
    } catch {
      return null;
    }
  }

  async function post(path, body) {
    const headers = { 'content-type': 'application/json' };
    const t = token();
    if (t) headers[OPERATOR_TOKEN_HEADER] = t;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    try {
      const res = await fetchFn(BASE_URL + path, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      let json = null;
      try { json = await res.json(); } catch { /* not JSON */ }
      if (!res.ok) {
        if (res.status === 401 && tokenSource && typeof tokenSource.invalidate === 'function') tokenSource.invalidate();
        const detail = json && json.error ? `: ${json.error}` : '';
        throw new Error(`core-api ${path} HTTP ${res.status}${detail}`);
      }
      return json || {};
    } finally {
      clearTimeout(timer);
    }
  }

  function errorText(e) {
    if (e && e.name === 'AbortError') return `core-api timed out after ${TIMEOUT_MS} ms`;
    return String((e && e.message) || e);
  }

  // core-api answers a flat `hits` list, each hit tagged with the Mnemosyne
  // scope it came from; MemoryAdapter callers read `scopes: [{ scope, hits }]`
  // (Mnemosyne's own shape), so regroup by scope in core-api's order.
  function groupByScope(hits) {
    const groups = new Map();
    for (const hit of Array.isArray(hits) ? hits : []) {
      const key = hit && typeof hit.scope === 'string' ? hit.scope : '';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(hit);
    }
    return [...groups].map(([scope, list]) => ({ scope, hits: list }));
  }

  async function recall(query, scope, opts = {}) {
    const requested = Math.floor(Number(opts.hits) || DEFAULT_HITS);
    const hits = Math.min(Math.max(1, requested), MAX_HITS);
    try {
      const r = await post('/api/memory/recall', {
        client: String(scope),
        ...(opts.repo ? { repo: String(opts.repo) } : {}),
        query: String(query),
        hits,
      });
      const list = Array.isArray(r.hits) ? r.hits : [];
      return {
        total_hits: typeof r.total_hits === 'number' ? r.total_hits : list.length,
        scopes: groupByScope(list),
        scopes_searched: Array.isArray(r.scopes_searched) ? r.scopes_searched : [],
        ...(Array.isArray(r.errors) && r.errors.length ? { errors: r.errors } : {}),
        via: 'pantheon',
      };
    } catch (e) {
      return { total_hits: 0, scopes: [], via: 'none', service_error: errorText(e) };
    }
  }

  async function remember(text, scope, opts = {}) {
    try {
      const r = await post('/api/memory/remember', {
        client: String(scope),
        ...(opts.repo ? { repo: String(opts.repo) } : {}),
        text: String(text),
        tag: opts.tag || 'note',
      });
      return { remembered: true, via: 'pantheon', ...(r.scope ? { mnemosyne_scope: r.scope } : {}) };
    } catch (e) {
      return { remembered: false, via: 'none', service_error: errorText(e) };
    }
  }

  return Object.freeze({ recall, remember });
}
