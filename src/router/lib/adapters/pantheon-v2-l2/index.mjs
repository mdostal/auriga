// pantheon-v2-l2 — the ONLY sanctioned path from Auriga to Pantheon (see
// ./README.md). Real implementation, replacing the prior intentional stub.
//
// Why now: operator's explicit, repeated correction (this epic's own real
// driver) -- "auriga asks the pantheon for tickets, the pantheon gives it
// to auriga -- NO ONE INTEGRATES DIRECTLY TO MULTICA." Auriga's own
// multica/backlog.mjs and multica/spawn.mjs adapters shelled out directly
// to a native `multica` CLI binary -- a real, standing architecture
// violation, and (separately) one that can't even run inside this
// container (a macOS Mach-O binary, confirmed empirically broken here).
// Pantheon (pantheon-v2's own core-api, core/api/backlog.ts) now wraps
// Multica's real REST API and exposes it as Pantheon's own ticket API;
// this file is the Auriga-side half of that cutover.
//
// Every method stays SYNCHRONOUS (see ../backlog-adapter.mjs /
// ../spawn-adapter.mjs), matching the pre-existing, unmodified
// auriga-router.mjs's cycle(), which never awaits its injected `backlog`/
// `spawn` dependency. Achieved the identical way the multica/ adapters
// achieved it -- a real, blocking execFileSync call -- just against `curl`
// hitting Pantheon's HTTP API instead of the `multica` CLI binary (see
// ./http-runner.mjs). This container needs zero Multica credentials, zero
// Multica CLI binary, and zero direct network path to Multica as a result
// -- only network access to core-api, which docker-compose already
// provides on the shared `pantheon` network.
//
// Return shapes are mapped back to the EXACT raw, snake_case,
// Multica-CLI-shaped fields lib/core.mjs already reads directly (id,
// identifier, title, status, assignee_id, assignee_type, project_id,
// parent_issue_id, labels, metadata, ...) -- confirmed by reading
// lib/core.mjs's own field accesses directly, not assumed. This is
// deliberate: Auriga's real, live consumer code was never actually
// backend-agnostic in practice (despite the adapter interface's own
// aspiration to be), so this adapter preserves that shape rather than
// silently changing it and risking a subtle behavior break.

import { execFileSync } from 'node:child_process';
import { makeHttpRun } from './http-runner.mjs';
import { createOperatorTokenSource } from './operator-token.mjs';
import { makeDispatch, makeDescribeLanes } from '../spawn-dispatch.mjs';
import { decisionKey, keyPass, routePass } from '../../route-outcomes.mjs';
import {
  PROJECT_LANE as SUBSTRATE_PROJECT_LANE,
  DEFAULT_LANE as SUBSTRATE_DEFAULT_LANE,
  HIVE_LANE as SUBSTRATE_HIVE_LANE,
  REVIEW_LANE as SUBSTRATE_REVIEW_LANE,
  RUNTIME_CAP as SUBSTRATE_RUNTIME_CAP,
} from '../../config-substrate.mjs';

const DEFAULT_BASE_URL = 'http://core-api:3012';

// listAllProjectIds()'s single board-wide sentinel -- see that method's
// comment. Exported so callers that need REAL project ids (the `auriga
// project` CLI) can tell "core-api has no project listing" apart from a
// board that genuinely has one project.
export const PANTHEON_BOARD_SENTINEL = '__pantheon_board__';
const DEFAULT_VERIFY_DELAY_MS = 6000;

// One operator-token source per core-api base URL, shared by every adapter
// this process builds (backlog + spawn, every tenant, every multi-tenant
// rebuild), so the token is looked up once per process, not once per
// adapter (PANT-1078, see ./operator-token.mjs). cfg.operatorToken overrides.
const operatorTokenSources = new Map();
function operatorTokenFor(cfg, exec, baseUrl) {
  if (cfg.operatorToken) return cfg.operatorToken;
  if (!operatorTokenSources.has(baseUrl)) {
    operatorTokenSources.set(baseUrl, createOperatorTokenSource({ exec, baseUrl }));
  }
  return operatorTokenSources.get(baseUrl);
}

// PANT-1159: whether this adapter's core-api writes may go out right now.
// False only while the operator token's last lookup failed transiently; the
// router checks it before a cycle and holds the cycle's writes when it is
// false, so the next cycle re-decides instead of each write drawing a 401.
function makeWritesReady(tokenSource) {
  return () => (tokenSource && typeof tokenSource.ready === 'function' ? tokenSource.ready() : { ok: true });
}

// The process-wide operator-token source for a core-api base URL, for an
// adapter outside this file (lib/adapters/pantheon-v2-l2/memory.mjs, PANT-2104)
// so it shares the one lookup instead of doing its own.
export function sharedOperatorTokenSource(baseUrl, exec = execFileSync) {
  return operatorTokenFor({}, exec, String(baseUrl).replace(/\/+$/, ''));
}

function adapterBaseUrl(cfg) {
  return (cfg.baseUrl || process.env.PANTHEON_API_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
}

function adapterTokenSource(cfg) {
  return operatorTokenFor(cfg, cfg.exec || execFileSync, adapterBaseUrl(cfg));
}

function makeAdapterRun(cfg) {
  const BASE_URL = adapterBaseUrl(cfg);
  const TENANT_ID = cfg.tenantId || process.env.AURIGA_TENANT_ID || null;
  const exec = cfg.exec || execFileSync;
  return makeHttpRun(exec, BASE_URL, {
    ...(TENANT_ID ? { staticQueryParams: { tenant_id: TENANT_ID } } : {}),
    operatorToken: adapterTokenSource(cfg),
  });
}

// Real synchronous sleep — ported verbatim from multica/spawn.mjs (same
// Atomics.wait-on-a-throwaway-SharedArrayBuffer trick; see that file's own
// comment for why this is safe on Node's main thread).
function sleepSync(ms) {
  if (!ms || ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Maps Pantheon's clean, camelCase BoardQueue Issue shape back to the raw,
// snake_case fields lib/core.mjs reads directly (confirmed via direct
// inspection of core.mjs's own field accesses: id, identifier, number, title,
// description, status, assignee_id, project_id, parent_issue_id, labels,
// metadata — never parentId/createdAt/assignee.type, the BoardQueue port's
// own vocabulary). Deliberately keeps Auriga's real, existing consumer
// code working unchanged rather than "fixing" it as an unplanned side
// effect of this cutover.
//
// PANT-931: Pantheon collapses Multica's `backlog` onto its own `todo`, so a
// parked issue would look like plain todo work to isPlainTodo. core-api
// (PANT-928) returns the real Multica status as `nativeStatus`; surface it as
// `status_name`, the field core.mjs's PARKED_STATUS_NAMES guard already reads.
// Only set when present so older core-api responses keep the exact old shape.
function toRawIssue(issue) {
  if (!issue) return issue;
  return {
    id: issue.id,
    identifier: issue.identifier,
    number: issue.number ?? null,
    title: issue.title,
    description: issue.description,
    status: issue.status,
    labels: issue.labels,
    assignee_id: issue.assignee ? issue.assignee.id : null,
    assignee_type: issue.assignee ? issue.assignee.type : null,
    project_id: issue.project ?? null,
    parent_issue_id: issue.parentId ?? null,
    metadata: issue.metadata,
    ...(Array.isArray(issue.blocked_by) ? { blocked_by: issue.blocked_by } : {}),
    created_at: issue.createdAt,
    updated_at: issue.updatedAt,
    ...(issue.nativeStatus ? { status_name: issue.nativeStatus } : {}),
  };
}

/**
 * @param {{
 *   baseUrl?: string, exec?: Function, project?: string,
 * }} [cfg]
 *   baseUrl defaults to PANTHEON_API_URL, then DEFAULT_BASE_URL (matching
 *   the docker-compose internal hostname for core-api). exec lets a test
 *   inject a fake execFileSync for all HTTP calls.
 *   project is createIssue's default target project (t015) -- lets a caller
 *   stand up a whole adapter instance pointed at a specific board+project
 *   (e.g. a hand-up target) without repeating the project on every createIssue
 *   call.
 * @returns {import('../backlog-adapter.mjs').BacklogAdapter}
 */
export function createPantheonV2L2BacklogAdapter(cfg = {}) {
  const run = makeAdapterRun(cfg);

  // Per-project issue list. NOT called by auriga-router.mjs's own cycle()
  // today (it uses listAllIssues below instead) but part of the
  // BacklogAdapter typedef contract, so implemented for real rather than
  // left throwing.
  function listIssues(projectId) {
    const res = run('GET', `/api/backlog/issues?project=${encodeURIComponent(projectId)}`);
    return ((res && res.issues) || []).map(toRawIssue);
  }

  // Pantheon's backlog API is deliberately board-wide, not project-scoped
  // -- BoardQueue (the L1 port it wraps) has no project concept baked into
  // its default listing, and leaking Multica's own project-id vocabulary
  // through the sanctioned Auriga<->Pantheon boundary would defeat the
  // point of the boundary. listAllProjectIds() therefore returns a single
  // sentinel so listAllIssues (below) does exactly one unfiltered,
  // board-wide scan -- matching real usage
  // (`backlog.listAllIssues(backlog.listAllProjectIds())`,
  // auriga-router.mjs line ~128) with equivalent real coverage (every
  // issue Pantheon's backlog knows about), just without Auriga needing to
  // understand Multica's project concept to get there.
  function listAllProjectIds() {
    return [PANTHEON_BOARD_SENTINEL];
  }

  // Board-wide aggregate — REQUIRED by auriga-router.mjs's cycle() (not
  // just a typedef "extra"; confirmed via direct grep of the real call
  // site). Ignores scanIds (see listAllProjectIds's comment above) and
  // always does one full, paginated board scan via Pantheon's backlog API
  // (core/api/backlog.ts's GET /api/backlog/issues already paginates
  // internally via MulticaBoardAdapter.list()).
  function listAllIssues(_scanIds) {
    const res = run('GET', '/api/backlog/issues');
    return ((res && res.issues) || []).map(toRawIssue);
  }

  // Degrades gracefully (returns []) on any failure — matches the
  // multica-direct adapter's own established convention for this method.
  function getIssueRuns(identifier) {
    try {
      const res = run('GET', `/api/backlog/issues/${encodeURIComponent(identifier)}/runs`);
      return (res && res.runs) || [];
    } catch (e) {
      process.stderr.write(`pantheon-v2-l2: getIssueRuns(${identifier}) failed: ${e.message}\n`);
      return [];
    }
  }

  // Native Multica PR linkage only (GET /api/backlog/issues/:id/pull-requests
  // -> Pantheon's own MulticaBoardAdapter.getIssuePullRequests, which wraps
  // Multica's native `issue pull-requests` linkage). Deliberately does NOT
  // fold in the GitHub-scan fallback the old multica/backlog.mjs adapter
  // had (see this file's header comment) — a separate, out-of-scope
  // integration. Degrades gracefully on failure, matching the old adapter.
  function getIssuePullRequests(identifier) {
    try {
      const res = run('GET', `/api/backlog/issues/${encodeURIComponent(identifier)}/pull-requests`);
      return (res && res.pull_requests) || [];
    } catch (e) {
      process.stderr.write(`pantheon-v2-l2: getIssuePullRequests(${identifier}) failed: ${e.message}\n`);
      return [];
    }
  }

  // WRITE method: propagates any failure to the caller (no try/catch) —
  // matches the multica-direct adapter's own convention; auriga-router.mjs's
  // call sites already wrap this in their own try/catch.
  function setIssueStatus(identifier, status) {
    return run('POST', `/api/backlog/issues/${encodeURIComponent(identifier)}/status`, { status });
  }

  // Best-effort: degrades gracefully (returns null on failure) — matches
  // the multica-direct adapter's own convention. A comment failure must
  // never abort a review dispatch.
  function commentOnIssue(identifier, body) {
    try {
      return run('POST', `/api/backlog/issues/${encodeURIComponent(identifier)}/comments`, {
        body,
        author: 'auriga',
      });
    } catch (e) {
      process.stderr.write(`pantheon-v2-l2: commentOnIssue(${identifier}) failed: ${e.message}\n`);
      return null;
    }
  }

  // PANT-1457: the issue's comments (GET /api/backlog/issues/:id/comments ->
  // { comments: [{ body, author, ... }] }), read by the review gate to find a PR
  // url posted on the ticket. Degrades gracefully ([] on failure).
  function listIssueComments(identifier) {
    try {
      const res = run('GET', `/api/backlog/issues/${encodeURIComponent(identifier)}/comments`);
      return (res && res.comments) || [];
    } catch (e) {
      process.stderr.write(`pantheon-v2-l2: listIssueComments(${identifier}) failed: ${e.message}\n`);
      return [];
    }
  }

  // PANT-1603: Multica's agent roster (GET /api/substrate/roster -> { agents:
  // [{ id?, name, archived }], reachable }), read once a cycle so an agent
  // archived in Multica stops being dispatched to. Returns null when the roster
  // can't be read, which the router treats as "no change", never "no agents".
  function listAgents() {
    try {
      const res = run('GET', '/api/substrate/roster');
      if (!res || res.reachable === false || !Array.isArray(res.agents)) return null;
      return res.agents;
    } catch (e) {
      process.stderr.write(`pantheon-v2-l2: listAgents failed: ${e.message}\n`);
      return null;
    }
  }

  // PANT-2963: pantheon-v2's runner registry (GET /api/runners/registry ->
  // { runners: [descriptor] }, contracts/l1/runner-registry.ts), read once a
  // cycle so seeds and label-claimed tickets route to the runner the registry
  // names (lib/runner-registry.mjs). The read is unguarded on core-api. Returns
  // null when it can't be read, which the router treats as "no registry" and
  // keeps its hard-coded routing.
  function listRunners() {
    try {
      const res = run('GET', '/api/runners/registry');
      return res && Array.isArray(res.runners) ? res.runners : null;
    } catch (e) {
      process.stderr.write(`pantheon-v2-l2: listRunners failed: ${e.message}\n`);
      return null;
    }
  }

  // Best-effort: merges metadataObj into the issue's existing metadata via
  // PUT /api/backlog/issues/:id/metadata (Pantheon's own setMetadata, which
  // does { ...existing, ...kv } — confirmed in core/api/backlog.ts +
  // contracts/l1/adapters/in-memory-board-queue.ts). Never throws — a
  // metadata write failure must never abort a dispatch (PAN-8245).
  function setIssueMetadata(identifier, metadataObj) {
    try {
      return run('PUT', `/api/backlog/issues/${encodeURIComponent(identifier)}/metadata`, metadataObj);
    } catch (e) {
      process.stderr.write(`pantheon-v2-l2: setIssueMetadata(${identifier}) failed: ${e.message}\n`);
      return null;
    }
  }

  // WRITE method: propagates any failure to the caller (no try/catch) —
  // genuinely NEW capability (t015 — orchestrator hand-up): every other
  // method on this adapter acts on an EXISTING issue; this creates one.
  // Confirmed live 2026-09-06 (cross-session peer read core/api/backlog.ts
  // lines 165-185 directly, not guessed): POST /api/backlog/issues, body
  // { title (required), description?, status?, labels?, metadata?,
  // parent?, project? } — the field is `project`, not `project_id`
  // (BoardQueue port's own naming, matching this file's own toRawIssue()
  // mapping convention elsewhere). Response is the created issue in
  // BoardQueue's own camelCase shape, mapped through toRawIssue() so
  // callers see the same snake_case fields every other read from this
  // adapter already returns. cfg.project is a default target (the board
  // this adapter instance was configured against); ticket.project
  // overrides it per-call when the caller targets a different project on
  // the same board.
  function createIssue(ticket = {}) {
    const res = run('POST', '/api/backlog/issues', {
      title: ticket.title,
      description: ticket.description,
      status: ticket.status,
      labels: ticket.labels,
      metadata: ticket.metadata,
      parent: ticket.parent,
      project: ticket.project ?? cfg.project,
    });
    return toRawIssue(res);
  }

  return Object.freeze({
    listIssues,
    listAllProjectIds,
    getIssueRuns,
    getIssuePullRequests,
    setIssueStatus,
    commentOnIssue,
    listIssueComments,
    listAgents,
    listRunners,
    createIssue,
    setIssueMetadata,
    writesReady: makeWritesReady(adapterTokenSource(cfg)),

    // "Ported extra", not part of the BacklogAdapter typedef contract, but
    // REQUIRED by auriga-router.mjs's real cycle() — see this function's
    // own comment above.
    listAllIssues,
  });
}

/**
 * @param {{
 *   baseUrl?: string, exec?: Function,
 *   verifyDelayMs?: number, sleep?: (ms: number) => void,
 *   projectLane?: object, defaultLane?: string[], hiveLane?: string[],
 *   reviewLane?: string[], runtimeCap?: object,
 * }} [cfg]
 * @returns {import('../spawn-adapter.mjs').SpawnAdapter}
 */
export function createPantheonV2L2SpawnAdapter(cfg = {}) {
  const run = makeAdapterRun(cfg);
  const VERIFY_DELAY_MS = cfg.verifyDelayMs ?? DEFAULT_VERIFY_DELAY_MS;
  const sleep = cfg.sleep || sleepSync;

  // Lane config is pure Auriga-side static config (lib/config-substrate.mjs)
  // — zero Multica/Pantheon dependency, so it's carried over unchanged from
  // the multica-direct adapter rather than re-derived.
  const PROJECT_LANE = cfg.projectLane || SUBSTRATE_PROJECT_LANE;
  const DEFAULT_LANE = cfg.defaultLane || SUBSTRATE_DEFAULT_LANE;
  const HIVE_LANE = cfg.hiveLane || SUBSTRATE_HIVE_LANE;
  const REVIEW_LANE = cfg.reviewLane || SUBSTRATE_REVIEW_LANE;
  const RUNTIME_CAP = cfg.runtimeCap || SUBSTRATE_RUNTIME_CAP;

  // Assign-by-NAME (not id) is the real contract this method has always
  // had (multica/spawn.mjs's own assignIssue(identifier, agentName) used
  // `--to <name>`, not `--to-id`) — lanes are configured with agent NAMES
  // (see describeLanes below), and cycle() passes `p.agent` (a name)
  // straight through. Resolving that name to Pantheon's real backend id
  // happens via GET /api/backlog/agents/:name -- a route deliberately
  // scoped so this adapter never needs to learn a Multica workspace id or
  // agent uuid on its own; it only ever hands over a name it already has.
  function resolveAgentId(agentName) {
    const res = run('GET', `/api/backlog/agents/${encodeURIComponent(agentName)}`);
    if (!res || !res.id) {
      throw new Error(`pantheon-v2-l2: no agent named "${agentName}"`);
    }
    return res.id;
  }

  // WRITE method: propagates any failure to the caller (no try/catch) —
  // matches the multica-direct adapter's own convention.
  // opts.model (PANT-1327): a per-task model override from Heimdall's route
  // verdict, sent as `model` on this one assignment. The agent row's model is
  // never touched; absent, the body is exactly what it was before.
  function assignIssue(identifier, agentName, opts = {}) {
    const agentId = resolveAgentId(agentName);
    const body = { type: 'agent', id: agentId };
    if (opts && typeof opts.model === 'string' && opts.model) body.model = opts.model;
    return run('POST', `/api/backlog/issues/${encodeURIComponent(identifier)}/assign`, body);
  }

  // WRITE method: propagates any failure to the caller — matches the
  // multica-direct adapter's own convention.
  function rerunIssue(identifier, opts = {}) {
    if (opts && typeof opts.model === 'string' && opts.model) {
      return run('POST', `/api/backlog/issues/${encodeURIComponent(identifier)}/rerun`, { model: opts.model });
    }
    return run('POST', `/api/backlog/issues/${encodeURIComponent(identifier)}/rerun`);
  }

  // WRITE method: propagates any failure to the caller — matches the
  // multica-direct adapter's own convention. Used by the blocked->todo
  // auto-unblock pass so a freshly-unblocked story re-enters build routing
  // as an UNASSIGNED candidate.
  function unassignIssue(identifier) {
    return run('POST', `/api/backlog/issues/${encodeURIComponent(identifier)}/unassign`);
  }

  // Private: run history for one issue, used only by dispatch()'s verify
  // step below — NOT part of the SpawnAdapter contract (that's
  // getIssueRuns's job on BacklogAdapter). Degrades gracefully, matching
  // the multica-direct adapter's own convention.
  function getIssueRunsForVerify(identifier) {
    try {
      const res = run('GET', `/api/backlog/issues/${encodeURIComponent(identifier)}/runs`);
      return (res && res.runs) || [];
    } catch (e) {
      process.stderr.write(`pantheon-v2-l2: getIssueRuns(${identifier}) failed: ${e.message}\n`);
      return [];
    }
  }

  // dispatch(issue, lane): behavior-preserving port of
  // multica/spawn.mjs's own dispatch() (assign -> verify a run started ->
  // force-rerun if not) — NOT called by any cycle() call site today, for
  // the exact same reason the multica-direct version wasn't: this
  // method's verify-wait is a real synchronous Atomics.wait block, and
  // auriga-router.mjs's own "route new todos" pass needs to stay
  // responsive during that wait, so it keeps its own non-blocking
  // sequence instead. See spawn-adapter.mjs's typedef for the full
  // rationale. Kept here as a real, tested, available method for a future
  // short-lived caller.
  //
  // dispatch()/describeLanes() now live in ../spawn-dispatch.mjs, shared
  // with multica/spawn.mjs's byte-identical copy (t013 dedup) — this
  // adapter supplies its own already-tested assignIssue/rerunIssue/
  // getIssueRunsForVerify as injected dependencies.
  const dispatch = makeDispatch({
    assignIssue, rerunIssue, getIssueRuns: getIssueRunsForVerify, sleep, verifyDelayMs: VERIFY_DELAY_MS,
  });

  // Zero Multica/Pantheon dependency — carried over unchanged.
  const describeLanes = makeDescribeLanes({
    projectLane: PROJECT_LANE, defaultLane: DEFAULT_LANE, hiveLane: HIVE_LANE,
    reviewLane: REVIEW_LANE, runtimeCap: RUNTIME_CAP,
  });

  // Per-adapter decision store: `identifier#pass` -> decision record
  // ({ decision_id, chosen_lane, dispatched_lane, agent, pass, at }).
  // Populated at dispatch time by selectRoute(); consumed (and cleared) at
  // outcome time by reportRouteOutcome(). Keyed by pass too (PANT-2966), so a
  // review dispatch never overwrites the build decision it follows.
  // cfg.decisions lets a caller hand in a store that outlives this adapter: the
  // same Map across a tenant rebuild (PANT-388), or the file-backed one from
  // lane-state.mjs across a process restart (PANT-1445, PANT-2966).
  const _decisions = cfg.decisions instanceof Map ? cfg.decisions : new Map();
  const now = cfg.now || (() => Date.now());

  // Best-effort: calls POST /api/route/select before assignIssue() so Heimdall
  // can record the routing decision and inform future lane selection. Stores the
  // returned decision for the matching reportRouteOutcome() call. Never throws —
  // a failure is logged to stderr and dispatch continues.
  // PANT-2326: `work_class` (planning/review/build) and `complexity`
  // (standard/complex) feed Heimdall's complexity routing; each is sent only
  // when the caller supplies it.
  // PANT-2966: `agent` is the agent the work is dispatched to and `pass` the
  // dispatch pass (defaults to taskType); both are kept with the decision and
  // sent back with its outcome, along with `executedLane` as dispatched_lane.
  // The decision is kept only when Heimdall chose the lane that runs the work:
  // until heimdall#139 ships, Heimdall credits an outcome to its chosen lane
  // whatever ran it.
  // PANT-4768: nor is it kept for an agent whose lane is picked per run. The
  // runtime asked Heimdall itself and reports the lane that really paid.
  // auriga#282: the v2 route contract (heimdall#136). `priority` ('p0'..'p3'),
  // `tierPin`, `candidateLanes` (non-empty array), `queuedSince` (ISO) and
  // `attempt` are each sent only when supplied; core-api passes them through to
  // Heimdall's /route. Sending any of priority/tier_pin/candidate_lanes switches
  // Heimdall to its class policy (queue/downgrade verdicts, class_policy block).
  function selectRoute(identifier, taskType, executedLane, {
    workClass, complexity, agent, pass, perRunLane = false,
    priority, tierPin, candidateLanes, queuedSince, attempt,
  } = {}) {
    const p = routePass(pass || taskType);
    const key = decisionKey(identifier, p);
    _decisions.delete(key);
    if (p === 'build') _decisions.delete(identifier); // a pre-PANT-2966 entry
    try {
      const body = { task_id: identifier, task_type: taskType };
      if (workClass) body.work_class = workClass;
      if (complexity) body.complexity = complexity;
      if (priority) body.priority = priority;
      if (tierPin) body.tier_pin = tierPin;
      if (Array.isArray(candidateLanes) && candidateLanes.length) body.candidate_lanes = [...candidateLanes];
      if (queuedSince) body.queued_since = queuedSince;
      if (Number.isInteger(attempt) && attempt >= 0) body.attempt = attempt;
      const res = run('POST', '/api/route/select', body);
      bindRoute(identifier, p, res, executedLane, { agent, perRunLane });
      return res;
    } catch (e) {
      process.stderr.write(`pantheon-v2-l2: selectRoute(${identifier}) failed: ${e.message}\n`);
      return null;
    }
  }

  // Keeps `route` (a selectRoute() answer) as the decision for identifier#pass
  // when Heimdall chose the lane that runs the work (see selectRoute above).
  // auriga#282: enforced routing asks before the agent is picked (executedLane
  // unknown, so nothing is kept) and binds the answer here once it is.
  // Returns whether it kept the decision.
  function bindRoute(identifier, pass, route, executedLane, { agent, perRunLane = false } = {}) {
    const p = routePass(pass);
    const chosenLane = route && (route.chosen_lane || route.lane_id);
    if (!route || !route.decision_id || perRunLane || !executedLane || chosenLane !== executedLane) return false;
    _decisions.set(decisionKey(identifier, p), {
      decision_id: route.decision_id, chosen_lane: chosenLane, dispatched_lane: executedLane,
      agent: agent || null, pass: p, at: now(),
    });
    return true;
  }

  // This identifier's stored decisions as [key, record], optionally only one
  // pass's. A bare-string value is a pre-PANT-2966 in-memory entry.
  function decisionsFor(identifier, pass) {
    const out = [];
    for (const [key, value] of _decisions) {
      const p = keyPass(key, identifier);
      if (!p || (pass && p !== routePass(pass))) continue;
      const record = typeof value === 'string' ? { decision_id: value } : value;
      if (record && record.decision_id) out.push([key, { ...record, pass: record.pass || p }]);
    }
    return out;
  }

  // Decisions still waiting for an outcome, for the cycle's failed-run pass.
  function pendingRouteOutcomes() {
    const out = [];
    const seen = new Set();
    for (const key of _decisions.keys()) {
      const identifier = key.includes('#') ? key.slice(0, key.lastIndexOf('#')) : key;
      if (seen.has(identifier)) continue;
      seen.add(identifier);
      for (const [, d] of decisionsFor(identifier)) {
        out.push({ identifier, pass: d.pass, agent: d.agent || null, dispatched_lane: d.dispatched_lane || null, at: d.at });
      }
    }
    return out;
  }

  // Best-effort: calls POST /api/route/:decisionId/outcome for each decision
  // a prior selectRoute() stored for this identifier — every pass, or only
  // opts.pass's; opts.agent further limits it to decisions dispatched to that
  // agent. No-ops (returns null) when there is none (e.g. the lane Heimdall
  // chose never ran the work). Each reported decision is cleared.
  // Every report carries dispatched_lane, agent and pass (PANT-2966): at the top
  // level for heimdall#139 / pantheon-v2's facade (heimdall#140), and in
  // metadata, which today's facade already passes through.
  // Returns the last response, or null when nothing was reported.
  function reportRouteOutcome(identifier, outcome, metadata, { pass, agent } = {}) {
    let last = null;
    for (const [key, d] of decisionsFor(identifier, pass)) {
      if (agent && d.agent && d.agent !== agent) continue;
      const attribution = { dispatched_lane: d.dispatched_lane || null, agent: d.agent || null, pass: d.pass };
      try {
        const body = { outcome, ...attribution, metadata: { ...metadata, ...attribution } };
        const res = run('POST', `/api/route/${encodeURIComponent(d.decision_id)}/outcome`, body);
        _decisions.delete(key);
        last = res ?? last;
      } catch (e) {
        process.stderr.write(`pantheon-v2-l2: reportRouteOutcome(${identifier}, ${d.pass}) failed: ${e.message}\n`);
      }
    }
    return last;
  }

  return Object.freeze({
    dispatch,
    describeLanes,
    assignIssue,
    rerunIssue,
    unassignIssue,
    selectRoute,
    bindRoute,
    reportRouteOutcome,
    pendingRouteOutcomes,
    writesReady: makeWritesReady(adapterTokenSource(cfg)),
  });
}
