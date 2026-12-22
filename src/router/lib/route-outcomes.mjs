// Heimdall route outcomes (PANT-2966, auriga#283). Pure helpers shared by the
// spawn adapter (which stores decisions and reports outcomes) and the cycle
// (which decides when a pending decision has an outcome to report).
//
// A decision is kept per identifier AND pass, so a review-pass selectRoute()
// no longer overwrites the build decision it follows.
import { classifyRun, runErrorText, runTsMs } from './run-classification.mjs';

export const ROUTE_PASSES = Object.freeze(['build', 'review']);

export function routePass(pass) {
  return pass === 'review' ? 'review' : 'build';
}

export function decisionKey(identifier, pass) {
  return `${identifier}#${routePass(pass)}`;
}

// The pass a stored key belongs to, or null when the key is not this
// identifier's. A bare identifier key (a store written before PANT-2966) is a
// build decision.
export function keyPass(key, identifier) {
  if (key === identifier) return 'build';
  const prefix = `${identifier}#`;
  if (!key.startsWith(prefix)) return null;
  const pass = key.slice(prefix.length);
  return ROUTE_PASSES.includes(pass) ? pass : null;
}

// A cancelled run is the router's own doing (a rerun replaces it), not the
// lane failing the work.
const NOT_A_LANE_FAILURE = new Set(['cancelled', 'canceled']);

// Pending decisions whose work has since failed. For each decision, the newest
// run by the agent it was dispatched to, started at or after the decision, is
// looked at: a failed one is a `failure` outcome for that decision's pass.
//   pending:  [{ identifier, pass, agent, at }]
//   runLists: [[identifier, runs[]], ...]
// Returns [{ identifier, pass, agent, runId, error }].
export function failedRunOutcomes(pending, runLists, cfg, now = Date.now()) {
  const runsById = new Map();
  for (const [identifier, runs] of runLists || []) {
    if (Array.isArray(runs)) runsById.set(identifier, [...(runsById.get(identifier) || []), ...runs]);
  }
  const out = [];
  for (const d of pending || []) {
    const agentId = d.agent && cfg.AGENTS?.[d.agent]?.id;
    const runs = runsById.get(d.identifier);
    if (!agentId || !runs) continue;
    const since = Number.isFinite(d.at) ? d.at : -Infinity;
    let newest = null;
    let newestMs = -Infinity;
    for (const run of runs) {
      if (!run || run.agent_id !== agentId) continue;
      const ms = runTsMs(run);
      if (ms == null || ms < since || ms <= newestMs) continue;
      newest = run;
      newestMs = ms;
    }
    if (!newest) continue;
    const c = classifyRun(newest, now);
    if (!c.failed || NOT_A_LANE_FAILURE.has(c.status)) continue;
    out.push({
      identifier: d.identifier, pass: d.pass, agent: d.agent, runId: newest.id ?? null,
      error: runErrorText(newest) || String(newest.failure_reason || '') || null,
    });
  }
  return out;
}
