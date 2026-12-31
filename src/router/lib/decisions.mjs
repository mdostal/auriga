// Decision records (PANT-816, VISION.md ② "metrics at every decision"). One
// `decision` JSONL event per routing choice cycle() makes (dispatched, dry-run,
// handed off or skipped by a guard), in one versioned shape, so routing policy
// can be compared across runs. The schema is documented in src/router/README.md
// ("Decision records"). Pure except for the skip limiter's own state.

// Schema 2 (PANT-2965, auriga#284): adds the ticket's classification
// (work_class, priority, classification_source) and Heimdall's route verdict
// (route_decision_id, route_verdict, chosen_lane, tier_served, route_agreement).
export const DECISION_SCHEMA_VERSION = 2;

export const DECISION_PASSES = Object.freeze([
  'build', 'cascade', 'zombie', 'assigned_idle', 'review', 'hand_up', 'hand_down',
]);

export const DECISION_ACTIONS = Object.freeze(['assign', 'rerun', 'create_remote', 'skip']);

export const REVIEW_TIERS = Object.freeze(['full', 'light', 'backend', 'standard']);

// Why the agent (or the skip) was chosen. Dispatch reasons first, then skip
// reasons. dispatchEligible()'s hyphenated reasons map here via reasonCode().
export const DECISION_REASONS = Object.freeze([
  // dispatch
  'hive_story', 'tree_attachment', 'project_lane', 'default_lane', 'methodology_lane', 'seed_planning',
  'registry_runner', 'existing_assignee', ...REVIEW_TIERS.map((t) => `review_tier_${t}`),
  'no_local_route', 'project_route_child',
  // dispatch on a Heimdall downgrade verdict (enforced routing, auriga#282)
  'premium_downgrade',
  // skip: dispatchEligible() guards
  'max_assign', 'pass_cap', 'waiting_on_blockers', 'agent_parked', 'seed', 'runtime_blocked',
  'assignee_runtime_blocked', 'per_cycle_per_agent_cap',
  // skip: pass-local
  'no_capacity', 'no_capable_lane', 'no_available_lane', 'give_up_max_attempts', 'unknown_child', 'child_unreachable',
  'disk_backoff',
  // skip: Heimdall's verdict (enforced routing, auriga#282)
  'premium_queued', 'route_unavailable', 'route_lane_no_agent',
]);

const REASON_SET = new Set(DECISION_REASONS);

// Heimdall's route verdicts (heimdall#136), plus `error` when Auriga asked and
// got no answer (facade down, a throw, or a non-object reply).
export const ROUTE_VERDICTS = Object.freeze(['route', 'queue', 'downgrade', 'no_route', 'error']);

export function isDecisionReason(reason) {
  return REASON_SET.has(reason);
}

// 'per-cycle-per-agent-cap' -> 'per_cycle_per_agent_cap'. Aliases fold the
// pass-local spellings that mean the same thing.
const REASON_ALIASES = { no_lane_capacity: 'no_capacity' };
export function reasonCode(reason) {
  const code = String(reason || '').replace(/-/g, '_');
  return REASON_ALIASES[code] || code;
}

// cycle() pass names (dispatchEligible's, which split rerun vs assign shapes)
// -> the decision record's pass.
const PASS_FOR = {
  build: 'build',
  cascade: 'cascade', 'cascade-rerun': 'cascade',
  review: 'review', 'review-rerun': 'review',
  'zombie-rerun': 'zombie', 'zombie-assign': 'zombie', zombie: 'zombie',
  'assigned-idle': 'assigned_idle',
  hand_up: 'hand_up', hand_down: 'hand_down',
};
export function decisionPass(pass) {
  return PASS_FOR[pass] || pass;
}

// The lane reason chooseAgentForProject() routes by.
export function laneReason(projectId, cfg, isHive = false) {
  if (isHive) return 'hive_story';
  return cfg.PROJECT_LANE && cfg.PROJECT_LANE[projectId] ? 'project_lane' : 'default_lane';
}

// Headroom for `agent` / `runtime` at decision time. Nulls when the pass has no
// agent yet (a pre-selection skip). A null cap means uncapped.
//
// `inflight` is the slots held per agent, the map the capacity checks read:
// running + this cycle's dispatches + `queued` (assigned todos the runtime still
// holds, PANT-1158). The record splits it back out so `agent_inflight +
// agent_queued` is what was compared to `agent_max_inflight`, and `runtime_inflight
// + runtime_queued` to `runtime_cap`.
export function capsSnapshot({ agent, runtime, cfg, inflight = {}, queued = {}, loopRtProjected = {}, priorAgentCycleAssigns = {}, assigned = 0, maxAssign = Infinity }) {
  const a = agent ? cfg.AGENTS?.[agent] : null;
  const rt = runtime ?? a?.runtime ?? null;
  let rtInflight = null;
  let rtQueued = null;
  if (rt) {
    rtInflight = loopRtProjected[rt] || 0;
    rtQueued = 0;
    for (const [name, n] of Object.entries(inflight)) if (cfg.AGENTS?.[name]?.runtime === rt) rtInflight += n;
    for (const [name, n] of Object.entries(queued)) if (cfg.AGENTS?.[name]?.runtime === rt) rtQueued += n;
    rtInflight -= rtQueued;
  }
  const agentQueued = agent ? queued[agent] || 0 : null;
  const finite = (n) => (Number.isFinite(n) ? n : null);
  return {
    agent_inflight: agent ? (inflight[agent] || 0) - agentQueued : null,
    agent_queued: agentQueued,
    agent_max_inflight: finite(a?.maxInflight),
    agent_cycle_assigns: agent ? priorAgentCycleAssigns[agent] || 0 : null,
    per_cycle_per_agent: finite(cfg.CAPS?.perCyclePerAgent),
    runtime_inflight: rtInflight,
    runtime_queued: rtQueued,
    runtime_cap: rt ? finite(cfg.RUNTIME_CAP?.[rt]) : null,
    assigned,
    max_assign: finite(maxAssign),
  };
}

function str(v) {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

// The classification fields. `classification` is classifyWork()'s shape
// ({ work_class, priority, source, tier_pin }, auriga#279) or null when nothing
// classified the ticket.
export function classificationFields(classification) {
  const c = classification && typeof classification === 'object' ? classification : {};
  return {
    work_class: str(c.work_class),
    priority: str(c.priority),
    classification_source: str(c.source ?? c.classification_source),
    tier_pin: str(c.tier_pin),
  };
}

// The routing-mode fields (auriga#281/#282). `routeEnforcement` is the
// ROUTE_ENFORCEMENT mode the decision was made under (null when the caller
// didn't say). `unboundAgents` are the lane candidates with no heimdall_lane,
// left out of the `candidate_lanes` Heimdall was sent.
export function routingFields({ routeEnforcement = null, unboundAgents = null } = {}) {
  return {
    route_enforcement: str(routeEnforcement),
    unbound_agents: Array.isArray(unboundAgents) ? unboundAgents.filter((n) => typeof n === 'string') : [],
  };
}

const NO_ROUTE_FIELDS = Object.freeze({
  route_decision_id: null, route_verdict: null, chosen_lane: null, tier_served: null, route_agreement: null,
});

// The route fields for one decision.
//   asked:        whether Auriga asked Heimdall for this decision at all
//   route:        the selectRoute() answer (null/undefined/non-object = no answer)
//   executedLane: the lane of the agent Auriga picked
//   held:         Auriga held the dispatch on this verdict (a queue with a reset)
// Not asked: all null. Asked with no answer: route_verdict `error`, the rest null.
// A verdict without `verdict` is a `route` (the pre-v2 Heimdall answer).
// tier_served is the tier the work ran on: only set when it ran (route or
// downgrade, not held), from the verdict's `tier_served`/`tier`.
// route_agreement (advisory mode: did Auriga's own pick match Heimdall's?):
//   route/downgrade  chosen_lane === executedLane (null if either is unknown)
//   queue            true when held, false when Auriga dispatched anyway
//   no_route/error   null (nothing to agree with)
export function routeFields({ asked = false, route = null, executedLane = null, held = false } = {}) {
  if (!asked) return { ...NO_ROUTE_FIELDS };
  if (!route || typeof route !== 'object') return { ...NO_ROUTE_FIELDS, route_verdict: 'error' };
  const verdict = str(route.verdict) || 'route';
  const chosenLane = str(route.chosen_lane) || str(route.lane_id);
  const ran = (verdict === 'route' || verdict === 'downgrade') && !held;
  let agreement = null;
  if (verdict === 'route' || verdict === 'downgrade') {
    agreement = chosenLane && executedLane ? chosenLane === executedLane : null;
  } else if (verdict === 'queue') {
    agreement = Boolean(held);
  }
  return {
    route_decision_id: str(route.decision_id),
    route_verdict: verdict,
    chosen_lane: chosenLane,
    tier_served: ran ? str(route.tier_served) || str(route.class_policy?.tier_served) || str(route.tier) : null,
    route_agreement: agreement,
  };
}

// Builds one record. Every schema field is always present (null when unknown)
// so consumers never branch on a missing key.
export function buildDecision({
  now = Date.now(), tenantId = null, instanceId = null,
  identifier, pass, action, agent = null, runtime = null, lane = null,
  reason, candidates = [], caps = null, dryRun = false, error = null,
  classification = null, route = null, routeEnforcement = null, unboundAgents = null,
}) {
  return {
    schema: DECISION_SCHEMA_VERSION,
    ts: new Date(now).toISOString(),
    tenant_id: tenantId,
    instance_id: instanceId,
    identifier,
    pass: decisionPass(pass),
    action,
    agent,
    runtime,
    lane,
    reason: reasonCode(reason),
    candidates,
    caps,
    dry_run: Boolean(dryRun),
    error: error ? String(error.message ?? error) : null,
    ...classificationFields(classification),
    ...routingFields({ routeEnforcement, unboundAgents }),
    ...(route ? { ...NO_ROUTE_FIELDS, ...route } : NO_ROUTE_FIELDS),
  };
}

// Rate-limits `skip` decisions to one per issue per `windowCycles` cycles, so
// an issue a guard rejects every cycle doesn't flood the log. Keep one limiter
// per tenant across cycles and call tick() once at the start of each cycle.
export function createSkipLimiter({ windowCycles = 10 } = {}) {
  let cycleNo = 0;
  const lastEmitted = new Map();
  return {
    tick() { cycleNo += 1; },
    allow(identifier, window = windowCycles) {
      const last = lastEmitted.get(identifier);
      if (last !== undefined && cycleNo - last < window) return false;
      lastEmitted.set(identifier, cycleNo);
      return true;
    },
  };
}
