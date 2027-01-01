#!/usr/bin/env node
// Auriga auto-router — the decide+assign layer that drains the Multica board.
// Each cycle: scan board -> recover zombies -> select a small batch of
// unassigned todos -> route by project lane (respecting caps) -> assign ->
// verify a run started (rerun to force-enqueue if not) -> log.
// Cycles run on core-api bus events plus a declared ~10 min safety sweep
// (PANT-2102, lib/event-trigger.mjs); there is no fixed cycle timer.
//
// SAFETY: single-instance via pidfile; non-destructive (only assign/rerun,
// never delete/cancel); small per-cycle batches; runtime caps to avoid
// single-runtime contention; skips rate-limited lanes.
//
// Flags:
//   --once            run exactly one cycle then exit
//   --dry-run         compute + log decisions but do NOT assign/rerun
//   --max-assign N    hard cap on assignments this process (default: unlimited)
//   --no-zombie       skip zombie recovery this run
// Env overrides: AURIGA_PER_CYCLE_TOTAL, AURIGA_PER_CYCLE_PER_AGENT,
//   AURIGA_PIDFILE, AURIGA_LOG, AURIGA_HEARTBEAT_FILE.
// Cycle triggers (PANT-2102, see lib/event-trigger.mjs): AURIGA_EVENTS_ENABLED,
//   AURIGA_EVENTS_PORT, AURIGA_EVENTS_CALLBACK_URL, AURIGA_EVENTS_CONSUMER_ID,
//   AURIGA_EVENTS_DEBOUNCE_MS, AURIGA_EVENTS_MIN_GAP_MS, AURIGA_SWEEP_ENABLED,
//   AURIGA_SWEEP_SECONDS. AURIGA_CYCLE_MS is no longer read.
// Logging: JSONL to stdout by default; to the AURIGA_LOG file when set.
// Every cycle ends with one `cycle_summary` event and a heartbeat-file write
// (see README "Observability").
//
// TESTABILITY: `cycle()` is exported and accepts an options bag so tests can
// inject fixture/stub backlog+spawn adapters (opts.backlog, opts.spawn), a
// fixture config (opts.cfg), a log sink (opts.log), and a fast/no-op sleep
// (opts.sleep) — see test/router-cycle.e2e.test.mjs and
// test/cutover-e2e.test.mjs. `main()` (the live daemon loop) only runs when
// this file is executed directly, never when imported by a test.

import fs from 'node:fs';
import {
  createDecisionStore, createObservedLimitStore, defaultDecisionsFile, defaultLaneStateFile, laneStateAgeS, loadAgentLanesFile, observedLaneLimits, readLaneState,
  withAgentRoster, withLaneState, withObservedLaneLimits,
} from './lib/lane-state.mjs';
import { createRuntimeHealthStore, laneFailureHolds, recordRuns, runtimeHealthOptions, runtimeHolds, withLaneFailureHolds, withRuntimeHolds } from './lib/runtime-health.mjs';
import * as cfg from './lib/config.mjs';
import * as core from './lib/core.mjs';
import { ISSUE_STATUS, ISSUE_STATUS_ALT_SPELLINGS, isTerminalIssueStatus, isPlainTodo, hasUnfinishedNativeBlockers } from './lib/issue-status.mjs';
import { createPantheonV2L2BacklogAdapter, createPantheonV2L2SpawnAdapter } from './lib/adapters/pantheon-v2-l2/index.mjs';
import { assignmentMetadata } from './lib/fingerprint.mjs';
import { dispatchEligible, isRateLimitError } from './lib/dispatch-guards.mjs';
import { failedRunOutcomes } from './lib/route-outcomes.mjs';
import { holdMetadata, issueComplexity, modelOverrideConfig, planDispatchFromRoute, routeWorkClass } from './lib/model-override.mjs';
import { buildDecision, capsSnapshot, createSkipLimiter, decisionPass, laneReason, routeFields } from './lib/decisions.mjs';
import { readDiskBackoff } from './lib/disk-backoff.mjs';
import { planningAgentFor, withRunnerRegistry } from './lib/runner-registry.mjs';
import { classifyWork, ROUTE_ENFORCEMENT_MODES } from './lib/classify-work.mjs';
import { laneForAgent } from './lib/route-lanes.mjs';
import { advisoryRouteForPlan, routeRequest } from './lib/route-enforcement.mjs';
import { readDerivedLaneMap, withDerivedAgentLanes } from './lib/lane-map.mjs';
import { loadRealTopology, resolveParentBoardConfig, resolveChildBoardConfigs } from './lib/orchestrator-topology.mjs';
import { loadExternalConfig } from './lib/config-loader.mjs';
import { loadTenantConfigs, rotate } from './lib/tenant-configs.mjs';
import { createCycleCounter, createLogger, defaultHeartbeatFile, DEFAULT_PIDFILE, writeHeartbeat } from './lib/observability.mjs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { startCycleTriggers, triggerConfig } from './lib/event-trigger.mjs';
import { createOperatorTokenSource } from './lib/adapters/pantheon-v2-l2/operator-token.mjs';

// PANT-1385: a short hash of the router's own source (this file + the lane gate),
// logged at start-up and on every `scan`, so the running code can be compared with
// a commit (`sha256sum` of the two files) instead of trusting a deploy record.
const BUILD_FINGERPRINT = (() => {
  try {
    const h = createHash('sha256');
    for (const rel of ['./auriga-router.mjs', './lib/lane-state.mjs']) h.update(fs.readFileSync(new URL(rel, import.meta.url)));
    return h.digest('hex').slice(0, 12);
  } catch { return null; }
})();

// Live defaults — constructed once at module load (cheap: a factory closure,
// no HTTP call happens until a method is actually invoked), exactly
// mirroring the old `import * as mca from './lib/multica.mjs'`
// singleton-module pattern. verifyDelayMs/lane-map fields mirror the
// router's live CAPS/lane config so a future describeLanes() consumer sees
// byte-identical values.
//
// Cutover (pantheon-owns-multica-board-bridge epic): these were
// createMulticaBacklogAdapter/createMulticaSpawnAdapter (this file's own
// direct-to-Multica adapters, ./lib/adapters/multica/{backlog,spawn}.mjs),
// which shelled out to the native `multica` CLI binary -- a real,
// standing architecture violation (Auriga integrating with Multica
// directly) that also could not run inside this container at all. Now
// routed exclusively through Pantheon's own backlog API -- see
// ./lib/adapters/pantheon-v2-l2/README.md for the full rationale and its
// documented, deliberate scope boundaries.
//
const defaultBacklog = createPantheonV2L2BacklogAdapter();
const defaultSpawn = createPantheonV2L2SpawnAdapter({
  // PANT-1445: decision ids must outlive the --once process (lane-state.mjs).
  decisions: createDecisionStore(),
  verifyDelayMs: cfg.CAPS.verifyDelayMs,
  projectLane: cfg.PROJECT_LANE,
  defaultLane: cfg.DEFAULT_LANE,
  hiveLane: cfg.HIVE_LANE,
  reviewLane: cfg.REVIEW_LANE,
  runtimeCap: cfg.RUNTIME_CAP,
});

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const val = (f, d) => { const i = args.indexOf(f); return i >= 0 && args[i + 1] ? args[i + 1] : d; };

const ONCE = has('--once');
const DRY = has('--dry-run');
const NO_ZOMBIE = has('--no-zombie');
const MAX_ASSIGN = parseInt(val('--max-assign', '0'), 10) || Infinity;

const PIDFILE = process.env.AURIGA_PIDFILE || DEFAULT_PIDFILE;
const HEARTBEAT_FILE = defaultHeartbeatFile(process.env);

// s14: single-instance multi-tenant consolidation. Off by default -- a
// deliberate, explicit opt-in per docs/s14-consolidation-design.md's own
// no-big-bang rollout plan, never inferred from other env vars.
// AURIGA_TENANT_ID/AURIGA_CONFIG remain fully live and unchanged for every
// existing single-tenant container (standalone mode) when this is unset.
const MULTI_TENANT = process.env.AURIGA_MULTI_TENANT === '1';
const PANTHEON_API_URL = process.env.PANTHEON_API_URL || 'http://core-api:3012';
// Real safety gap found live during s14's own first deploy (2026-09-21): the
// facade returns EVERY tenant with auriga_project_ids set, including ones a
// separate, already-live standalone container is actively dispatching --
// running this loop unfiltered risks a genuine double-dispatch race. Unset
// (the default) means "no restriction" -- the deliberate, later, full-
// rollout mode once a tenant's standalone container has actually been
// retired. Comma-separated tenant_ids, e.g. "dostal-tech,personal".
const _allowlistRaw = process.env.AURIGA_MULTI_TENANT_ALLOWLIST
  ? new Set(process.env.AURIGA_MULTI_TENANT_ALLOWLIST.split(',').map((s) => s.trim()).filter(Boolean))
  : null;
// An empty Set (whitespace-only env value) is truthy but blocks every tenant silently — treat it as null (unfiltered).
const MULTI_TENANT_ALLOWLIST = _allowlistRaw && _allowlistRaw.size > 0 ? _allowlistRaw : null;

// Apply env cap overrides.
if (process.env.AURIGA_PER_CYCLE_TOTAL) cfg.CAPS.perCycleTotal = parseInt(process.env.AURIGA_PER_CYCLE_TOTAL, 10);
if (process.env.AURIGA_PER_CYCLE_PER_AGENT) cfg.CAPS.perCyclePerAgent = parseInt(process.env.AURIGA_PER_CYCLE_PER_AGENT, 10);
// PANT-2102: AURIGA_CYCLE_MS set the old fixed cycle timer; it is gone (cycles
// run on events + the safety sweep). main() logs a `deprecated_env` line if set.

// ---- single-instance guard -------------------------------------------------
function alive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }
function acquireLock() {
  if (fs.existsSync(PIDFILE)) {
    const old = parseInt(fs.readFileSync(PIDFILE, 'utf8').trim(), 10);
    if (old && old !== process.pid && alive(old)) {
      console.error(`[auriga] another router is alive (pid ${old}); refusing to start.`);
      process.exit(3);
    }
  }
  fs.writeFileSync(PIDFILE, String(process.pid));
}
function releaseLock() {
  try {
    if (fs.existsSync(PIDFILE) && parseInt(fs.readFileSync(PIDFILE, 'utf8').trim(), 10) === process.pid) {
      fs.unlinkSync(PIDFILE);
    }
  } catch {}
}

// ---- logging ---------------------------------------------------------------
// JSONL to stdout, or to the AURIGA_LOG file when set; stamps
// AURIGA_INSTANCE_ID/AURIGA_TENANT_ID on every record (lib/observability.mjs).
const log = createLogger();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- cycle triggers (PANT-2102) ----------------------------------------------
// The daemon (no --once) runs `pass(reason)` on core-api bus events and on the
// declared safety sweep, never two at once (lib/event-trigger.mjs). `pass`
// returns true once the process should stop (--max-assign reached). With
// --once it runs exactly one pass, as before.
async function runDaemonPasses(pass) {
  if (process.env.AURIGA_CYCLE_MS) {
    log('deprecated_env', { name: 'AURIGA_CYCLE_MS', note: 'ignored: cycles run on core-api events plus the safety sweep (AURIGA_SWEEP_SECONDS / AURIGA_SWEEP_ENABLED)' });
  }
  if (ONCE) { await pass('once'); return; }
  let triggers = null;
  let done = false;
  const runCycle = async (reason) => {
    if (done) return;
    if (await pass(reason)) {
      done = true;
      // Deferred: stop() waits for the running cycle, which is this one.
      if (triggers) setImmediate(() => void triggers.stop());
    }
  };
  const tokenSource = createOperatorTokenSource({ exec: execFileSync, baseUrl: PANTHEON_API_URL.replace(/\/+$/, '') });
  triggers = await startCycleTriggers({
    runCycle,
    config: triggerConfig(process.env, cfg.CAPS),
    baseUrl: PANTHEON_API_URL,
    tokenFor: () => tokenSource.tokenFor('POST'),
    log,
  });
  if (done) await triggers.stop();
  await triggers.stopped;
}

// s14: builds a fresh {backlog, spawn} adapter pair scoped to one tenant's
// merged config -- mirrors defaultBacklog/defaultSpawn's own construction
// above exactly, just parameterized per tenant instead of module-scope-once.
function buildAdaptersForTenant(tenantId, tenantCfg, { decisions } = {}) {
  const backlog = createPantheonV2L2BacklogAdapter({ tenantId });
  const spawn = createPantheonV2L2SpawnAdapter({
    tenantId,
    decisions,
    verifyDelayMs: tenantCfg.CAPS.verifyDelayMs,
    projectLane: tenantCfg.PROJECT_LANE,
    defaultLane: tenantCfg.DEFAULT_LANE,
    hiveLane: tenantCfg.HIVE_LANE,
    reviewLane: tenantCfg.REVIEW_LANE,
    runtimeCap: tenantCfg.RUNTIME_CAP,
  });
  return { backlog, spawn };
}

// PANT-388: the spawn adapter's _decisions store (selectRoute() at dispatch
// in cycle N -> reportRouteOutcome() once the run is verified in cycle N+K)
// must outlive a single cycle, exactly like defaultSpawn does in main().
// mainMultiTenant() therefore keeps one adapter pair per tenant across
// cycles, rebuilding it only when the tenant config the adapters capture at
// construction time changes -- and even then the same per-tenant decisions
// Map is handed to the rebuilt spawn adapter, so no pending outcome is lost.
function tenantAdapterFingerprint(tenantCfg) {
  return JSON.stringify([
    tenantCfg.CAPS?.verifyDelayMs,
    tenantCfg.PROJECT_LANE,
    tenantCfg.DEFAULT_LANE,
    tenantCfg.HIVE_LANE,
    tenantCfg.REVIEW_LANE,
    tenantCfg.RUNTIME_CAP,
  ]);
}

// PANT-2966: makeDecisions(tenantId) builds a tenant's store the first time it
// is seen; mainMultiTenant() passes the file-backed one so pending outcomes also
// survive a process restart. Without it (tests, embedders) the store is in memory.
function getTenantAdapters(cache, tenantId, tenantCfg, build = buildAdaptersForTenant, { makeDecisions = () => new Map() } = {}) {
  const fingerprint = tenantAdapterFingerprint(tenantCfg);
  const cached = cache.get(tenantId);
  if (cached && cached.fingerprint === fingerprint) return cached.adapters;
  const decisions = cached ? cached.decisions : makeDecisions(tenantId);
  const adapters = build(tenantId, tenantCfg, { decisions });
  cache.set(tenantId, { fingerprint, decisions, adapters });
  return adapters;
}

function tenantDecisionStore(tenantId) {
  return createDecisionStore(defaultDecisionsFile(process.env, tenantId));
}

// PANT-2966: report a Heimdall route outcome for `identifier` (every pending
// pass, or opts.pass's / opts.agent's only). Best-effort: a failure is logged,
// never thrown. The adapter no-ops when no decision is pending.
function reportOutcome({ spawn, log: logFn }, identifier, outcome, metadata, opts) {
  if (typeof spawn.reportRouteOutcome !== 'function') return;
  try { spawn.reportRouteOutcome(identifier, outcome, metadata, opts); }
  catch (e) { logFn('route_outcome_error', { identifier, outcome, error: e.message }); }
}

// PANT-2966: a pending decision whose newest run (by the agent it went to) failed
// is reported as a `failure` of that decision's pass. A provider-limit failure
// was already reported (with its error, so Heimdall can read the reset) by the
// observed-limit pass, which consumed the decision.
function reportFailedRuns({ spawn, cfg: cfgImpl, log: logFn, now }, runLists) {
  if (typeof spawn.pendingRouteOutcomes !== 'function') return;
  let pending = [];
  try { pending = spawn.pendingRouteOutcomes() || []; } catch (e) { logFn('route_outcome_error', { error: e.message }); return; }
  for (const f of failedRunOutcomes(pending, runLists, cfgImpl, now)) {
    logFn('route_outcome', { identifier: f.identifier, outcome: 'failure', pass: f.pass, agent: f.agent, run_id: f.runId });
    reportOutcome({ spawn, log: logFn }, f.identifier, 'failure', {
      error: f.error ? { message: String(f.error).slice(0, 500) } : null, run_id: f.runId, source: 'auriga-run-failed',
    }, { pass: f.pass, agent: f.agent });
  }
}

// s14: wraps the module-level log() with a fixed tenant_id, so per-tenant
// cycle() calls tag their own log lines without log() itself needing any
// change (mirrors the existing INSTANCE_ID/TENANT_ID-on-every-record
// pattern, just bound per call instead of per process).
function tenantLog(tenantId) {
  return (event, data) => log(event, { ...data, tenant_id: tenantId });
}

// ---- one dispatch ----------------------------------------------------------
// The one place a cycle() pass commits a dispatch (PANT-815). Always in this
// order:
//   1. the adapter call: `assign` selects the route then calls assignIssue,
//      `rerun` calls rerunIssue.
//   2. on success, reserve the cycle's shared counters so later passes see it.
//   3. on an `assign`, write the assignment fingerprint (PAN-8245).
// A rate-limit error blocks `runtime` for the rest of the cycle. Errors are
// returned rather than logged, so each pass keeps its own error event.
//
// reserve: 'slot' (inflight, per-agent and runtime counters) or 'none' (an
// earlier assign already reserved the slot). A zombie rerun takes a full 'slot':
// with no active run, computeInflight no longer counts it (PANT-846).
// countDispatch: count it against maxAssign (dc.assigned). An assign that a
// forced rerun follows passes false, so only the rerun counts (PANT-677).
// decision: { reason, candidates, lane } — pass it on the call that commits a
// routing choice (not on a follow-up forced rerun) to emit its `decision`
// record (PANT-816), with caps as they were before this dispatch.
function commitDispatch(dc, { identifier, agent, runtime, pass, action, issue, reserve = 'slot', countDispatch = true, decision = null }) {
  const caps = decision ? decisionCaps(dc, agent, runtime) : null;
  // Schema-2 route fields: what Heimdall answered for this dispatch, if asked.
  let routeAsk = { asked: false };
  const emit = (error, { held = false } = {}) => {
    if (decision) {
      const { gate, ...rest } = decision;
      recordDecision(dc, {
        identifier, pass, action, agent, runtime, ...rest, caps, error,
        route: routeFields({ ...routeAsk, held }),
        unboundAgents: gate?.unbound ?? routeAsk.unbound ?? null,
        ...(gate?.classification ? { classification: gate.classification } : {}),
      });
    }
  };
  let override = null;
  // PANT-1461: an issue never holds two live tasks for one agent. Assigning an
  // agent that already has a fresh queued/running task on this issue would make
  // Multica enqueue a second one beside it, so the assign is skipped. (A rerun
  // re-enqueues the assignee's task rather than adding one, so it is left alone.)
  if (action === 'assign' && agentHasLiveTask(dc, identifier, agent)) {
    const error = new Error(`agent-task-active: ${agent} already has a queued or running task on ${identifier}`);
    dc.log('dispatch_skip_active_task', { identifier, pass, agent });
    emit(error);
    return { ok: false, activeTask: true, error };
  }
  try {
    if (action === 'assign') {
      let plan = { kind: 'default' };
      if (typeof dc.spawn.selectRoute === 'function') {
        const kind = pass === 'review' ? 'review' : 'build';
        const mode = routeEnforcementMode(dc.cfg);
        try {
          const executedLane = laneForAgent(agent, dc.cfg);
          routeAsk = { asked: true, route: null, executedLane: executedLane ?? null };
          // PANT-2326: Heimdall's complexity routing picks Fable or Opus from
          // the work class and the issue's complexity.
          const routeIssue = issue || dc.issues.find((i) => i.identifier === identifier) || null;
          const perRunLane = dc.cfg.AGENTS[agent]?.perRunLane ? { perRunLane: true } : {};
          let route;
          if (decision?.gate) {
            // auriga#282 enforced: Heimdall was asked before the pick
            // (selectAssignments' routeGate). Keep that verdict as this
            // dispatch's decision instead of asking twice.
            route = decision.gate.route ?? null;
            routeAsk.asked = Boolean(decision.gate.asked);
            if (routeAsk.asked && typeof dc.spawn.bindRoute === 'function') {
              dc.spawn.bindRoute(identifier, kind, route, executedLane, { agent, ...perRunLane });
            }
          } else if (mode === 'off') {
            // ROUTE_ENFORCEMENT=off: exactly the pre-auriga#282 request.
            route = dc.spawn.selectRoute(identifier, kind, executedLane, {
              workClass: routeWorkClass(pass, agent, planningAgentFor(dc.cfg, routeIssue)),
              complexity: issueComplexity(routeIssue),
              agent, pass: kind,
              // PANT-4768: the runtime picks and reports this agent's lane per run.
              ...perRunLane,
            });
          } else {
            // advisory (and enforced passes with no gate): the v2 request, so
            // Heimdall's class policy runs on the ticket's classification and
            // the lanes of every agent that could have taken it.
            const classification = classifyFor(dc, routeIssue, pass, agent);
            const eligible = eligibleCandidates(decision?.candidates, agent);
            const { request, unbound } = routeRequest(classification, eligible, dc.cfg, routeQueueState(routeIssue));
            routeAsk.unbound = unbound;
            route = dc.spawn.selectRoute(identifier, kind, executedLane, {
              ...request,
              complexity: issueComplexity(routeIssue),
              agent, pass: kind,
              ...perRunLane,
            });
          }
          routeAsk.route = route;
          const suggestedLane = route?.chosen_lane || route?.lane_id;
          if (suggestedLane && suggestedLane !== executedLane && route?.verdict !== 'queue') {
            dc.log('route_lane_mismatch', { identifier, suggested_lane: suggestedLane, executed_lane: executedLane ?? null, reason: 'configured-lane-executor; outcome withheld' });
          }
          if (modelOverrideConfig(dc.cfg).enabled) {
            // Advisory never changes the pick: a class-policy queue is logged,
            // not turned into a hold (lane-state gating still holds work on an
            // exhausted lane).
            let planRoute = route;
            if (mode === 'advisory') {
              planRoute = advisoryRouteForPlan(route);
              if (planRoute !== route) dc.log('route_advisory_queue', { identifier, pass, agent, retry_after: route?.retry_after ?? null, resets_at: route?.resets_at ?? null });
            }
            plan = planDispatchFromRoute(planRoute, { executedLane, preferredModel: dc.cfg.AGENTS[agent]?.model, now: dc.now });
          }
        } catch (e) { dc.log('route_select_error', { identifier, error: e.message }); }
      }
      if (plan.kind === 'hold') return holdDispatch(dc, { identifier, agent, pass, plan, emit });
      if (plan.kind === 'override') {
        override = plan;
        dc.modelOverrides.set(identifier, plan.model);
        dc.log('model_override', { identifier, pass, agent, lane: plan.lane, preferred_model: plan.preferredModel ?? null, model: plan.model, reason: plan.reason });
        dc.spawn.assignIssue(identifier, agent, { model: plan.model });
      } else {
        dc.modelOverrides.delete(identifier);
        dc.spawn.assignIssue(identifier, agent);
      }
    } else {
      // A rerun in the same cycle as an override (the forced rerun after an
      // assign) keeps that task's model; any other rerun is unchanged.
      const model = dc.modelOverrides.get(identifier);
      if (model) dc.spawn.rerunIssue(identifier, { model });
      else dc.spawn.rerunIssue(identifier);
    }
  } catch (error) {
    if (runtime && isRateLimitError(error)) dc.blockedRuntimes.add(runtime);
    // PANT-2966: an assign refused on a rate limit or credit error is the
    // decision's outcome; the work never started.
    if (action === 'assign' && isRateLimitError(error)) {
      reportOutcome(dc, identifier, 'credit_exhausted', {
        error: { message: String(error.message || '').slice(0, 500) }, source: 'auriga-dispatch-error',
      }, { pass: pass === 'review' ? 'review' : 'build', agent });
    }
    emit(error);
    return { ok: false, error };
  }
  emit(null);

  if (reserve !== 'none') {
    if (agent) {
      dc.inflight[agent] = (dc.inflight[agent] || 0) + 1;
      dc.priorAgentCycleAssigns[agent] = (dc.priorAgentCycleAssigns[agent] || 0) + 1;
    }
    if (runtime) dc.loopRtProjected[runtime] = (dc.loopRtProjected[runtime] || 0) + 1;
  }
  if (countDispatch) dc.assigned++;

  if (action === 'assign' && typeof dc.backlog.setIssueMetadata === 'function') {
    const issueObj = issue || dc.issues.find((i) => i.identifier === identifier) || { identifier };
    // An expired heimdall-queue hold is cleared on the dispatch that ends it.
    const { holdUntilKey } = modelOverrideConfig(dc.cfg);
    const clearHold = issueObj.metadata && issueObj.metadata[holdUntilKey] ? holdMetadata(null, dc.cfg) : {};
    // auriga#282: so is the time a premium_queued ticket has been waiting.
    const clearQueue = issueObj.metadata && issueObj.metadata[ROUTE_QUEUED_SINCE_KEY]
      ? { [ROUTE_QUEUED_SINCE_KEY]: '', [ROUTE_ATTEMPT_KEY]: '' } : {};
    try { dc.backlog.setIssueMetadata(identifier, { ...assignmentMetadata(issueObj, agent, dc.cfg, { now: dc.now }), ...clearHold, ...clearQueue }); }
    catch (e) { dc.log('assign_metadata_error', { identifier, error: e.message }); }
  }
  return { ok: true, ...(override ? { model: override.model } : {}) };
}

// Does `agent` already have a fresh (not stale) queued or running task on the
// issue? Run rows without an agent_id are not attributed to anyone. A failed
// read answers no, so a board hiccup never stalls dispatch.
function agentHasLiveTask(dc, identifier, agent) {
  const agentId = agent && dc.cfg.AGENTS[agent]?.id;
  if (!agentId) return false;
  let runs = [];
  try { runs = dc.backlog.getIssueRuns(identifier) || []; }
  catch (e) { dc.log('active_task_check_error', { identifier, error: e.message }); return false; }
  const own = runs.filter((r) => r && r.agent_id === agentId);
  const staleMs = dc.cfg.CAPS.zombieStaleMs ?? Infinity;
  const queuedStaleMs = dc.cfg.CAPS.assignedIdleQueuedStaleMs ?? staleMs;
  return dc.core.hasActiveRun(own, dc.now, staleMs, queuedStaleMs);
}

// Heimdall's verdict was `queue` with a future resets_at (PANT-1327): nothing
// is dispatched. The hold goes into issue metadata, where dispatchEligible()
// reads it, so later cycles (fresh processes included) skip the task until
// then. Returns { ok: false, held: true, error } so each pass's existing error
// path logs and moves on; the error text avoids the rate-limit words, so the
// runtime is not blocked for the cycle (no run was attempted on it).
function holdDispatch(dc, { identifier, agent, pass, plan, emit }) {
  dc.modelOverrides.delete(identifier);
  dc.log('dispatch_held', { identifier, pass, agent, until: plan.until, reason: plan.reason });
  if (typeof dc.backlog.setIssueMetadata === 'function') {
    try { dc.backlog.setIssueMetadata(identifier, holdMetadata(plan, dc.cfg)); }
    catch (e) { dc.log('hold_metadata_error', { identifier, error: e.message }); }
  }
  const error = new Error(`held by heimdall queue until ${plan.until}`);
  emit(error, { held: true });
  return { ok: false, held: true, until: plan.until, error };
}

// ---- decision records (PANT-816) --------------------------------------------
// One `decision` event per routing choice, schema in lib/decisions.mjs and
// src/router/README.md ("Decision records"). A dry-run cycle emits the same
// records with dry_run: true at the point the live cycle would dispatch.
function decisionCaps(dc, agent, runtime) {
  return capsSnapshot({
    agent, runtime, cfg: dc.cfg, inflight: dc.inflight, queued: dc.queuedHeld,
    priorAgentCycleAssigns: dc.priorAgentCycleAssigns, assigned: dc.assigned, maxAssign: dc.maxAssign,
  });
}

function recordDecision(dc, { identifier, pass, action, agent = null, runtime = null, lane, reason, candidates, caps, error = null, classification, route = null, unboundAgents = null }) {
  const issue = dc.issues.find((i) => i.identifier === identifier) || null;
  let laneName = lane;
  if (laneName === undefined) {
    laneName = issue ? (dc.cfg.PROJECT_NAMES?.[issue.project_id] || issue.project_id || null) : null;
  }
  const rt = runtime ?? (agent ? dc.cfg.AGENTS?.[agent]?.runtime ?? null : null);
  dc.log('decision', { ...buildDecision({
    now: Date.now(), tenantId: dc.tenantId, instanceId: dc.instanceId,
    identifier, pass, action, agent: agent ?? null, runtime: rt, lane: laneName, reason,
    candidates: candidates || (agent ? [{ agent, runtime: rt, selected: true }] : []),
    caps: caps || decisionCaps(dc, agent, rt), dryRun: dc.dryRun, error,
    classification: classification ?? classifyFor(dc, issue, pass, agent), route,
    routeEnforcement: routeEnforcementMode(dc.cfg), unboundAgents,
  }), ...laneStateFields(dc.cfg.laneState), executed_lane: agent ? laneForAgent(agent, dc.cfg) : null });
}

// auriga#279: the ticket's classification (classifyWork), on every decision
// record whatever ROUTE_ENFORCEMENT is. `seed` = the planning agent takes it.
// A ticket the cycle can't see falls back to the pass-derived class.
function classifyFor(dc, issue, pass, agent) {
  const p = decisionPass(pass);
  const planning = planningAgentFor(dc.cfg, issue);
  if (!issue) return { work_class: routeWorkClass(p, agent, planning), priority: null, source: 'pass' };
  return classifyWork(issue, dc.cfg, { pass: p === 'review' ? 'review' : null, seed: Boolean(agent && agent === planning) });
}

// ROUTE_ENFORCEMENT (auriga#282), default advisory. config.mjs fails closed on
// a bad value; a hand-built cfg without one gets the default.
function routeEnforcementMode(cfg) {
  return ROUTE_ENFORCEMENT_MODES.includes(cfg?.ROUTE_ENFORCEMENT) ? cfg.ROUTE_ENFORCEMENT : 'advisory';
}

// The agents that could have taken the work: the decision's candidates that
// were picked or only lost the tiebreak. Just `agent` when there's no list.
function eligibleCandidates(candidates, agent) {
  const names = (candidates || []).filter((c) => c && (c.selected || c.skip === 'lower_ranked')).map((c) => c.agent);
  return names.length ? names : (agent ? [agent] : []);
}

// auriga#282: how long a premium_queued ticket has waited and how often it was
// asked, kept in issue metadata so it survives restarts. Sent to Heimdall as
// queued_since/attempt (its p1 downgrade-after-wait reads them).
const ROUTE_QUEUED_SINCE_KEY = 'auriga_route_queued_since';
const ROUTE_ATTEMPT_KEY = 'auriga_route_attempt';
function routeQueueState(issue) {
  const md = (issue && issue.metadata) || {};
  const since = typeof md[ROUTE_QUEUED_SINCE_KEY] === 'string' && md[ROUTE_QUEUED_SINCE_KEY] ? md[ROUTE_QUEUED_SINCE_KEY] : undefined;
  const n = Number.parseInt(md[ROUTE_ATTEMPT_KEY], 10);
  return { queuedSince: since, attempt: Number.isInteger(n) && n >= 0 ? n : undefined };
}
function routeQueueMetadata(issue, now) {
  const { queuedSince, attempt } = routeQueueState(issue);
  return { [ROUTE_QUEUED_SINCE_KEY]: queuedSince || new Date(now).toISOString(), [ROUTE_ATTEMPT_KEY]: String((attempt || 0) + 1) };
}

// auriga#282 enforced: the gate selectAssignments() calls before it picks an
// agent. Classifies the ticket, then asks Heimdall (via the spawn adapter, so
// through core-api only) with the lanes of the agents that could take it.
// With no bound agent there is nothing to send: the answer is no route, asked
// = false. Returns { route, asked, classification, unbound, candidate_lanes }.
function makeRouteGate(dc) {
  return (issue, eligible) => {
    const classification = classifyFor(dc, issue, 'build', null);
    const { request, unbound } = routeRequest(classification, eligible, dc.cfg, routeQueueState(issue));
    const out = { route: null, asked: false, classification, unbound, candidate_lanes: request.candidateLanes };
    if (!request.candidateLanes.length) return out;
    out.asked = true;
    try {
      out.route = dc.spawn.selectRoute(issue.identifier, 'build', null, {
        ...request, complexity: issueComplexity(issue), agent: null, pass: 'build',
      });
    } catch (e) {
      dc.log('route_select_error', { identifier: issue.identifier, error: e.message });
    }
    return out;
  };
}

// PANT-1385: which Heimdall read gated this decision. `live` = this cycle's read;
// `cache` = Heimdall unreachable, the last successful read (`lane_state_age_s` old)
// was used; `none` = never read successfully, nothing gated; null = no lane map.
function laneStateFields(ls) {
  return {
    lane_state_error: ls?.error ?? null,
    lane_state_source: ls?.source ?? null,
    lane_state_age_s: laneStateAgeS(ls),
    lane_state_fetched_at: ls?.fetchedAt ?? null,
  };
}

// A guard (or no capacity) rejected this issue. Rate-limited to one `skip`
// record per issue per CAPS.decisionSkipWindowCycles cycles.
function skipDecision(dc, { identifier, pass, reason, agent = null, runtime = null, candidates, route = null, classification, unboundAgents = null }) {
  if (!dc.skipLimiter.allow(identifier, dc.skipWindow)) return;
  recordDecision(dc, { identifier, pass, action: 'skip', agent, runtime, reason, candidates: candidates || [], route, classification, unboundAgents });
}

// Has any run row appeared for the issue (any row means it dispatched)?
function runState(dc, identifier) {
  const runs = dc.backlog.getIssueRuns(identifier);
  const started = runs.some((run) => {
    const c = dc.core.classifyRun(run, dc.now);
    return c.active || c.done || c.failed;
  });
  const lr = started ? dc.core.latestRun(runs) : null;
  return { started, status: lr ? dc.core.classifyRun(lr, dc.now).status : undefined, runtimeId: lr && lr.runtime_id };
}

// After an assign, check a run started and force-enqueue one if not: an
// assignment alone does not always enqueue a run (the dead-zone fix).
//
// Deliberately not routed through spawn.dispatch(), which ports this same
// assign -> verify -> force-rerun sequence (see lib/adapters/spawn-adapter.mjs's
// typedef). dispatch()'s verify-wait is a REAL synchronous Atomics.wait block,
// consistent with the SpawnAdapter interface's synchronous-by-design contract.
// That's fine for a short-lived caller, but the router is a long-lived,
// supervised daemon (see main()'s SIGTERM/SIGINT handlers) that must stay
// responsive, so it waits with a non-blocking `await dc.sleep(...)` instead of
// freezing the event loop for up to CAPS.verifyDelayMs per dispatch.
async function verifyAssignStarted(dc, { identifier, agent, runtime, pass, noRunEvent, okEvent }) {
  await dc.sleep(dc.cfg.CAPS.verifyDelayMs);
  const run = runState(dc, identifier);
  if (run.started) {
    dc.log(okEvent, { identifier, agent, runStatus: run.status, runtimeId: run.runtimeId });
    return;
  }
  dc.log(noRunEvent, { identifier, agent, action: 'rerun' });
  const rerun = commitDispatch(dc, { identifier, agent, runtime, pass, action: 'rerun', reserve: 'none', countDispatch: false });
  if (!rerun.ok) dc.log('rerun_error', { identifier, error: rerun.error.message });
}

// Park an issue for a human once automatic retries give up: blocked status, a
// blocked_reason, and a note explaining why. Each step is best-effort and a
// failure is logged, never thrown, so it can't crash the cycle.
// PANT-1461 (pantheon-v2#596): the note goes into metadata (`blocked_note`) and
// the log, never a comment. Multica treats every comment as a trigger, so the
// "accumulated 5+ runs ... (status: blocked)" comment queued a second run for
// the very agent the router had just given up on (FFE-605, 2026-11-25).
const BLOCKED_NOTE_KEY = 'blocked_note';
function parkForHuman(dc, identifier, { blockedReason, comment, errorEvent }) {
  dc.log('park_for_human', { identifier, blocked_reason: blockedReason, note: comment });
  try { dc.backlog.setIssueStatus(identifier, ISSUE_STATUS.BLOCKED); }
  catch (e) { dc.log(errorEvent, { identifier, op: 'set-blocked', error: e.message }); }
  if (typeof dc.backlog.setIssueMetadata === 'function') {
    try { dc.backlog.setIssueMetadata(identifier, { blocked_reason: blockedReason, [BLOCKED_NOTE_KEY]: comment }); }
    catch (e) { dc.log(errorEvent, { identifier, op: 'set-blocked-reason', error: e.message }); }
  }
}

// PANT-1459 (pantheon-v2#598): park a ticket its assignee declined (or made no
// progress on) after assigned_idle unassigned it: `blocked`, a router-owned
// blocked_reason (so isAgentParked keeps every pass off it, and a human moving it
// off `blocked` ends the park, see ROUTER_GIVE_UP_REASONS), and the park time so
// earlier runs are not counted again. No comment: Multica treats every comment as
// a trigger (PANT-1457). Best-effort; failures are logged, never thrown.
function parkDeclined({ backlog, log, now }, a) {
  const note = a.reason === core.DECLINE_PARK_REASON
    ? 'The assignee declined this ticket on its last run. Auriga unassigned it instead of re-running it. Reassign it (or move it back to todo) once it is ready for an agent.'
    : `The assignee's last ${a.noProgressRuns} runs opened no PR, pushed nothing and left the ticket in todo. Auriga unassigned it instead of re-running it. Reassign it (or move it back to todo) once it is ready for an agent.`;
  try { backlog.setIssueStatus(a.identifier, ISSUE_STATUS.BLOCKED); }
  catch (e) { log('assigned_idle_error', { identifier: a.identifier, op: 'set-blocked', error: e.message }); }
  if (typeof backlog.setIssueMetadata === 'function') {
    try {
      backlog.setIssueMetadata(a.identifier, {
        blocked_reason: a.reason,
        [core.DECLINE_PARKED_AT_KEY]: new Date(now).toISOString(),
        assigned_idle_park_note: note,
      });
    } catch (e) { log('assigned_idle_error', { identifier: a.identifier, op: 'set-blocked-reason', error: e.message }); }
  }
}

// PANT-1383: keep an issue out of review without touching its status (it waits).
// PANT-1457: the hold is recorded in metadata (review_hold = tag, review_hold_note
// = why) and in the log, never as a comment. Multica treats every comment as a
// trigger, so each "Auriga is not dispatching the review squad" notice queued a
// second run for the assignee (18 extra runs in 6 h on 2026-11-24). The metadata
// is written once per hold tag, so a hold that lasts many cycles writes once.
function holdOutOfReview({ backlog, log, dryRun }, issue, hold, stage) {
  const tag = core.reviewHoldTag(hold);
  const already = ((issue.metadata && issue.metadata[core.REVIEW_HOLD_KEY]) || '') === tag;
  const note = core.reviewHoldComment(hold, { stage });
  log('review_hold', {
    identifier: issue.identifier, stage, reason: hold.reason,
    children: hold.children ? hold.children.map((c) => c.identifier) : undefined,
    headKey: hold.headKey, recorded: !already && !dryRun, applied: !dryRun, note,
  });
  if (already || dryRun) return;
  if (typeof backlog.setIssueMetadata !== 'function') return;
  try { backlog.setIssueMetadata(issue.identifier, { [core.REVIEW_HOLD_KEY]: tag, [core.REVIEW_HOLD_NOTE_KEY]: note }); }
  catch (e) { log('review_hold_error', { identifier: issue.identifier, op: 'metadata', error: e.message }); }
}

// PANT-1457: the PR rows the review gate judges an issue by. The board's PR
// linkage misses a PR whose branch/title lacks the ticket id even when the PR
// url is posted on the ticket (FFE-1032, PR #4661 in a comment). When the
// linkage is empty and nothing else links the issue, PR urls written in the
// description or any comment count as linked PRs. Comments are only read in
// that case, so an issue with a linked PR costs no extra call.
function gatePrs(backlog, log, issue, prs = []) {
  if ((prs || []).length) return prs;
  const fromDescription = core.prUrlsInText(issue && issue.description);
  if (fromDescription.length) return core.mentionedPrRows(fromDescription);
  if (core.hasLinkedPrOrBranch(issue, [])) return prs; // own pr_url or a recorded branch
  if (typeof backlog.listIssueComments !== 'function') return prs;
  let bodies = [];
  try { bodies = (backlog.listIssueComments(issue.identifier) || []).map((c) => (typeof c === 'string' ? c : c && (c.body ?? c.content))); }
  catch (e) { log('comments_fetch_error', { identifier: issue.identifier, error: e.message }); return prs; }
  const urls = core.prUrlsInText(bodies);
  if (!urls.length) return prs;
  log('review_pr_from_comment', { identifier: issue.identifier, prs: urls });
  return core.mentionedPrRows(urls);
}

function fetchPrs(backlog, log, identifier) {
  try { return backlog.getIssuePullRequests(identifier) || []; }
  catch (e) { log('prs_fetch_error', { identifier, error: e.message }); return []; }
}

// PANT-1025: the comment states what the run records show. The startup-hang
// hypothesis (PANT-262) is only offered when the runs look like a hang (no
// error, no output); otherwise the real error is quoted.
function reviewGiveUpComment(cfgImpl, diagnosis = { kind: 'unknown' }) {
  const head = `Auriga review dispatch accumulated ${cfgImpl.CAPS.reviewMaxAttempts ?? 5}+ runs with no successful output (status: blocked).\n\n`;
  const reset = '\n\nOnce the root cause is fixed, reset this ticket to `in_review` to re-enter the review queue.';
  if (diagnosis.kind === 'error') {
    const quoted = diagnosis.error.split('\n').slice(0, 5).map((l) => `> ${l}`).join('\n');
    return head +
      `The run records report this error (${diagnosis.count} of ${diagnosis.total} review run(s)):\n\n${quoted}\n\n` +
      'Human investigation required: check the review runs (`multica issue runs <issue>`) and fix what that error points at.' + reset;
  }
  if (diagnosis.kind === 'hang') {
    return head +
      'The review runs recorded no error and no output — consistent with a startup hang before prompt processing.\n\n' +
      '**Possible cause (PANT-262 / GitHub #94):** an MCP server registered for the review agent (for example Playwright/E2E) hangs on startup — browser binary missing or network-blocked install.\n\n' +
      'Human investigation required:\n' +
      '1. Inspect MCP server registrations in the review runtime: `claude mcp list` (or `claude mcp get <name>` per server)\n' +
      '2. Look for an MCP server that fails to start (missing binary, blocked network)\n' +
      '3. Either pre-install what it needs or remove the problematic registration' + reset;
  }
  return head + 'The run records carry no error text to quote. Human investigation required: check the review runs (`multica issue runs <issue>`).' + reset;
}

function zombieGiveUpComment(cfgImpl) {
  return `Auriga auto-retried this issue ${cfgImpl.CAPS.zombieMaxAttempts} time(s) and it is still stuck with no successful run.\n` +
    'Giving up on further automatic retry attempts (bounded-retry stopgap).\n' +
    'Status set to `blocked` — a human must review and manually re-trigger or reassign.';
}

// Publish the review squad plan onto the ticket, so what the squad will do is
// visible on the board up front and is read by the squad agent. Best-effort: a
// failure must never block the dispatch.
// PANT-1461: written to metadata (`review_squad_plan`), not as a comment. A
// comment posted here woke the issue's current assignee (the builder, or a
// reviewer already running) and queued a second task beside the dispatch.
const REVIEW_SQUAD_PLAN_KEY = 'review_squad_plan';
function squadPlanText(dc, plan) {
  return 'REVIEW SQUAD PLAN — ' + dc.core.squadPlanSummary(plan) +
    '\n\nThe review agent runs each enabled perspective and TRULY verifies (QA runs the real build + tests' +
    (plan.playwright ? ' + Playwright/E2E' : '') +
    '), then merges to dev on a real all-perspective pass, or sends the story back with concrete per-perspective feedback.';
}
function postSquadPlan(dc, identifier, plan) {
  const text = squadPlanText(dc, plan);
  dc.log('review_squad_plan', { identifier, plan: text });
  if (typeof dc.backlog.setIssueMetadata !== 'function') return;
  try { dc.backlog.setIssueMetadata(identifier, { [REVIEW_SQUAD_PLAN_KEY]: text }); }
  catch (e) { dc.log('review_comment_error', { identifier, error: e.message }); }
}

// PANT-684: unassign todo issues whose assignee is an archived/removed agent.
// selectAssignments skips them (non-router-managed assignee), detectZombies
// skips them (todo, not in_progress), and detectAssignedIdle skips them
// (assignee not in knownAgentIds). Unassigning lets them re-enter the normal
// candidate pool as fresh todos so selectAssignments routes them this cycle.
function unassignArchivedAgents(dc, agentIds, dryRun) {
  const todoArchivedAssigned = dc.issues.filter(
    (i) => (i.status || '').toLowerCase() === ISSUE_STATUS.TODO &&
      i.assignee_id && !agentIds.has(i.assignee_id) &&
      dc.cfg.PROJECT_IDS.includes(i.project_id)
  );
  const archivedActions = dc.core.detectArchivedAssignments(todoArchivedAssigned, dc.cfg, agentIds);
  const archivedCap = dc.cfg.CAPS.archivedAgentPerCycle ?? 5;
  let archivedFired = 0;
  for (const a of archivedActions) {
    if (archivedFired >= archivedCap) break;
    dc.log('archived_agent_unassign', { identifier: a.identifier, assigneeId: a.assigneeId, applied: !dryRun });
    if (dryRun) { archivedFired++; continue; }
    try {
      dc.spawn.unassignIssue(a.identifier);
      archivedFired++;
    } catch (e) {
      dc.log('archived_agent_unassign_error', { identifier: a.identifier, error: e.message });
    }
  }
}

// ---- one cycle -------------------------------------------------------------
// opts: { backlog, spawn, cfg, core, log, sleep, dryRun, noZombie, maxAssign, now, initialBlockedRuntimes, heartbeatFile, tenantId, skipLimiter }
// Every dependency defaults to the live module-level singleton, so calling
// cycle() with no args (from main()) is exactly the original live behavior.
// Returns { todo, picked, assigned }.
// opts.initialBlockedRuntimes: Set<string> — pre-seed blockedRuntimes before any pass runs (tests only).
// opts.heartbeatFile: rewritten after every cycle_summary. Only main()/
// mainMultiTenant() pass it, so tests calling cycle() touch no files.
// opts.tenantId: the decision records' tenant_id (default AURIGA_TENANT_ID).
// opts.skipLimiter: lib/decisions.mjs createSkipLimiter(), kept across cycles
// so a guarded skip is recorded at most once per issue per window (PANT-816).
// opts.priorityShareCounts: PRIORITY_SHARE counters ({ band: slots }), kept
// across cycles like skipLimiter (PANT-2967); omitted = a fresh share.
//
// PANT-817: exactly one `cycle_summary` closes every cycle, including one
// that throws part-way (emitted from `finally`, then the error propagates to
// the caller's cycle_error/tenant_cycle_error handling as before).
export async function cycle(opts = {}) {
  const baseLog = opts.log || log;
  const counter = createCycleCounter();
  const state = { issuesScanned: 0, blockedRuntimes: null };
  const startedAt = Date.now();
  let result = null;
  let thrown = null;
  try {
    result = await runCycle({ ...opts, log: counter.wrap(baseLog) }, state);
    return result;
  } catch (e) {
    thrown = e;
    throw e;
  } finally {
    const summary = {
      ts: new Date().toISOString(),
      duration_ms: Date.now() - startedAt,
      issues_scanned: state.issuesScanned,
      todo: result ? result.todo : null,
      picked: result ? result.picked : null,
      assigned: result ? result.assigned : null,
      passes: counter.passes(),
      errors: counter.errors() + (thrown ? 1 : 0),
      aborted: Boolean(thrown),
      ...(thrown ? { abort_error: thrown.message } : {}),
      ...(result && result.writesHeld ? { writes_held: result.writesHeld } : {}),
      blocked_runtimes: state.blockedRuntimes ? [...state.blockedRuntimes].sort() : [],
      dry_run: opts.dryRun ?? DRY,
      ...(opts.trigger ? { trigger: opts.trigger } : {}),
    };
    try { baseLog('cycle_summary', summary); } catch {}
    if (opts.heartbeatFile) {
      try { writeHeartbeat(opts.heartbeatFile, { ...summary, pid: process.pid }); }
      catch (e) { try { baseLog('heartbeat_error', { file: opts.heartbeatFile, error: e.message }); } catch {} }
    }
  }
}

// The first adapter's reason its writes may not go out now, or null.
// writesReady is optional: adapters without one (stub, multica) never hold.
function writesHeldReason(...adapters) {
  for (const a of adapters) {
    if (!a || typeof a.writesReady !== 'function') continue;
    const r = a.writesReady();
    if (r && r.ok === false) return r.reason || 'writes not ready';
  }
  return null;
}

// Multica's agent roster via the backlog adapter, or null (no change) when the
// adapter has no listAgents() or the read fails.
function readAgentRoster(backlog, logImpl) {
  if (typeof backlog.listAgents !== 'function') return null;
  try { return backlog.listAgents(); }
  catch (e) { logImpl('agent_roster_error', { error: e.message }); return null; }
}

// PANT-2963: pantheon-v2's runner registry via the backlog adapter, or null (keep
// the hard-coded seed/planning routing) when the adapter has no listRunners() or
// the read fails. The fallback is logged once per outage, not every cycle.
function readRunnerRegistry(backlog, logImpl, logState) {
  if (typeof backlog.listRunners !== 'function') return null;
  let runners = null;
  let error = null;
  try { runners = backlog.listRunners(); } catch (e) { error = e.message; }
  // A non-empty read whose descriptors are all unusable falls back too
  // (withRunnerRegistry drops them), so it is logged the same way.
  const usable = Array.isArray(runners) && withRunnerRegistry({}, runners).RUNNERS;
  if (usable) {
    logState.runnerRegistryFallbackLogged = false;
    return runners;
  }
  if (!logState.runnerRegistryFallbackLogged) {
    logState.runnerRegistryFallbackLogged = true;
    const reason = error || (Array.isArray(runners) && runners.length ? 'no usable runner descriptors' : 'registry unreadable or empty');
    logImpl('runner_registry_fallback', { error: reason, note: 'routing seeds by hard-coded labels to the default planning agent' });
  }
  return null;
}

async function runCycle(opts, state) {
  const backlog = opts.backlog || defaultBacklog;
  const spawn = opts.spawn || defaultSpawn;
  // PANT-1676: Pantheon's derived agent->lane index replaces the hand-kept
  // shipped map for this cycle; operator pins still win, and an unreachable
  // endpoint (or no report yet) keeps routing from the JSON file. Read before
  // lane gating so withLaneState sees the effective map. The fallback is logged
  // once per process when first seen, not every cycle of an outage (the daemon
  // passes opts.laneMapLogState across cycles; --once re-reads each process).
  const baseCfg = opts.cfg || cfg;
  // NODE_TEST_CONTEXT: imported tests never reach the network for this read
  // (same guard as the disk-backoff read below); they inject opts.readDerivedLaneMap.
  const derivedSnapshot = opts.readDerivedLaneMap
    ? await opts.readDerivedLaneMap(opts.derivedLaneMapOpts || {})
    : process.env.NODE_TEST_CONTEXT
      ? { agents: {}, generatedAt: null, mode: null, error: null, source: 'fallback' }
      : await readDerivedLaneMap(opts.derivedLaneMapOpts || {});
  const laneMapLogState = opts.laneMapLogState || state;
  if (derivedSnapshot.error && derivedSnapshot.source === 'fallback' && !laneMapLogState.laneMapFallbackLogged) {
    laneMapLogState.laneMapFallbackLogged = true;
    (opts.log || log)('lane_map_fallback', { error: derivedSnapshot.error, note: 'routing from agent-lanes.json + config pins' });
  } else if (derivedSnapshot.source === 'live') {
    laneMapLogState.laneMapFallbackLogged = false;
  }
  const cycleCfg = withDerivedAgentLanes(baseCfg, derivedSnapshot, opts.agentLanesFallback || {});
  const laneState = opts.readLaneState || Object.keys(cycleCfg.AGENT_LANES || {}).length
    ? await (opts.readLaneState || readLaneState)() : { lanes: [], error: null, source: null };
  // PANT-1603: agents archived in Multica are out, whatever config says.
  // PANT-2963: seeds and label-claimed tickets route to the registry's runners.
  const cfgImpl = withRunnerRegistry(
    withAgentRoster(withLaneState(cycleCfg, laneState), readAgentRoster(backlog, opts.log)),
    readRunnerRegistry(backlog, opts.log || log, laneMapLogState),
  );
  const coreImpl = opts.core || core;
  const logImpl = opts.log;
  const sleepImpl = opts.sleep || sleep;
  const dryRun = opts.dryRun ?? DRY;
  const noZombie = opts.noZombie ?? NO_ZOMBIE;
  const maxAssign = opts.maxAssign ?? Infinity;
  const now = opts.now ?? Date.now();

  // PANT-1159 (auriga#265): when core-api writes can't carry the operator token
  // right now (its lookup just failed transiently), hold the whole cycle rather
  // than send writes core-api would refuse with a 401 -- a refused rerun or
  // assign loses the decision behind it, while re-deciding next cycle is
  // cheap. Checked before any pass so no pass starts work it can't finish.
  if (!dryRun) {
    const held = writesHeldReason(backlog, spawn);
    if (held) {
      logImpl('cycle_writes_held', { reason: held });
      return { todo: null, picked: 0, assigned: 0, writesHeld: held };
    }
  }

  // t015 — orchestrator hand-up: read once per cycle, same pattern as every
  // other per-cycle config read. `createRemoteBacklog` is injectable so a
  // test can stand up a stub adapter instead of a real cross-board HTTP
  // call — see this file's own opts.backlog/opts.spawn precedent.
  const loadTopologyImpl = opts.loadTopology || loadRealTopology;
  const loadExternalConfigImpl = opts.loadExternalConfig || loadExternalConfig;
  const createRemoteBacklog = opts.createRemoteBacklog || createPantheonV2L2BacklogAdapter;
  const topology = loadTopologyImpl();
  const externalConfig = loadExternalConfigImpl();
  const parentBoardConfig = resolveParentBoardConfig(topology, externalConfig);
  // t016 — orchestrator hand-down: every registered child's board config
  // (null when unreachable), resolved from the same per-cycle reads.
  const childBoards = resolveChildBoardConfigs(topology, externalConfig);

  // `issues` itself is fetched board-wide (scanIds spans every known project, not
  // just this tenant's own cfgImpl.PROJECT_IDS) because dependency-graph resolution
  // (detectUnblocks' declared-deps check, etc.) needs to see the WHOLE board to
  // read a sibling issue's status, even outside this tenant's own aligned set.
  //
  // CORRECTION (2026-09-13): an earlier version of this comment claimed "only
  // observation goes board-wide" and asserted selectAssignments was the only pass
  // that needed a cfgImpl.PROJECT_IDS filter. That was WRONG and caused a real,
  // live incident — every one of the STATUS passes below (unblock, parent-rollup,
  // run-completion, verified-done, changeback, false-done) actually WRITES
  // (setIssueStatus/unassignIssue), it is not read-only observation, and none of
  // them were filtering their own input to cfgImpl.PROJECT_IDS before this fix. A
  // second tenant's Auriga instance was confirmed live mutating another tenant's
  // ticket status (a real dostal-tech PANT-* ticket, unblocked by the
  // firefly-events instance). Every pass below now filters its own candidate set
  // to cfgImpl.PROJECT_IDS at the point it's computed — look for that filter
  // locally at each pass rather than trusting a blanket claim here again.
  const discovered = backlog.listAllProjectIds();
  const scanIds = [...new Set([...(discovered.length ? discovered : cfgImpl.PROJECT_IDS), ...cfgImpl.PROJECT_IDS])];
  const issues = backlog.listAllIssues(scanIds);
  state.issuesScanned = issues.length;
  // In_progress issues + their runs. Fetched up front because capacity needs them too
  // (PANT-846): computeInflight counts an in_progress issue only while it has an active
  // run, so a zombie or a parent waiting on sub-issues stops holding a RUNTIME_CAP slot.
  // inProgress (and the state-machine passes below) stay DISPATCH-scoped to
  // cfgImpl.PROJECT_IDS; runs are additionally fetched, read-only, for any in_progress
  // issue assigned to one of this tenant's agents elsewhere on the board, since those
  // count against the same caps. A failed fetch leaves the issue on the status-based count.
  const isInProgressStatus = (i) => [
    ISSUE_STATUS.IN_PROGRESS, ISSUE_STATUS_ALT_SPELLINGS.IN_PROGRESS_SPACED, ISSUE_STATUS.RUNNING,
  ].includes((i.status || '').toLowerCase());
  const inProgress = issues.filter((i) => isInProgressStatus(i) && cfgImpl.PROJECT_IDS.includes(i.project_id));
  const runsByIssue = {};
  for (const i of inProgress) runsByIssue[i.identifier] = backlog.getIssueRuns(i.identifier);
  const agentIds = new Set(Object.values(cfgImpl.AGENTS).map((a) => a.id));
  for (const i of issues) {
    if (!isInProgressStatus(i) || !agentIds.has(i.assignee_id) || runsByIssue[i.identifier]) continue;
    try { runsByIssue[i.identifier] = backlog.getIssueRuns(i.identifier); }
    catch (e) { logImpl('inflight_runs_error', { identifier: i.identifier, error: e.message }); }
  }
  const runningInflight = coreImpl.computeInflight(issues, cfgImpl.AGENTS, {
    runsByIssue, now, staleMs: cfgImpl.CAPS.zombieStaleMs,
  });
  // Assigned todos + their runs (PANT-1158, auriga#266). Between assign and start an
  // issue is `todo`, so computeInflight misses it; one with a live run in the runtime
  // still holds a slot. Fetched board-wide for this tenant's agents, like the
  // in_progress runs above, and reused by the assigned-idle pass below. A failed fetch
  // leaves the issue uncounted (computeQueuedHeld counts only a known live run).
  const todoRunsByIssue = {};
  for (const i of issues) {
    if ((i.status || '').toLowerCase() !== ISSUE_STATUS.TODO || !agentIds.has(i.assignee_id) ||
        hasUnfinishedNativeBlockers(i)) continue;
    try { todoRunsByIssue[i.identifier] = backlog.getIssueRuns(i.identifier); }
    catch (e) { logImpl('queued_runs_error', { identifier: i.identifier, error: e.message }); }
  }
  const queuedHeld = coreImpl.computeQueuedHeld(issues, cfgImpl.AGENTS, {
    runsByIssue: todoRunsByIssue, now,
    staleMs: cfgImpl.CAPS.assignedIdleStaleMs ?? cfgImpl.CAPS.zombieStaleMs,
    queuedStaleMs: cfgImpl.CAPS.assignedIdleQueuedStaleMs ?? Infinity,
  });
  // Slots held per agent: running + queued. Every capacity check below (cascade,
  // zombie, assigned-idle, fresh routing) reads this map, and commitDispatch adds to
  // it, so a queued dispatch counts against max_inflight and RUNTIME_CAP.
  // PANT-1445 (pantheon-v2#527): a provider limit seen on this tenant's own runs
  // takes the whole lane (account) out until its reset, on top of what Heimdall
  // reports, so every pass below routes around it. Each limit is also reported
  // to Heimdall as a failure outcome of the decision that sent the run there, so
  // Heimdall marks the lane itself (best-effort; only for a decision whose lane is
  // the one that ran, see selectRoute in the spawn adapter).
  {
    // opts.observedLimitStore ({ read, write }) keeps limits across cycles; main()
    // passes the file-backed one. Without it (tests, embedders) nothing persists.
    const limitStore = opts.observedLimitStore;
    let prior = [];
    try { prior = limitStore ? limitStore.read() : []; } catch (e) { logImpl('lane_limit_store_error', { error: e.message }); }
    const limits = observedLaneLimits(
      [...Object.entries(runsByIssue), ...Object.entries(todoRunsByIssue)],
      cfgImpl, now, cfgImpl.CAPS.redispatchCooldownMs, prior,
    );
    if (limitStore && !dryRun) {
      try { limitStore.write([...limits.values()]); } catch (e) { logImpl('lane_limit_store_error', { error: e.message }); }
    }
    const priorKey = new Set(prior.map((p) => `${p.laneId}@${p.failedMs}`));
    if (limits.size) {
      Object.assign(cfgImpl, withObservedLaneLimits(cfgImpl, limits));
      for (const l of limits.values()) {
        // Logged and reported once, when first seen; later cycles carry it silently
        // (decision records still name it through the agents' availabilityReason).
        if (priorKey.has(`${l.laneId}@${l.failedMs}`)) continue;
        logImpl('lane_limit_observed', {
          lane: l.laneId, identifier: l.identifier, agent_id: l.agentId,
          until: new Date(l.untilMs).toISOString(), error: l.error,
        });
        if (dryRun) continue;
        const limitAgent = Object.entries(cfgImpl.AGENTS).find(([, a]) => a?.id && a.id === l.agentId)?.[0];
        reportOutcome({ spawn, log: logImpl }, l.identifier, 'failure', {
          error: { message: l.error }, executed_lane: l.laneId, source: 'auriga-observed-run-failure',
        }, limitAgent ? { agent: limitAgent } : undefined);
      }
    }
  }
  // PANT-1397: a runtime whose newest runs all failed (not on a provider limit)
  // across tickets is broken, whatever Heimdall says about its lanes (dragon's
  // opencode runtime, 2026-11-17: tmpfs full, every run exit 1). Its agents are
  // out until the cooldown passes; the next run after that is the probe. Run
  // again below with the in_review runs, which is where the reviewers' runs are.
  // opts.runtimeHealthStore ({ read, write }) keeps the run history across --once
  // cycles and tells the nurse (bin/runtime-health-check.sh in pantheon-v2).
  const healthOpts = runtimeHealthOptions(cfgImpl.CAPS);
  const healthStore = opts.runtimeHealthStore;
  let healthState = null;
  let healthReported = null;
  // PANT-1445 (pantheon-v2#527): the same streak per Heimdall lane, for a provider
  // failing on a runtime whose other lanes still succeed (Gemini, 2026-11-23).
  const applyRuntimeHealth = (runLists) => {
    if (!healthOpts.streak && !healthOpts.laneStreak) return;
    try {
      if (!healthState) {
        healthState = healthStore ? healthStore.read() : {};
        healthReported = new Set([
          ...(healthState.holds || []).map((h) => `${h.runtimeId}@${h.sinceMs}`),
          ...(healthState.laneHolds || []).map((h) => `lane:${h.laneId}@${h.sinceMs}`),
        ]);
      }
      healthState = recordRuns(healthState, runLists, now, healthOpts);
      const holds = runtimeHolds(healthState, now, healthOpts);
      const laneHolds = laneFailureHolds(healthState, cfgImpl, now, healthOpts);
      if (healthStore && !dryRun) healthStore.write(healthState, holds.values(), now, laneHolds.values());
      Object.assign(cfgImpl, withRuntimeHolds(cfgImpl, holds));
      Object.assign(cfgImpl, withLaneFailureHolds(cfgImpl, laneHolds));
      for (const h of laneHolds.values()) {
        const key = `lane:${h.laneId}@${h.sinceMs}`;
        if (healthReported.has(key)) continue;
        healthReported.add(key);
        logImpl('lane_unhealthy', {
          lane: h.laneId, streak: h.streak, identifiers: h.identifiers, agent_ids: h.agentIds,
          since: new Date(h.sinceMs).toISOString(), until: new Date(h.untilMs).toISOString(), error: h.error,
        });
      }
      for (const h of holds.values()) {
        const key = `${h.runtimeId}@${h.sinceMs}`;
        if (healthReported.has(key)) continue;
        healthReported.add(key);
        logImpl('runtime_unhealthy', {
          runtime_id: h.runtimeId, streak: h.streak, identifiers: h.identifiers, agent_ids: h.agentIds,
          since: new Date(h.sinceMs).toISOString(), until: new Date(h.untilMs).toISOString(), error: h.error,
        });
      }
    } catch (e) { logImpl('runtime_health_error', { error: e.message }); }
  };
  applyRuntimeHealth([...Object.entries(runsByIssue), ...Object.entries(todoRunsByIssue)]);
  if (!dryRun) reportFailedRuns({ spawn, cfg: cfgImpl, log: logImpl, now }, [...Object.entries(runsByIssue), ...Object.entries(todoRunsByIssue)]);
  const inflight = coreImpl.addCounts(runningInflight, queuedHeld);
  const runtimeInflight = coreImpl.computeRuntimeInflight(inflight, cfgImpl.AGENTS);
  // Observability only (NOT capacity): the raw assigned-todo backlog. If this climbs
  // while queuedHeld stays ~0, assigns are not enqueuing runs (dead-zone) — the signal
  // that used to hide inside the old inflight number and deadlock the router.
  const assignedQueued = coreImpl.computeAssignedQueued(issues, cfgImpl.AGENTS);

  const todoAll = issues.filter((i) => (i.status || '').toLowerCase() === ISSUE_STATUS.TODO && !i.assignee_id);
  // PANT-1173 (auriga#246): a backlog-parked todo is not routable work; count it apart.
  const todoPlain = todoAll.filter(isPlainTodo);
  const todo = todoPlain.filter((i) => !coreImpl.isSmokeScratch(i));
  logImpl('scan', {
    total: issues.length,
    todoUnassigned: todo.length,
    // PANT-1008: unassigned todos held back as smoke/scratch, so they're never invisible.
    todoSmokeScratch: todoPlain.length - todo.length,
    todoParked: todoAll.length - todoPlain.length,
    inflight: runningInflight,
    queuedHeld,
    runtimeInflight,
    assignedQueued,
    // PANT-1385: proves which code and lane map this cycle ran with.
    build: BUILD_FINGERPRINT,
    agentLanes: Object.keys(cfgImpl.AGENT_LANES || {}).length,
    // PANT-1676: 'live' = Pantheon's derived lane map; 'fallback' = agent-lanes.json + pins.
    laneMapSource: derivedSnapshot.source,
    ...(derivedSnapshot.generatedAt ? { laneMapGeneratedAt: derivedSnapshot.generatedAt } : {}),
    ...laneStateFields(cfgImpl.laneState),
    // PANT-1445: lanes this cycle took out on a provider limit seen on their runs.
    lanesLimitObserved: (cfgImpl.observedLaneLimits || []).map((l) => l.laneId),
    // PANT-1397: runtimes this cycle took out on a failure streak.
    runtimesHeld: (cfgImpl.runtimeHolds || []).map((h) => h.runtimeId),
    // PANT-1445: lanes this cycle took out on a failure streak (not a provider limit).
    lanesFailing: (cfgImpl.laneFailureHolds || []).map((h) => h.laneId),
    // PANT-1603: configured agents this cycle took out because Multica archived them.
    agentsArchived: cfgImpl.archivedAgents || [],
  });

  const blockedRuntimes = new Set(opts.initialBlockedRuntimes || []);
  state.blockedRuntimes = blockedRuntimes;

  // ---- hygiene: clear blocked_reasons that outlived `blocked` (PANT-930, PANT-1172) ----
  // A park writes blocked_reason alongside status blocked. When the issue later
  // leaves blocked, the key stays behind: a router give-up reason off blocked, or
  // any reason on in_review. isAgentParked already ignores it (isStalePark); this
  // pass also removes it from the board so the ticket no longer reads as parked.
  // The old value is logged. Best-effort, own projects only.
  if (typeof backlog.setIssueMetadata === 'function') {
    for (const i of issues) {
      if (!cfgImpl.PROJECT_IDS.includes(i.project_id) || !coreImpl.isStalePark(i)) continue;
      logImpl('stale_park_cleared', { identifier: i.identifier, status: i.status, blocked_reason: i.metadata.blocked_reason, applied: !dryRun });
      if (dryRun) continue;
      try { backlog.setIssueMetadata(i.identifier, { blocked_reason: '' }); }
      catch (e) { logImpl('stale_park_clear_error', { identifier: i.identifier, error: e.message }); }
    }
  }

  // ---- state-machine: blocked -> todo when declared deps clear (PAN-6662) ----
  // The multi-story crux. A story parked in `blocked` at plan time (its dep stories
  // not built yet) is invisible to every other pass — the build candidate pool only
  // scans `todo`. detectUnblocks finds blocked stories whose DECLARED depends_on graph
  // is fully satisfied and advances them to todo + unassign so they re-enter routing as
  // fresh candidates. Guard: skip any that already have runs (already built / in flight),
  // so an anomalous blocked-with-open-PR story is never re-dispatched.
  {
    // DISPATCH stays gated to this tenant's own aligned projects (2026-09-13 fix —
    // this pass WRITES setIssueStatus/unassignIssue, it is not observation; a
    // second tenant instance could otherwise unblock/reassign another tenant's
    // own blocked ticket, confirmed live). statusById/issues below stay
    // board-wide on purpose — they're read-only context for resolving a
    // declared dependency's status, never mutated.
    const blockedIssues = issues.filter((i) => (i.status || '').toLowerCase() === ISSUE_STATUS.BLOCKED && cfgImpl.PROJECT_IDS.includes(i.project_id));
    const statusById = new Map(issues.map((i) => [i.id, (i.status || '').toLowerCase()]));
    // Pass the WHOLE board so DESCRIPTION-declared slug deps resolve against siblings
    // (metadata-only dep resolution missed the m-02-depends-on-m-01 case).
    // Zero-prior-runs guard (PANT-1052): a failed fetch returns null, which keeps the
    // story blocked this cycle rather than risk re-dispatching a parked ticket.
    const runsOf = (i) => {
      try { return backlog.getIssueRuns(i.identifier); }
      catch (e) { logImpl('unblock_runs_error', { identifier: i.identifier, error: e.message }); return null; }
    };
    const unblocks = coreImpl.detectUnblocks(blockedIssues, statusById, issues, cfgImpl, runsOf);
    for (const u of unblocks) {
      logImpl('advance', { identifier: u.identifier, from: ISSUE_STATUS.BLOCKED, to: ISSUE_STATUS.TODO, applied: !dryRun, ...(u.clearBlockedReason ? { reason: 'dependency-park-cleared' } : {}) });
      if (!dryRun) {
        try {
          backlog.setIssueStatus(u.identifier, ISSUE_STATUS.TODO);
          try { spawn.unassignIssue(u.identifier); } catch (e) { logImpl('unblock_unassign_error', { identifier: u.identifier, error: e.message }); }
          // PANT-1117: a re-queued `dependency:<ids>` park drops its reason so the
          // ticket no longer reads as parked.
          if (u.clearBlockedReason && typeof backlog.setIssueMetadata === 'function') {
            try { backlog.setIssueMetadata(u.identifier, { blocked_reason: '' }); }
            catch (e) { logImpl('unblock_clear_reason_error', { identifier: u.identifier, error: e.message }); }
          }
        } catch (e) { logImpl('advance_error', { identifier: u.identifier, to: ISSUE_STATUS.TODO, error: e.message }); }
      }
    }

    // ---- state-machine: parent/epic -> done when every child is terminal ----
    // Nothing else closes a parent when its last child completes. Fires only when
    // ALL of a parent's visible children are done/cancelled and the parent isn't
    // already terminal. Observation is board-wide (mirrors detectUnblocks: children
    // may live in discovered-only projects outside PROJECT_IDS). Mutation is still
    // gated to PROJECT_IDS parents only — never roll up a cross-tenant parent.
    const parentDone = coreImpl.detectParentDone(issues, cfgImpl);
    for (const pd of parentDone) {
      if (!cfgImpl.PROJECT_IDS.includes(pd.projectId)) continue; // never mutate cross-tenant parent
      logImpl('advance', { identifier: pd.identifier, to: ISSUE_STATUS.DONE, kind: 'parent-rollup', applied: !dryRun });
      if (!dryRun) {
        try { backlog.setIssueStatus(pd.identifier, ISSUE_STATUS.DONE); } catch (e) { logImpl('advance_error', { identifier: pd.identifier, to: ISSUE_STATUS.DONE, error: e.message }); }
      }
    }
  }

  // ---- state-machine: in_progress -> in_review, in_review -> done ----
  // Pure-code, no agent calls. Single-instance pidfile lock (acquireLock above)
  // makes each cycle atomic w.r.t. other router processes; re-deriving the
  // candidate set fresh from board state every cycle makes both transitions
  // idempotent (a transitioned issue simply drops out of its source filter).
  // DISPATCH-scoped (writes setIssueStatus) — see the blocked->todo pass above.
  // PANT-1383: a finished run only promotes an issue that is reviewable: no open
  // children, a linked PR/branch, and a head that moved since the router last
  // promoted it. Anything else stays in_progress, the hold recorded in metadata (FFE-1598, PANT-1457).
  const completions = coreImpl.detectRunCompletions(inProgress, runsByIssue, now, cfgImpl, issues);
  const holdCtx = { backlog, log: logImpl, dryRun };
  for (const c of completions) {
    const issueObj = issues.find((i) => i.identifier === c.identifier) || { identifier: c.identifier, id: c.issueId, metadata: {} };
    const prs = gatePrs(backlog, logImpl, issueObj, fetchPrs(backlog, logImpl, c.identifier));
    const hold = coreImpl.reviewHoldReason(issueObj, issues, prs, cfgImpl, { metaKey: core.REVIEW_PROMOTED_HEAD_KEY });
    if (hold) { holdOutOfReview(holdCtx, issueObj, hold, 'promotion'); continue; }
    logImpl('advance', { identifier: c.identifier, to: ISSUE_STATUS.IN_REVIEW, applied: !dryRun });
    if (!dryRun) {
      try {
        backlog.setIssueStatus(c.identifier, ISSUE_STATUS.IN_REVIEW);
        if (typeof backlog.setIssueMetadata === 'function') {
          try {
            backlog.setIssueMetadata(c.identifier, {
              [core.REVIEW_PROMOTED_HEAD_KEY]: core.reviewHeadKey(issueObj, prs), [core.REVIEW_HOLD_KEY]: '',
            });
          } catch (e) { logImpl('advance_error', { identifier: c.identifier, op: 'metadata', error: e.message }); }
        }
      } catch (e) { logImpl('advance_error', { identifier: c.identifier, to: ISSUE_STATUS.IN_REVIEW, error: e.message }); }
    }
  }

  // DISPATCH-scoped (feeds review-dispatch further down) — see the blocked->todo pass above.
  const inReview = issues.filter((i) => (i.status || '').toLowerCase() === ISSUE_STATUS.IN_REVIEW && cfgImpl.PROJECT_IDS.includes(i.project_id));

  // ---- state-machine: in_review -> done on a verified merged PR ----
  // Each in_review issue is checked for a real merged PR via getIssuePullRequests.
  // detectVerifiedDone requires a real merge (state=merged or merged_at set) — never
  // fires on an open/closed PR, never fires on smoke/scratch issues or human-owned stories.
  const verifiedThisCycle = new Set();
  const prsByIssue = {}; // also feeds the PANT-1383 review gate below
  {
    for (const i of inReview) {
      try { prsByIssue[i.identifier] = backlog.getIssuePullRequests(i.identifier) || []; }
      catch (e) { prsByIssue[i.identifier] = []; logImpl('prs_fetch_error', { identifier: i.identifier, error: e.message }); }
    }
    const verifiedDone = coreImpl.detectVerifiedDone(inReview, prsByIssue, cfgImpl, issues);
    for (const vd of verifiedDone) {
      logImpl('advance', { identifier: vd.identifier, to: ISSUE_STATUS.DONE, kind: 'verified-done', applied: !dryRun });
      if (!dryRun) {
        try { backlog.setIssueStatus(vd.identifier, ISSUE_STATUS.DONE); }
        catch (e) { logImpl('advance_error', { identifier: vd.identifier, to: ISSUE_STATUS.DONE, error: e.message }); }
        // Every pending pass (build and review) succeeded: the PR merged.
        reportOutcome({ spawn, log: logImpl }, vd.identifier, 'success');
      }
    }
    for (const vd of verifiedDone) verifiedThisCycle.add(vd.identifier);
  }
  // Exclude just-advanced issues from the review-dispatch snapshot so a stale
  // run on a now-done ticket does not trigger a spurious rerun-review in this
  // same cycle (PANT-431; mirrors the `cascaded` exclusion in selectAssignments below).
  // PANT-1383: the review gate. An in_review issue with open children, with no
  // linked PR/branch, or back in review on the head the router already sent to a
  // review squad is never dispatched. It is dropped from BOTH the review-capacity
  // count and the pick list (never a phantom slot, PANT-737) and waits in
  // in_review, the hold recorded in metadata, never a comment (PANT-1457). Only issues headed for a FRESH review (not held
  // by a current/former reviewer) take the loop check: a review in flight on the
  // same head is the normal case, not a loop.
  const reviewPhaseAgentIds = new Set([
    ...(cfgImpl.REVIEW_LANE || []).map((n) => cfgImpl.AGENTS[n]?.id),
    ...(cfgImpl.FORMER_REVIEW_AGENT_IDS || []),
  ].filter(Boolean));
  const reviewHeld = new Set();
  for (const i of inReview) {
    if (verifiedThisCycle.has(i.identifier)) continue;
    if (coreImpl.isReviewDispatchSkipped(i, cfgImpl)) continue; // never dispatched anyway
    const fresh = !reviewPhaseAgentIds.has(i.assignee_id);
    // PANT-1457: PR urls on the ticket count; stored back so the dispatch's
    // head key below matches what the gate saw.
    prsByIssue[i.identifier] = gatePrs(backlog, logImpl, i, prsByIssue[i.identifier] || []);
    const hold = coreImpl.reviewHoldReason(i, issues, prsByIssue[i.identifier], cfgImpl,
      fresh ? { metaKey: core.REVIEW_DISPATCHED_HEAD_KEY } : {});
    if (!hold) continue;
    reviewHeld.add(i.identifier);
    holdOutOfReview(holdCtx, i, hold, 'review');
  }
  const inReviewForDispatch = (verifiedThisCycle.size || reviewHeld.size)
    ? inReview.filter((i) => !verifiedThisCycle.has(i.identifier) && !reviewHeld.has(i.identifier))
    : inReview;

  // ---- state-machine: changes_requested -> todo (review loop-back) ----
  // The review lane sets changes_requested as the formal "send back" signal;
  // the router owns the todo transition + unassign so a build lane can pick
  // the story up again. This is the durable code path — never rely solely on
  // agent free-text for a status mutation the state machine should handle.
  // DISPATCH-scoped (writes setIssueStatus/unassignIssue) — see the
  // blocked->todo pass above.
  {
    const changesRequested = issues.filter((i) => (i.status || '').toLowerCase() === ISSUE_STATUS.CHANGES_REQUESTED && cfgImpl.PROJECT_IDS.includes(i.project_id));
    const changeBacks = coreImpl.detectChangesRequested(changesRequested, cfgImpl, issues);
    for (const cb of changeBacks) {
      logImpl('advance', { identifier: cb.identifier, from: ISSUE_STATUS.CHANGES_REQUESTED, to: ISSUE_STATUS.TODO, applied: !dryRun });
      if (!dryRun) {
        try {
          backlog.setIssueStatus(cb.identifier, ISSUE_STATUS.TODO);
          try { spawn.unassignIssue(cb.identifier); } catch (e) { logImpl('changeback_unassign_error', { identifier: cb.identifier, error: e.message }); }
        } catch (e) { logImpl('advance_error', { identifier: cb.identifier, to: ISSUE_STATUS.TODO, error: e.message }); }
      }
    }
  }

  // ---- CASCADE RE-DISPATCH: a completed story enqueues its now-unblocked dependents ----
  // THE self-draining fix. Pure code, no agent/LLM. When a story is done, any
  // dependent whose FULL dependency graph is now satisfied is ENQUEUED immediately
  // (assignee-mutation alone never enqueues — the dead-zone — so a completion event
  // historically re-fired nothing and a chain only advanced on a manual
  // `multica issue rerun`). The completed set is derived from the LIVE board (done
  // stories), not only this-cycle merges, because a story usually reaches `done` via
  // an agent setting status directly, not via the router's merged-PR gate — a purely
  // event-based trigger would miss most completions and never self-heal an already-
  // stuck chain. Idempotent + bounded: skips any dependent with an active run or an
  // existing PR, caps per cycle (cfgImpl.CAPS.perCycleCascade), and records each handled
  // identifier in `cascaded` so selectAssignments below does not double-dispatch it.
  const cascaded = new Set();
  // PANT-3987: per-project in-flight counts (cycle-start snapshot) and this
  // cycle's dispatches per project, shared by cascade and selectAssignments.
  const countedIssueIds = new Set();
  const projectInflight = coreImpl.computeProjectInflight ? coreImpl.computeProjectInflight(issues, countedIssueIds) : {};
  const projectCycleAssigns = {};
  const countProjectDispatch = ({ projectId, issueId }) => {
    if (countedIssueIds.has(issueId)) return;
    if (projectId) projectCycleAssigns[projectId] = (projectCycleAssigns[projectId] || 0) + 1;
  };
  // Accumulate per-runtime assignments across cascade AND zombie loops so the
  // per-runtime cap is enforced within each loop and across both sequentially.
  // selectAssignments derives its own runtimeInflight from inflight, so it is
  // unaffected; this only fixes the within-loop gap.
  const loopRtProjected = {};
  const priorAgentCycleAssigns = {};
  // Shared state for commitDispatch(): every dispatch below reserves these
  // counters and propagates rate limits into blockedRuntimes the same way.
  // skipLimiter persists across cycles when the caller passes one (main() and
  // mainMultiTenant() do); otherwise it only dedupes skips within this cycle.
  const skipLimiter = opts.skipLimiter || createSkipLimiter();
  skipLimiter.tick();
  const dc = {
    spawn, backlog, cfg: cfgImpl, core: coreImpl, log: logImpl, sleep: sleepImpl, now, issues,
    blockedRuntimes, inflight, queuedHeld, loopRtProjected, priorAgentCycleAssigns, assigned: 0,
    dryRun, maxAssign, skipLimiter, skipWindow: cfgImpl.CAPS.decisionSkipWindowCycles ?? 10,
    tenantId: opts.tenantId ?? process.env.AURIGA_TENANT_ID ?? null,
    instanceId: process.env.AURIGA_INSTANCE_ID ?? null,
    // identifier -> model of this cycle's per-task overrides (PANT-1327), so a
    // forced rerun after an override assign keeps the same model.
    modelOverrides: new Map(),
    diskBackoff: false,
  };
  // PANT-1235: while core-api says the Docker VM disk is in back-off, do not
  // start new work (new assigns, cascade, zombie recovery, assigned-idle
  // reruns). Reviews and unassigns still run. Unreachable or 502 fails open.
  // Tests inject opts.readDiskBackoff; under node:test the live read is skipped
  // unless injected, so a full hive disk cannot flake the suite.
  {
    const readDisk = opts.readDiskBackoff
      || (process.env.NODE_TEST_CONTEXT ? null : () => readDiskBackoff({ baseUrl: PANTHEON_API_URL }));
    if (readDisk) {
      try {
        const disk = await readDisk();
        if (disk && disk.backoff) {
          dc.diskBackoff = true;
          logImpl('disk_backoff', { status: disk.status ?? 503 });
        }
      } catch (e) {
        logImpl('disk_backoff_error', { error: e.message });
      }
    }
  }
  const blockedByDisk = (identifier, pass) => {
    if (!dc.diskBackoff) return false;
    logImpl('skip', { identifier, pass, reason: 'disk-backoff' });
    skipDecision(dc, { identifier, pass, reason: 'disk-backoff' });
    return true;
  };
  for (const issue of issues) {
    if (!cfgImpl.PROJECT_IDS.includes(issue.project_id) ||
        isTerminalIssueStatus((issue.status || '').toLowerCase()) ||
        !hasUnfinishedNativeBlockers(issue)) continue;
    const pass = isPlainTodo(issue) && agentIds.has(issue.assignee_id) ? 'assigned-idle' : 'build';
    skipDecision(dc, { identifier: issue.identifier, pass, reason: 'waiting_on_blockers' });
  }
  // Guard inputs for dispatchEligible(), read fresh at each call.
  const guardCtx = (extra = {}) => ({
    cfg: cfgImpl, allIssues: issues,
    assigned: dc.assigned, maxAssign, blockedRuntimes,
    agentCycleAssigns: priorAgentCycleAssigns, perCyclePerAgent: cfgImpl.CAPS.perCyclePerAgent ?? Infinity,
    now,
    ...extra,
  });
  const agentNameById = (id) => Object.entries(cfgImpl.AGENTS).find(([, a]) => a.id === id)?.[0];
  {
    const doneIds = new Set(
      issues
        .filter((i) => isTerminalIssueStatus((i.status || '').toLowerCase()))
        .map((i) => i.id)
    );
    const statusById = new Map(issues.map((i) => [i.id, (i.status || '').toLowerCase()]));
    const cascades = coreImpl.detectCascadeDispatch(issues, doneIds, statusById, cfgImpl);
    let cascadeFired = 0;
    for (const c of cascades) {
      const issueObj = issues.find((i) => i.id === c.issueId) || { identifier: c.identifier };
      if (blockedByDisk(c.identifier, 'cascade')) continue;
      // PANT-3987: a project at its in-flight limit gets no cascade dispatch either.
      const wipSkip = coreImpl.projectWipReason
        ? coreImpl.projectWipReason(c.projectId, cfgImpl, projectInflight, projectCycleAssigns, countedIssueIds.has(c.issueId))
        : null;
      if (wipSkip) {
        logImpl('cascade_skip', { identifier: c.identifier, reason: wipSkip, projectId: c.projectId });
        skipDecision(dc, { identifier: c.identifier, pass: 'cascade', reason: wipSkip });
        continue;
      }
      const pre = dispatchEligible(issueObj, 'cascade', guardCtx({ passCount: cascadeFired, passCap: cfgImpl.CAPS.perCycleCascade }));
      if (pre.stop) { skipDecision(dc, { identifier: c.identifier, pass: 'cascade', reason: pre.reason }); break; }
      if (!pre.ok) {
        logImpl('cascade_skip', { identifier: c.identifier, reason: pre.reason });
        skipDecision(dc, { identifier: c.identifier, pass: 'cascade', reason: pre.reason });
        continue;
      }
      // Idempotency 1: never re-fire a story that already has an active run.
      let issueRuns = [];
      let runsKnown = true;
      try { issueRuns = backlog.getIssueRuns(c.identifier); }
      catch (e) { runsKnown = false; logImpl('cascade_runs_error', { identifier: c.identifier, error: e.message }); }
      // PANT-1052: a BLOCKED dependent that already ran was parked by an agent or a
      // human, not by its deps — never flip it back to todo and rerun it. Same
      // zero-prior-runs guard as the blocked->todo pass; unknown runs count as "ran".
      if (c.status === ISSUE_STATUS.BLOCKED && (!runsKnown || issueRuns.length > 0)) {
        const reason = runsKnown ? 'parked-with-runs' : 'runs-unknown';
        logImpl('cascade_skip', { identifier: c.identifier, reason });
        skipDecision(dc, { identifier: c.identifier, pass: 'cascade', reason });
        continue;
      }
      if (issueRuns.some((r) => coreImpl.classifyRun(r, now).active)) {
        logImpl('cascade_skip', { identifier: c.identifier, reason: 'active-run' }); continue;
      }
      // Idempotency 2b: skip a story whose last run completed within the cooldown window
      // (bounds tight fail-retry loops — PAN-7771). Run age is free from the already-fetched
      // getIssueRuns result — same bounded-stateless idiom as zombieMaxAttempts.
      // Add to `cascaded` so selectAssignments also skips it this cycle.
      const lrForCooldown = coreImpl.latestRun(issueRuns);
      if (lrForCooldown) {
        const lrC = coreImpl.classifyRun(lrForCooldown, now);
        if (!lrC.active && lrC.ageMs < (cfgImpl.CAPS.redispatchCooldownMs ?? (15 * 60 * 1000))) {
          logImpl('cascade_skip', { identifier: c.identifier, reason: 'redispatch-cooldown', ageMs: lrC.ageMs });
          cascaded.add(c.identifier);
          continue;
        }
      }
      logImpl('cascade_dispatch', { identifier: c.identifier, from: c.status, projectId: c.projectId, applied: !dryRun });
      // Dry-run stops just before the first write (the blocked->todo advance
      // below is live-only) and still picks the agent, so it records the same
      // decision the live cycle would.
      if (!dryRun) {
        try {
          if (c.status === ISSUE_STATUS.BLOCKED) backlog.setIssueStatus(c.identifier, ISSUE_STATUS.TODO);
        } catch (e) { logImpl('cascade_error', { identifier: c.identifier, error: e.message }); continue; }
      }
      // Ensure an assignee on the story's lane, then rerun to FORCE-ENQUEUE (rerun
      // re-enqueues the CURRENT assignment; assignee-mutation alone does not).
      // Unlike verifyAssignStarted (and spawn.dispatch()), cascade always
      // force-reruns, whether or not the assign already enqueued a run.
      const maxPerAgentCascade = cfgImpl.CAPS.perCyclePerAgent ?? Infinity;
      const trace = {};
      const agent = coreImpl.chooseAgentForProject(c.projectId, cfgImpl, inflight, runtimeInflight, { perAgent: {}, perRuntime: loopRtProjected, perAgentCycle: priorAgentCycleAssigns }, coreImpl.isHiveStory(issueObj), blockedRuntimes, maxPerAgentCascade, trace, issueObj);
      // Skip only when no agent has capacity AND the issue has no existing assignee.
      // If the issue already has an assignee, rerunIssue re-enqueues it without a
      // new assignment — no need to skip; the assigned-idle path's ~10 min lag is avoided.
      if (!agent && !issueObj.assignee_id) {
        const reason = trace.reason === 'no_capable_lane' ? 'no-capable-lane' : 'no-capacity';
        logImpl('cascade_skip', { identifier: c.identifier, reason });
        skipDecision(dc, { identifier: c.identifier, pass: 'cascade', reason, candidates: trace.candidates });
        continue;
      }
      // PANT-648: with no lane agent, the rerun goes to the existing assignee, and
      // that assignee's runtime is the one a rate limit blocks.
      const target = agent || agentNameById(issueObj.assignee_id);
      const targetRt = target && cfgImpl.AGENTS[target]?.runtime;
      const ok = dispatchEligible(issueObj, agent ? 'cascade' : 'cascade-rerun', guardCtx({ agent: target, runtime: targetRt }));
      if (!ok.ok) {
        logImpl('cascade_skip', { identifier: c.identifier, reason: ok.reason, agent: target, runtime: targetRt });
        skipDecision(dc, { identifier: c.identifier, pass: 'cascade', reason: ok.reason, agent: target, runtime: targetRt });
        continue;
      }
      // With no lane agent free, the rerun goes to the existing assignee.
      const decision = agent
        ? { reason: trace.reason, candidates: trace.candidates }
        : { reason: 'existing_assignee' };
      if (dryRun) {
        recordDecision(dc, { identifier: c.identifier, pass: 'cascade', action: agent ? 'assign' : 'rerun', agent: target, runtime: targetRt, ...decision });
        cascadeFired++; cascaded.add(c.identifier); countProjectDispatch(c); continue;
      }
      if (agent) {
        const res = commitDispatch(dc, { identifier: c.identifier, agent, runtime: targetRt, pass: 'cascade', action: 'assign', issue: issueObj, countDispatch: false, decision });
        if (!res.ok) { logImpl('cascade_error', { identifier: c.identifier, error: res.error.message }); continue; }
        await sleepImpl(cfgImpl.CAPS.verifyDelayMs);
      }
      // Commit the cascade slot and exclusion BEFORE rerun (PANT-379): a rerun
      // failure must still count toward the per-cycle cap and keep
      // selectAssignments from re-dispatching this story. `assigned` counts
      // only the rerun, an actual dispatch (PANT-677).
      cascadeFired++;
      cascaded.add(c.identifier);
      countProjectDispatch(c);
      const res = commitDispatch(dc, { identifier: c.identifier, agent: target, runtime: targetRt, pass: 'cascade', action: 'rerun', reserve: agent ? 'none' : 'slot', decision: agent ? null : decision });
      if (!res.ok) { logImpl('cascade_error', { identifier: c.identifier, error: res.error.message }); continue; }
      logImpl('cascade_enqueued', { identifier: c.identifier, agent: agent || issueObj.assignee_id });
    }
  }

  // ---- BACK-HALF: review dispatch on in_review stories ----
  // Assignment to the review agent is the idempotency marker (see
  // selectReviewDispatch) so a story under review is not re-dispatched.
  const inReviewRuns = {};
  for (const i of inReview) inReviewRuns[i.identifier] = backlog.getIssueRuns(i.identifier);
  applyRuntimeHealth(Object.entries(inReviewRuns)); // PANT-1397: reviewers' runs count too
  if (!dryRun) reportFailedRuns(dc, Object.entries(inReviewRuns));

  // inReview is already PROJECT_IDS-scoped at its own definition above (2026-09-13
  // fix — a firefly-events instance was confirmed live trying to dispatch review
  // for a real PANT-* dostal-tech ticket to its own review-lane agent, before
  // this and the whole board-wide-status-pass audit that followed it).
  const reviewInflight = coreImpl.computeReviewInflight(inReviewForDispatch, cfgImpl);
  const reviewMaxTotal = Math.min((cfgImpl.CAPS && cfgImpl.CAPS.perCycleReview) ?? 1, Math.max(0, maxAssign - dc.assigned));
  const reviewPicks = coreImpl.selectReviewDispatch(inReviewForDispatch, inReviewRuns, cfgImpl, reviewInflight, { now, maxTotal: reviewMaxTotal, blockedRuntimes, priorAgentCycleAssigns });
  const inReviewById = new Map(inReview.map((i) => [i.id, i]));
  for (const r of reviewPicks) {
    // SCALE-BY-TICKET: size the SQUAD for THIS ticket (which of product/technical/
    // qa/ux run, and whether QA drives a real browser via Playwright). Auriga stays
    // the THIN router — it computes the plan and fires ONE dispatch carrying it; the
    // auriga-review SQUAD agent reads the plan (logged here + posted onto the ticket)
    // and runs each enabled perspective, truly verifying. See core.reviewSquadPlan +
    // agents/auriga-review.instructions.md.
    const issueObj = inReviewById.get(r.issueId) || { identifier: r.identifier };
    const pre = dispatchEligible(issueObj, 'review', guardCtx());
    if (pre.stop) { skipDecision(dc, { identifier: r.identifier, pass: 'review', reason: pre.reason }); break; }
    if (!pre.ok) {
      logImpl('review_skip', { identifier: r.identifier, agent: r.agent, reason: pre.reason });
      skipDecision(dc, { identifier: r.identifier, pass: 'review', reason: pre.reason });
      continue;
    }
    const plan = coreImpl.reviewSquadPlan(issueObj, cfgImpl);
    logImpl('review', {
      identifier: r.identifier, agent: r.agent, action: r.action, reason: r.reason,
      squad: plan.tier, perspectives: plan.perspectives, playwright: plan.playwright, applied: !dryRun,
    });

    // PANT-262: give-up-review parallel to zombie give-up (detectZombies/auriga-router.mjs
    // zombie recovery). Fires after reviewMaxAttempts accumulated runs where the review
    // agent's run is consistently stale/failed — sets blocked + posts a diagnostic comment
    // so a human can find and fix the root-cause startup hang. Never retries further.
    if (r.action === 'give-up-review') {
      logImpl('review_give_up', { identifier: r.identifier, agent: r.agent, applied: !dryRun });
      recordDecision(dc, { identifier: r.identifier, pass: 'review', action: 'skip', reason: 'give_up_max_attempts', candidates: [] });
      if (!dryRun) {
        parkForHuman(dc, r.identifier, {
          blockedReason: 'review-give-up-max-attempts', comment: reviewGiveUpComment(cfgImpl, r.diagnosis), errorEvent: 'review_give_up_error',
        });
        reportOutcome(dc, r.identifier, 'timeout', { source: 'auriga-review-give-up' }, { pass: 'review' });
      }
      continue;
    }

    const reviewPass = r.action === 'dispatch-review' ? 'review' : 'review-rerun';
    const reviewRt = r.agent && cfgImpl.AGENTS[r.agent]?.runtime;
    const ok = dispatchEligible(issueObj, reviewPass, guardCtx({ agent: r.agent, runtime: reviewRt }));
    if (!ok.ok) {
      logImpl('review_skip', { identifier: r.identifier, agent: r.agent, reason: ok.reason, runtime: reviewRt });
      skipDecision(dc, { identifier: r.identifier, pass: 'review', reason: ok.reason, agent: r.agent, runtime: reviewRt });
      continue;
    }
    // A fresh review picks from the review lane (r.candidates); a rerun stays
    // on the reviewer already assigned.
    const decision = { reason: `review_tier_${plan.tier}`, candidates: r.candidates };
    const reviewAction = r.action === 'dispatch-review' ? 'assign' : 'rerun';
    if (dryRun) {
      recordDecision(dc, { identifier: r.identifier, pass: 'review', action: reviewAction, agent: r.agent, runtime: reviewRt, ...decision });
      continue;
    }

    try {
      if (r.action === 'dispatch-review') {
        postSquadPlan(dc, r.identifier, plan);
        // Reassign the in_review story to the review agent, then verify a run
        // started (Multica enqueues a run on assignment); force-rerun only if
        // the assignment did not auto-enqueue one (dead-zone fallback).
        // NOT routed through spawn.dispatch() (different contract — see spawn-adapter.mjs).
        const res = commitDispatch(dc, { identifier: r.identifier, agent: r.agent, runtime: reviewRt, pass: 'review', action: 'assign', issue: issueObj, decision });
        if (!res.ok) { logImpl('review_error', { identifier: r.identifier, agent: r.agent, error: res.error.message }); continue; }
        // PANT-1383: remember which head this review squad got, so the same head
        // coming back for another fresh review is stopped as a loop.
        if (typeof backlog.setIssueMetadata === 'function') {
          try {
            backlog.setIssueMetadata(r.identifier, {
              [core.REVIEW_DISPATCHED_HEAD_KEY]: core.reviewHeadKey(issueObj, prsByIssue[r.identifier] || []), [core.REVIEW_HOLD_KEY]: '',
            });
          } catch (e) { logImpl('review_error', { identifier: r.identifier, op: 'metadata', error: e.message }); }
        }
        await verifyAssignStarted(dc, {
          identifier: r.identifier, agent: r.agent, runtime: reviewRt, pass: 'review',
          noRunEvent: 'review_verify_no_run', okEvent: 'review_assign_enqueued',
        });
      } else {
        // rerun-review: no assign happened, always force-enqueue.
        const res = commitDispatch(dc, { identifier: r.identifier, agent: r.agent, runtime: reviewRt, pass: 'review', action: 'rerun', decision });
        if (!res.ok) { logImpl('review_error', { identifier: r.identifier, agent: r.agent, error: res.error.message }); continue; }
      }
      logImpl('review_dispatched', { identifier: r.identifier, agent: r.agent, squad: plan.tier });
      // PANT-262: post-dispatch run check, to catch the zero-output startup hang
      // THIS cycle (review_verify_no_run) rather than 30 minutes later when
      // idle_watchdog fires. For dispatch-review it's the second wait.
      await sleepImpl(cfgImpl.CAPS.verifyDelayMs);
      const run = runState(dc, r.identifier);
      if (!run.started) logImpl('review_verify_no_run', { identifier: r.identifier, agent: r.agent, action: r.action });
      else logImpl('review_verify_ok', { identifier: r.identifier, agent: r.agent, action: r.action, runStatus: run.status });
    } catch (e) {
      // Only the board reads above can throw here; dispatch errors return from commitDispatch.
      logImpl('review_error', { identifier: r.identifier, agent: r.agent, error: e.message });
    }
  }

  // ---- zombie recovery ----
  // Board-wide scan feeds the STATUS passes, but zombie recovery DISPATCHES
  // (rerun/assign), so restrict it to the aligned dispatch set (cfgImpl.PROJECT_IDS) —
  // never fire a build run into an unscanned/unaligned project.
  if (!noZombie) {
    const inProgressDispatch = inProgress.filter((i) => cfgImpl.PROJECT_IDS.includes(i.project_id));
    const zombies = coreImpl.detectZombies(inProgressDispatch, runsByIssue, cfgImpl, now, issues);
    for (const z of zombies) {
      const zIssue = issues.find((i) => i.identifier === z.identifier) || { identifier: z.identifier };
      const pre = dispatchEligible(zIssue, z.action === 'rerun' ? 'zombie-rerun' : 'zombie-assign', guardCtx());
      if (pre.stop) { skipDecision(dc, { identifier: z.identifier, pass: 'zombie', reason: pre.reason }); break; }
      if (!pre.ok) {
        logImpl('zombie_skip', { ...z, reason: pre.reason });
        skipDecision(dc, { identifier: z.identifier, pass: 'zombie', reason: pre.reason });
        continue;
      }
      if (z.action === 'give-up') {
        // GH #75 / t001-zombie-give-up: attempt cap exhausted — stop re-actuating.
        // Never call spawn.assignIssue/rerunIssue on this path. Best-effort leave
        // a human-visible marker on the issue; a comment failure must never crash
        // the cycle (matches zombie_error/unblock_unassign_error convention).
        logImpl('zombie_give_up', { ...z, applied: !dryRun });
        recordDecision(dc, { identifier: z.identifier, pass: 'zombie', action: 'skip', reason: 'give_up_max_attempts', candidates: [] });
        if (!dryRun) {
          parkForHuman(dc, z.identifier, {
            blockedReason: 'zombie-give-up-max-attempts', comment: zombieGiveUpComment(cfgImpl), errorEvent: 'zombie_give_up_error',
          });
          reportOutcome(dc, z.identifier, 'timeout', { source: 'auriga-zombie-give-up', attempts: cfgImpl.CAPS.zombieMaxAttempts }, { pass: 'build' });
        }
        continue;
      }
      if (z.action === 'rerun') {
        if (blockedByDisk(z.identifier, 'zombie')) continue;
        const zombieAgentName = agentNameById(z.assigneeId);
        const zombieRt = zombieAgentName && cfgImpl.AGENTS[zombieAgentName]?.runtime;
        const ok = dispatchEligible(zIssue, 'zombie-rerun', guardCtx({ agent: zombieAgentName, runtime: zombieRt }));
        if (!ok.ok) {
          logImpl('zombie_skip', { ...z, reason: ok.reason, agent: zombieAgentName, runtime: zombieRt });
          skipDecision(dc, { identifier: z.identifier, pass: 'zombie', reason: ok.reason, agent: zombieAgentName, runtime: zombieRt });
          continue;
        }
        logImpl('zombie', { ...z, applied: !dryRun });
        const decision = { reason: 'existing_assignee' };
        if (dryRun) {
          recordDecision(dc, { identifier: z.identifier, pass: 'zombie', action: 'rerun', agent: zombieAgentName, runtime: zombieRt, ...decision });
        } else {
          const res = commitDispatch(dc, { identifier: z.identifier, agent: zombieAgentName, runtime: zombieRt, pass: 'zombie-rerun', action: 'rerun', decision });
          if (!res.ok) logImpl('zombie_error', { identifier: z.identifier, error: res.error.message });
        }
      } else {
        if (blockedByDisk(z.identifier, 'zombie')) continue;
        // needs (re)routing — route via its lane
        const maxPerAgentZombie = cfgImpl.CAPS.perCyclePerAgent ?? Infinity;
        const trace = {};
        const agent = coreImpl.chooseAgentForProject(z.projectId, cfgImpl, inflight, runtimeInflight, { perAgent: {}, perRuntime: loopRtProjected, perAgentCycle: priorAgentCycleAssigns }, z.isHive, blockedRuntimes, maxPerAgentZombie, trace, zIssue);
        if (!agent) {
          const reason = trace.reason === 'no_capable_lane' ? 'no-capable-lane' : 'no-lane-capacity';
          logImpl('zombie_skip', { ...z, reason });
          skipDecision(dc, { identifier: z.identifier, pass: 'zombie', reason, candidates: trace.candidates });
          continue;
        }
        const zAgentRt = cfgImpl.AGENTS[agent]?.runtime;
        const ok = dispatchEligible(zIssue, 'zombie-assign', guardCtx({ agent, runtime: zAgentRt }));
        if (!ok.ok) {
          logImpl('zombie_skip', { ...z, reason: ok.reason, agent, runtime: zAgentRt });
          skipDecision(dc, { identifier: z.identifier, pass: 'zombie', reason: ok.reason, agent, runtime: zAgentRt });
          continue;
        }
        logImpl('zombie', { ...z, agent, applied: !dryRun });
        const decision = { reason: trace.reason, candidates: trace.candidates };
        if (dryRun) {
          recordDecision(dc, { identifier: z.identifier, pass: 'zombie', action: 'assign', agent, runtime: zAgentRt, ...decision });
        } else {
          const res = commitDispatch(dc, { identifier: z.identifier, agent, runtime: zAgentRt, pass: 'zombie-assign', action: 'assign', issue: zIssue, countDispatch: false, decision });
          if (!res.ok) { logImpl('zombie_error', { identifier: z.identifier, error: res.error.message }); continue; }
          await sleepImpl(cfgImpl.CAPS.verifyDelayMs);
          const rerun = commitDispatch(dc, { identifier: z.identifier, agent, runtime: zAgentRt, pass: 'zombie-assign', action: 'rerun', reserve: 'none' });
          if (!rerun.ok) logImpl('zombie_error', { identifier: z.identifier, error: rerun.error.message });
        }
      }
    }
  }

  // ---- assigned-idle recovery (PAN-7492 / PAN-8244) ----
  // Recover assigned `todo` issues that never had a run start (the dead-zone
  // scenario). Like zombie recovery, dispatches are restricted to
  // cfgImpl.PROJECT_IDS — never fire into an unscanned/unaligned project.
  {
    const agentIds = coreImpl.agentIdSet(cfgImpl.AGENTS);

    unassignArchivedAgents(dc, agentIds, dryRun);

    const todoAssigned = issues.filter(
      (i) => (i.status || '').toLowerCase() === ISSUE_STATUS.TODO &&
        i.assignee_id && agentIds.has(i.assignee_id) &&
        !hasUnfinishedNativeBlockers(i) && cfgImpl.PROJECT_IDS.includes(i.project_id)
    );
    // Runs were fetched at scan time (todoRunsByIssue); one whose fetch failed there
    // is retried here so the error still surfaces in this pass.
    for (const i of todoAssigned) {
      if (!todoRunsByIssue[i.identifier]) todoRunsByIssue[i.identifier] = backlog.getIssueRuns(i.identifier);
    }
    const idleActions = coreImpl.detectAssignedIdle(todoAssigned, todoRunsByIssue, cfgImpl, agentIds, now, issues);
    // PANT-736: unassign actions (review-lane agent on todo) bypass the capacity gate —
    // they don't dispatch a run so must not consume a slot or count against inflight.
    const idleUnassigns = idleActions.filter((a) => a.action === 'unassign');
    const idleStartActions = idleActions.filter((a) => a.action !== 'unassign');
    for (const a of idleUnassigns) {
      logImpl('assigned_idle_unassign', { identifier: a.identifier, reason: a.reason, ...(a.availabilityReason ? { availability_reason: a.availabilityReason } : {}), ...(a.park ? { park: true } : {}), applied: !dryRun });
      if (!dryRun) {
        try { spawn.unassignIssue(a.identifier); } catch (e) { logImpl('assigned_idle_error', { identifier: a.identifier, error: e.message }); continue; }
        if (a.park) parkDeclined({ backlog, log: logImpl, now }, a);
      }
    }
    // runtimeInflight is the cycle-start snapshot and does NOT include cascade/zombie
    // additions made this cycle (commitDispatch updates inflight directly). Omitting it here
    // causes limitAssignedIdleRecoveries to recompute from the updated inflight, giving
    // the per-runtime cap the correct view. Same fix as PANT-331 bug 2 for the cascade
    // and zombie passes; see capacity.mjs:computeRuntimeInflight.
    const { selected: idleSelected } = coreImpl.limitAssignedIdleRecoveries(idleStartActions, cfgImpl, {
      inflight,
      blockedRuntimes,
      priorAgentCycleAssigns,
      maxTotal: Math.min(
        cfgImpl.CAPS.assignedIdlePerCycle ?? cfgImpl.CAPS.perCycleTotal,
        Math.max(0, maxAssign - dc.assigned)
      ),
    });
    const todoAssignedById = new Map(todoAssigned.map((i) => [i.id, i]));
    for (const a of idleSelected) {
      if (blockedByDisk(a.identifier, 'assigned-idle')) continue;
      // PANT-814: idleSelected was chosen before this loop ran, so a 429 on an
      // earlier recovery must still stop later ones on the same runtime.
      const aIssue = todoAssignedById.get(a.issueId) || { identifier: a.identifier };
      const ok = dispatchEligible(aIssue, 'assigned-idle', guardCtx({ agent: a.agent, runtime: a.runtime }));
      if (ok.stop) { skipDecision(dc, { identifier: a.identifier, pass: 'assigned-idle', reason: ok.reason, agent: a.agent, runtime: a.runtime }); break; }
      if (!ok.ok) {
        logImpl('assigned_idle_skip', { identifier: a.identifier, agent: a.agent, reason: ok.reason, runtime: a.runtime });
        skipDecision(dc, { identifier: a.identifier, pass: 'assigned-idle', reason: ok.reason, agent: a.agent, runtime: a.runtime });
        continue;
      }
      logImpl('assigned_idle', { identifier: a.identifier, agent: a.agent, idleAgeMs: a.idleAgeMs, reason: a.reason, applied: !dryRun });
      const decision = { reason: 'existing_assignee' };
      if (dryRun) {
        recordDecision(dc, { identifier: a.identifier, pass: 'assigned-idle', action: 'rerun', agent: a.agent, runtime: a.runtime, ...decision });
        cascaded.add(a.identifier);
      } else {
        const res = commitDispatch(dc, { identifier: a.identifier, agent: a.agent, runtime: a.runtime, pass: 'assigned-idle', action: 'rerun', decision });
        if (!res.ok) logImpl('assigned_idle_error', { identifier: a.identifier, error: res.error.message });
        // PANT-445: a router-owned ticket edited since it was assigned is still a
        // selectAssignments candidate (changed fingerprint). Exclude it so the build
        // pass doesn't hand the ticket just re-run here to a second agent.
        if (res.ok) cascaded.add(a.identifier);
      }
    }
  }

  // ---- route new todos ----
  const remaining = Math.max(0, maxAssign - dc.assigned);
  const picks = coreImpl.selectAssignments(issues, cfgImpl, inflight, {
    blockedRuntimes,
    exclude: cascaded,
    maxTotal: Math.min(cfgImpl.CAPS.perCycleTotal, remaining),
    parentBoardConfig,
    childBoards,
    priorAgentCycleAssigns,
    priorityShareCounts: opts.priorityShareCounts,
    projectInflight, countedIssueIds,
    priorProjectCycleAssigns: projectCycleAssigns,
    now,
    // auriga#282: enforced routing asks Heimdall before the pick. Not on a dry
    // run, which never asks Heimdall (it would record decisions nothing runs).
    ...(routeEnforcementMode(cfgImpl) === 'enforced' && !dryRun && typeof spawn.selectRoute === 'function'
      ? { routeGate: makeRouteGate(dc) } : {}),
  });

  // PANT-772: seeds on a tenant with no planning agent. Heuristic-only seeds
  // were already routed to the build lane (they appear in picks); explicitly
  // labeled ones are held. Log both every cycle so neither is ever silent.
  for (const s of picks.seedNoPlanning || []) {
    logImpl('seed_no_planning_agent', { identifier: s.identifier, planningAgent: planningAgentFor(cfgImpl), fallback: s.fallback ? 'build_lane' : 'held' });
  }
  // PANT-1008: todos dropped from the candidate pool as smoke/scratch, with the marker that matched.
  for (const s of picks.candidateSkips || []) {
    logImpl('candidate_skip', { identifier: s.identifier, reason: s.reason });
  }

  for (const held of picks.unavailable || []) {
    skipDecision(dc, { ...held, pass: 'build', reason: 'no-available-lane' });
  }

  // auriga#282: tickets enforced routing turned away. A premium_queued ticket
  // took no slot (the next candidate got it) and records how long it waited.
  for (const r of picks.routeSkips || []) {
    const g = r.route || {};
    logImpl('route_gate_skip', { identifier: r.identifier, reason: r.reason, verdict: g.verdict ?? null, chosen_lane: g.lane ?? null, retry_after: g.route?.retry_after ?? null });
    if (r.reason === 'premium_queued' && typeof dc.backlog.setIssueMetadata === 'function') {
      const qIssue = issues.find((i) => i.identifier === r.identifier) || null;
      try { dc.backlog.setIssueMetadata(r.identifier, routeQueueMetadata(qIssue, now)); }
      catch (e) { logImpl('route_queue_metadata_error', { identifier: r.identifier, error: e.message }); }
    }
    skipDecision(dc, {
      identifier: r.identifier, pass: 'build', reason: r.reason, candidates: r.candidates,
      route: routeFields({ asked: Boolean(g.asked), route: g.route, held: r.reason === 'premium_queued' }),
      classification: g.classification, unboundAgents: g.unbound,
    });
  }

  for (const p of picks) {
    const pickIssueObj = issues.find((i) => i.identifier === p.identifier) || { identifier: p.identifier };
    if (blockedByDisk(p.identifier, 'build')) continue;
    const ok = dispatchEligible(pickIssueObj, 'build', guardCtx({ agent: p.agent, runtime: p.runtime }));
    if (ok.stop) { skipDecision(dc, { identifier: p.identifier, pass: 'build', reason: ok.reason, agent: p.agent, runtime: p.runtime }); break; }
    if (!ok.ok) {
      if (ok.reason === 'runtime-blocked') logImpl('skip_blocked_runtime', { identifier: p.identifier, agent: p.agent, runtime: p.runtime });
      else logImpl('route_skip', { identifier: p.identifier, agent: p.agent, runtime: p.runtime, reason: ok.reason });
      skipDecision(dc, { identifier: p.identifier, pass: 'build', reason: ok.reason, agent: p.agent, runtime: p.runtime });
      continue;
    }
    // `route` stays alongside `decision`: cycle_summary's `routed` count reads it.
    logImpl('route', { identifier: p.identifier, agent: p.agent, lane: p.lane, runtime: p.runtime, applied: !dryRun });
    const decision = {
      reason: p.decisionReason ?? laneReason(p.projectId, cfgImpl, coreImpl.isHiveStory(pickIssueObj)),
      candidates: p.candidates, lane: p.lane ?? null,
      ...(p.route ? { gate: p.route } : {}),
    };
    if (dryRun) {
      recordDecision(dc, { identifier: p.identifier, pass: 'build', action: 'assign', agent: p.agent, runtime: p.runtime, ...decision });
      continue;
    }
    // The assignment fingerprint commitDispatch writes makes
    // isRouterManagedAssignment() true for this issue next cycle, so re-routing
    // is idempotent (PAN-8245).
    const res = commitDispatch(dc, { identifier: p.identifier, agent: p.agent, runtime: p.runtime, pass: 'build', action: 'assign', issue: pickIssueObj, decision });
    if (!res.ok) {
      logImpl('assign_error', { identifier: p.identifier, agent: p.agent, error: res.error.message || '' });
      continue;
    }
    await verifyAssignStarted(dc, {
      identifier: p.identifier, agent: p.agent, runtime: p.runtime ?? cfgImpl.AGENTS[p.agent]?.runtime, pass: 'build',
      noRunEvent: 'verify_no_run', okEvent: 'verify_ok',
    });
  }

  // ---- route hand-ups (t015 — orchestrator hand-up) ----
  // coreImpl.selectAssignments only ever populates picks.handUps when
  // parentBoardConfig was non-null (see that function's own routing branch),
  // so this loop is a no-op whenever no real parent board is configured —
  // exactly the "no knowledge or nowhere to move it -- 100% human job"
  // fallback; those tickets already fell through to the existing
  // isHumanTodo/human-queue-export path untouched.
  for (const h of picks.handUps || []) {
    logImpl('hand_up', {
      identifier: h.identifier, reason: h.reason,
      parent: topology.parent ? topology.parent.id : null,
      targetProjectId: parentBoardConfig.projectId,
      applied: !dryRun,
    });
    const handUpDecision = { identifier: h.identifier, pass: 'hand_up', action: 'create_remote', reason: h.reason, candidates: [] };
    if (dryRun) { recordDecision(dc, handUpDecision); continue; }
    const res = handOffToBoard(h.identifier, {
      board: parentBoardConfig, event: 'hand_up', metadataKey: 'handed_up_from',
      comment: (created) => `Handed up — created ${created && created.identifier} on the parent board.`,
    }, { issues, backlog, spawn, logImpl, createRemoteBacklog });
    recordDecision(dc, { ...handUpDecision, error: res.error });
  }

  // ---- route hand-downs (t016 — orchestrator hand-down) ----
  // Explicit project -> child-board routes (projects.json `route`). Same
  // cross-board createIssue primitive and cancel-first idempotency guard as
  // hand-up. A route naming an unknown/unreachable child is held for a human
  // (never dispatched to an agent) and logged loudly every cycle until fixed.
  for (const r of picks.handDownRejected || []) {
    logImpl('hand_down_rejected', {
      identifier: r.identifier, childId: r.childId, reason: r.reason,
      warning: `project routes to child '${r.childId}' which is ${r.reason === 'unknown-child' ? 'not registered in orchestrator-topology.json' : 'missing baseUrl/projectId reachability config'} — held for a human, not dispatched`,
    });
    skipDecision(dc, { identifier: r.identifier, pass: 'hand_down', reason: r.reason });
  }
  for (const d of picks.handDowns || []) {
    logImpl('hand_down', {
      identifier: d.identifier, childId: d.childId,
      targetProjectId: d.board.projectId,
      applied: !dryRun,
    });
    const handDownDecision = { identifier: d.identifier, pass: 'hand_down', action: 'create_remote', reason: 'project_route_child', candidates: [] };
    if (dryRun) { recordDecision(dc, handDownDecision); continue; }
    const res = handOffToBoard(d.identifier, {
      board: d.board, event: 'hand_down', metadataKey: 'handed_down_from',
      comment: (created) => `Handed down — created ${created && created.identifier} on child board '${d.childId}'.`,
    }, { issues, backlog, spawn, logImpl, createRemoteBacklog });
    recordDecision(dc, { ...handDownDecision, error: res.error });
  }

  return { todo: todo.length, picked: picks.length, assigned: dc.assigned };
}

// Cross-board hand-off shared by hand-up (t015) and hand-down (t016): create
// the issue on another board, then close/comment/unassign it locally.
//
// Cancel locally BEFORE the remote create. Once CANCELLED the issue is out of
// the todo candidate pool, so a later cycle cannot create a second remote
// issue even if the post-create local mutations fail (the original
// duplicate-on-retry bug, PANT-397). If the cancel itself fails we skip the
// remote create entirely and let the next cycle retry.
// Returns { ok, error } so the caller's decision record carries the outcome.
function handOffToBoard(identifier, { board, event, metadataKey, comment }, { issues, backlog, spawn, logImpl, createRemoteBacklog }) {
  const issue = issues.find((i) => i.identifier === identifier);
  try {
    backlog.setIssueStatus(identifier, ISSUE_STATUS.CANCELLED);
  } catch (e) {
    logImpl(`${event}_pre_cancel_error`, { identifier, error: e.message });
    return { ok: false, error: e };
  }

  let createdIssue;
  try {
    const remoteBacklog = createRemoteBacklog({ baseUrl: board.baseUrl, project: board.projectId });
    createdIssue = remoteBacklog.createIssue({
      title: issue ? issue.title : identifier,
      description: issue ? issue.description : undefined,
      metadata: { [metadataKey]: identifier },
    });
  } catch (e) {
    // Remote create failed — undo the pre-cancel so the issue re-enters
    // the candidate pool next cycle rather than being stranded as cancelled.
    // A cancelled issue is out of that pool, so no later cycle retries a
    // failed undo: log it so the stranded ticket is visible.
    logImpl(`${event}_error`, { identifier, error: e.message });
    try { backlog.setIssueStatus(identifier, ISSUE_STATUS.TODO); } catch (undoErr) {
      logImpl(`${event}_undo_error`, { identifier, error: undoErr.message });
    }
    return { ok: false, error: e };
  }

  logImpl(`${event}_ok`, { identifier, newIdentifier: createdIssue && createdIssue.identifier });
  // PANT-1461: unassign BEFORE commenting. Multica treats every comment as a
  // trigger for the assignee; on an unassigned issue the pointer comment wakes
  // nobody. If the unassign fails, skip the comment rather than wake the agent;
  // the hand-off is still in the log and in the new issue's metadata.
  let unassigned = true;
  try {
    spawn.unassignIssue(identifier);
  } catch (e) { unassigned = false; logImpl(`${event}_unassign_error`, { identifier, error: e.message }); }
  if (unassigned) {
    try {
      backlog.commentOnIssue(identifier, comment(createdIssue));
    } catch (e) { logImpl(`${event}_comment_error`, { identifier, error: e.message }); }
  } else {
    logImpl(`${event}_comment_skipped`, { identifier, reason: 'still-assigned' });
  }
  return { ok: true, error: null };
}

// ---- main loop (single-tenant, standalone -- unchanged) --------------------
// PANT-1278: the live daemon adds the shipped agent->lane map
// (src/router/config/agent-lanes.json) under AURIGA_CONFIG's AGENT_LANES, which
// wins. Loaded here, not at config import, so imported tests never read Heimdall.
// PANT-1676: the file is now the FALLBACK map — each cycle prefers Pantheon's
// derived lane map (lib/lane-map.mjs); only operator pins (AURIGA_CONFIG /
// tenant AGENT_LANES entries not in the file) still outrank the derived map.
function withShippedAgentLanes(base) {
  const fallback = loadAgentLanesFile();
  return { cfg: { ...base, AGENT_LANES: { ...fallback, ...base.AGENT_LANES } }, agentLanesFallback: fallback };
}

// PANT-1385: a start-up line that shows the lane gate is actually wired. Live, CD
// reported three router deploys while the container kept running Oct 19 code, and
// nothing in the logs could tell. `agentLanes` is the size of the agent->lane map
// (0 = no gating at all), `build` a hash of the router source that ran.
function startupLaneInfo(liveCfg) {
  return {
    build: BUILD_FINGERPRINT,
    agentLanes: Object.keys(liveCfg.AGENT_LANES || {}).length,
    heimdallUrl: process.env.HEIMDALL_URL || 'http://heimdall:4870',
    laneStateFile: defaultLaneStateFile(),
  };
}

async function main() {
  acquireLock();
  process.on('exit', releaseLock);
  process.on('SIGINT', () => { releaseLock(); process.exit(0); });
  process.on('SIGTERM', () => { releaseLock(); process.exit(0); });

  const { cfg: liveCfg, agentLanesFallback } = withShippedAgentLanes(cfg);
  log('start', { pid: process.pid, once: ONCE, dry: DRY, maxAssign: MAX_ASSIGN === Infinity ? null : MAX_ASSIGN, caps: cfg.CAPS, ...startupLaneInfo(liveCfg) });
  let totalAssigned = 0;
  // PANT-816: skip decisions are rate-limited across cycles, so the limiter outlives each cycle.
  const skipLimiter = createSkipLimiter();
  // PANT-2967: the PRIORITY_SHARE counters outlive each cycle too.
  const priorityShareCounts = {};
  // PANT-1445: provider limits seen on runs outlive each --once process.
  const observedLimitStore = createObservedLimitStore();
  // PANT-1397: runtime failure streaks outlive each --once process too.
  const runtimeHealthStore = createRuntimeHealthStore();
  // PANT-1676: the lane-map fallback is logged once per outage, not every cycle.
  const laneMapLogState = {};
  await runDaemonPasses(async (reason) => {
    try {
      const remaining = MAX_ASSIGN === Infinity ? Infinity : Math.max(0, MAX_ASSIGN - totalAssigned);
      const result = await cycle({ cfg: liveCfg, agentLanesFallback, laneMapLogState, maxAssign: remaining, heartbeatFile: HEARTBEAT_FILE, skipLimiter, priorityShareCounts, observedLimitStore, runtimeHealthStore, trigger: reason });
      totalAssigned += result.assigned;
    } catch (e) {
      log('cycle_error', { error: e.message, stack: (e.stack || '').split('\n').slice(0, 3).join(' | ') });
    }
    if (totalAssigned >= MAX_ASSIGN) { log('max_assign_reached', { assigned: totalAssigned }); return true; }
    return false;
  });

  log('stop', { assigned: totalAssigned });
  releaseLock();
}

// ---- main loop (s14: multi-tenant consolidation) ---------------------------
// One process, every real tenant. Fetches the live tenant list + per-tenant
// config once per FULL loop iteration (not per cycle-internal step -- see
// s14 design doc §4's cycle-timing note), then runs one cycle() per tenant,
// sequentially, rotating iteration order each pass so no single tenant is
// always scanned last. AURIGA_TENANT_ID/AURIGA_CONFIG are not read at all in
// this mode -- every tenant's config comes from the live facade.
async function mainMultiTenant() {
  acquireLock();
  process.on('exit', releaseLock);
  process.on('SIGINT', () => { releaseLock(); process.exit(0); });
  process.on('SIGTERM', () => { releaseLock(); process.exit(0); });

  const { cfg: liveCfg, agentLanesFallback } = withShippedAgentLanes(cfg);
  log('start_multi_tenant', { pid: process.pid, once: ONCE, dry: DRY, pantheonApiUrl: PANTHEON_API_URL, ...startupLaneInfo(liveCfg) });
  let rotation = 0;
  let iterations = 0;
  let totalAssigned = 0;
  // PANT-388: per-tenant adapters live across cycles -- see getTenantAdapters().
  const tenantAdapters = new Map();
  // PANT-816: one skip-decision limiter per tenant, kept across cycles.
  const skipLimiters = new Map();
  // PANT-2967: one PRIORITY_SHARE counter set per tenant (the share applies inside a tenant's pass).
  const priorityShareCounts = new Map();
  // PANT-1445: lanes are provider accounts, so tenants share observed limits.
  const observedLimitStore = createObservedLimitStore();
  // PANT-1397: runtimes are shared by every tenant's agents, so is their health.
  const runtimeHealthStore = createRuntimeHealthStore();
  // PANT-1676: one derived lane map serves every tenant (lanes are provider accounts).
  const laneMapLogState = {};
  await runDaemonPasses(async (reason) => {
    let tenants = [];
    try {
      tenants = await loadTenantConfigs({ pantheonApiBaseUrl: PANTHEON_API_URL, baseCfg: liveCfg, allowlist: MULTI_TENANT_ALLOWLIST });
    } catch (e) {
      log('tenant_configs_error', { error: e.message });
    }
    if (!tenants.length) {
      log('no_tenants_found', {});
      // No cycle() ran, but the loop itself is alive: keep the heartbeat fresh
      // so the healthcheck reports liveness, not tenant availability.
      try { writeHeartbeat(HEARTBEAT_FILE, { ts: new Date().toISOString(), pid: process.pid, tenants: 0 }); }
      catch (e) { log('heartbeat_error', { file: HEARTBEAT_FILE, error: e.message }); }
    } else {
      for (const { tenantId, cfg: tenantCfg } of rotate(tenants, rotation)) {
        if (totalAssigned >= MAX_ASSIGN) break;
        const remaining = MAX_ASSIGN === Infinity ? Infinity : Math.max(0, MAX_ASSIGN - totalAssigned);
        try {
          const { backlog, spawn } = getTenantAdapters(tenantAdapters, tenantId, tenantCfg, buildAdaptersForTenant, { makeDecisions: tenantDecisionStore });
          if (!skipLimiters.has(tenantId)) skipLimiters.set(tenantId, createSkipLimiter());
          if (!priorityShareCounts.has(tenantId)) priorityShareCounts.set(tenantId, {});
          const result = await cycle({
            backlog, spawn, cfg: tenantCfg, agentLanesFallback, laneMapLogState, log: tenantLog(tenantId), tenantId, dryRun: DRY, maxAssign: remaining,
            heartbeatFile: HEARTBEAT_FILE, skipLimiter: skipLimiters.get(tenantId), priorityShareCounts: priorityShareCounts.get(tenantId), observedLimitStore, runtimeHealthStore, trigger: reason,
          });
          totalAssigned += result.assigned;
          log('tenant_cycle_done', { tenant_id: tenantId, todo: result.todo, picked: result.picked, assigned: result.assigned });
        } catch (e) {
          log('tenant_cycle_error', { tenant_id: tenantId, error: e.message, stack: (e.stack || '').split('\n').slice(0, 3).join(' | ') });
        }
      }
      rotation += 1;
    }
    iterations += 1;
    if (totalAssigned >= MAX_ASSIGN) { log('max_assign_reached', { assigned: totalAssigned }); return true; }
    return false;
  });

  log('stop_multi_tenant', { iterations, assigned: totalAssigned });
  releaseLock();
}

// Only run the live daemon loop when this file is executed directly (`node
// auriga-router.mjs ...` / the `auriga-router` bin) — never when imported,
// e.g. by tests that want `cycle()` against a mock Multica layer.
const isMainModule = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isMainModule) {
  if (MULTI_TENANT) { mainMultiTenant(); } else { main(); }
}

export { buildAdaptersForTenant, getTenantAdapters, mainMultiTenant };
