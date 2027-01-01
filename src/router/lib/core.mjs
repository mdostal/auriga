// Auriga auto-router — PURE decision logic (no live calls).
// Everything here is deterministic and unit-tested with mocked inputs.

import { isPrMerged } from './github-pr-state.mjs';
import { ISSUE_STATUS, isTerminalIssueStatus, isPlainTodo, hasUnfinishedNativeBlockers, normStatus, NEEDS_DECISION } from './issue-status.mjs';
import {
  assignmentFingerprint,
  assignmentFingerprintMatches,
  isRouterManagedAssignment,
  recordedAssignmentAgent,
} from './fingerprint.mjs';
import { classifyRun, hasActiveRun, isQueuedNotStarted, latestRun, countedRuns, quotaHoldUntilMs, diagnoseFailedRuns, runTsMs } from './run-classification.mjs';
import { storyKey, slugKey, descStoryDeps, descStoryId, descIdentifierDeps, dependencyParkIds } from './story-identity.mjs';
import {
  hasTargetRepo, prReferencesIssue, prMatchesStory, prIdentityMatchesStory,
  repoFromPrUrl, prIsOpen, hasOpenPrForIssue, normalizeRepoSlug, targetRepoValue,
} from './pr-matching.mjs';
import {
  computeInflight, computeAssignedQueued, computeQueuedHeld, addCounts, computeRuntimeInflight, agentHasCapacity,
  agentCapacityReason, computeReviewInflight, chooseReviewAgent, laneCandidates,
} from './capacity.mjs';
import { DEFAULT_SQUAD_RULES, reviewSquadPlan, squadPlanSummary } from './review-squad.mjs';
import { resolveRigor, rigorMetadata, rigorSummary, requiresIndependentReview, requiresChangedViewEvidence, requiresFullTests, RIGOR_LEVELS, DEFAULT_RIGOR, RIGOR_METADATA_KEY, RIGOR_REASON_METADATA_KEY } from './rigor.mjs';
import {
  isSmokeScratch, smokeScratchReason, HUMAN_TODO_LABEL, isHumanTodo, isAgentParked, isStaleRouterPark, isStaleReviewPark, isStalePark, isSeedByLabel, isReviewDispatchSkipped,
} from './review-eligibility.mjs';
import { getEligibleAgentsByTreePath } from './tree-aware.mjs';
import { computeProjectInflight, projectWipReason } from './project-wip.mjs';
import { parsePriorityConfig, effectivePriority, interleaveByShare, recordShare, shareBand } from './priority-order.mjs';
import { classifyWork, parseWorkClassRules, parseRouteConfig } from './classify-work.mjs';
import { laneForAgent, agentsForLane, candidateLanes } from './route-lanes.mjs';
import { interpretVerdict, routeRequest, advisoryRouteForPlan } from './route-enforcement.mjs';
import { PLANNING_AGENT, NOT_A_SEED_LABEL, labelNames, planningAgentFor, isExplicitSeed, claimingRunner } from './runner-registry.mjs';
import {
  assignedIdleGiveUp, isDeclinedRun, isFounderClaimed, founderClaimMarkers, runOutputText,
  DECLINE_PARKED_AT_KEY, DECLINE_PARK_REASON, NO_PROGRESS_PARK_REASON,
} from './agent-decline.mjs';
import {
  REVIEW_HOLD, REVIEW_HOLD_KEY, REVIEW_PROMOTED_HEAD_KEY, REVIEW_DISPATCHED_HEAD_KEY, REVIEW_HOLD_NOTE_KEY,
  openChildren, isReviewHeld, reviewHeadKey, reviewHoldTag, reviewHoldComment, prUrlsInText, mentionedPrRows,
} from './review-gate.mjs';
import {
  ticketHosts, ticketTeam, ticketProject, ticketOperator,
  agentCapability, agentOperator, capabilityRefusal, teamsRoutingRefusal,
} from './teams-routing.mjs';
export {
  ticketHosts, ticketTeam, ticketProject, ticketOperator,
  agentCapability, agentOperator, capabilityRefusal, teamsRoutingRefusal,
};
export {
  REVIEW_HOLD, REVIEW_HOLD_KEY, REVIEW_PROMOTED_HEAD_KEY, REVIEW_DISPATCHED_HEAD_KEY, REVIEW_HOLD_NOTE_KEY,
  openChildren, isReviewHeld, reviewHeadKey, reviewHoldTag, reviewHoldComment, prUrlsInText, mentionedPrRows,
};
export { isPrMerged };
export { classifyWork, parseWorkClassRules, parseRouteConfig };
export { laneForAgent, agentsForLane, candidateLanes };
export { interpretVerdict, routeRequest, advisoryRouteForPlan };
export { computeProjectInflight, projectWipReason };
export {
  assignedIdleGiveUp, isDeclinedRun, isFounderClaimed, founderClaimMarkers, runOutputText,
  DECLINE_PARKED_AT_KEY, DECLINE_PARK_REASON, NO_PROGRESS_PARK_REASON,
};
export { classifyRun, hasActiveRun, isQueuedNotStarted, latestRun, countedRuns, quotaHoldUntilMs, diagnoseFailedRuns };
export { storyKey, slugKey, descStoryDeps, descStoryId, descIdentifierDeps, dependencyParkIds };
export {
  hasTargetRepo, prReferencesIssue, prMatchesStory, prIdentityMatchesStory,
  repoFromPrUrl, prIsOpen, hasOpenPrForIssue, normalizeRepoSlug, targetRepoValue,
};
export {
  computeInflight, computeAssignedQueued, computeQueuedHeld, addCounts, computeRuntimeInflight, agentHasCapacity,
  computeReviewInflight, chooseReviewAgent,
};
export { DEFAULT_SQUAD_RULES, reviewSquadPlan, squadPlanSummary };
export { resolveRigor, rigorMetadata, rigorSummary, requiresIndependentReview, requiresChangedViewEvidence, requiresFullTests, RIGOR_LEVELS, DEFAULT_RIGOR, RIGOR_METADATA_KEY, RIGOR_REASON_METADATA_KEY };
export { isSmokeScratch, smokeScratchReason, isHumanTodo, isAgentParked, isSeedByLabel, isStaleRouterPark, isStaleReviewPark, isStalePark, isReviewDispatchSkipped };

// isSmokeScratch/isHumanTodo/isAgentParked/isSeedByLabel live in
// ./review-eligibility.mjs (shared with capacity.mjs) — imported + re-exported above.

// Why an issue was routed to the human queue — 'label' or 'waiting_on'.
// Callers should only call this once isHumanTodo(issue, cfg) is true.

// PANT-1278/PANT-1445: is this agent out because its lane is? `heimdall:` reasons
// come from GET /lanes (lane-state.mjs withLaneState), `auriga:` from a provider
// limit the router saw on the lane's own runs (withObservedLaneLimits). PANT-1603:
// `multica:` is an agent archived in Multica (withAgentRoster); its work moves
// to the next agent in the lane list the same way.
export function laneUnavailable(agent) {
  return agent?.available === false && /^(heimdall|auriga|multica):/.test(agent.availabilityReason || '');
}

// PANT-4768: quotaHoldUntilMs, except that a run whose lane was picked for that
// run (agent.perRunLane) holds its ticket for the cooldown at most: the stated
// reset is one credential's, and the next run may be charged to another lane.
// When no lane is left, laneUnavailable(agent) says so.
function runQuotaHold(runs, now, cfg, cooldownMs) {
  const until = quotaHoldUntilMs(runs, now, cooldownMs);
  if (!until) return 0;
  const last = latestRun(runs);
  const agent = Object.values(cfg.AGENTS || {}).find((a) => a?.id && a.id === last.agent_id);
  if (!agent?.perRunLane) return until;
  const capped = Math.min(until, runTsMs(last) + cooldownMs);
  return capped > now ? capped : 0;
}

export function humanTodoReason(issue) {
  const labels = (issue.labels || []).map((l) => (typeof l === 'string' ? l : l?.name || '').toLowerCase());
  return labels.includes(HUMAN_TODO_LABEL) ? 'label' : 'waiting_on';
}

// Detect a "hive story" — a Minerva/plugin-hive-planned story that must route to
// HIVE_LANE (claude+plugin-hive agents), never DEFAULT_LANE/codex. Two signals:
// (1) explicit labels (forward-compat for when labels start being set), or
// (2) the description shape Minerva actually emits today: a `methodology:` key plus
// a `steps:` block with hive-role `agent:` entries (researcher/developer/tester/reviewer).
const HIVE_LABELS = new Set(['build', 'implementation', 'classic-methodology']);
const HIVE_METHODOLOGY_RE = /\bmethodology:\s*(classic|tdd|bdd)\b/i;
const HIVE_STEPS_RE = /\bsteps:\s*\r?\n/i;
const HIVE_STEP_AGENT_RE = /\bagent:\s*(researcher|developer|tester|reviewer)\b/i;

export function isHiveStory(issue = {}) {
  const labels = Array.isArray(issue.labels) ? issue.labels : [];
  if (labels.some((l) => HIVE_LABELS.has((typeof l === 'string' ? l : (l && l.name) || '').toLowerCase()))) return true;
  const desc = issue.description || '';
  return HIVE_METHODOLOGY_RE.test(desc) && HIVE_STEPS_RE.test(desc) && HIVE_STEP_AGENT_RE.test(desc);
}

// What a story declares it needs to run: its methodology and any named skills.
// isHiveStory only catches the full Minerva shape (methodology + hive steps);
// this catches a bare declaration too, so a `methodology: tdd` story without a
// steps block doesn't fall to a lane that can't run it. Sources:
//   - description `methodology: <name>` line
//   - description `skills: a, b` / `skills: [a, b]` / `skills:` + `- a` list,
//     or a single `skill: <name>` line
//   - labels `methodology:<name>` / `skill:<name>`
// Returns a sorted, lowercased, de-duplicated array.
const METHODOLOGY_LINE_RE = /^\s*methodology:\s*([\w-]+)/im;
const SKILL_LINE_RE = /^\s*skill:\s*([\w:-]+)/im;
const SKILLS_LINE_RE = /^(\s*)skills:[ \t]*([^\r\n]*)/im;
const REQUIREMENT_LABEL_RE = /^(?:methodology|skill):\s*([\w:-]+)$/i;

export function declaredRequirements(issue = {}) {
  const out = new Set();
  const desc = issue.description || '';
  const m = METHODOLOGY_LINE_RE.exec(desc);
  if (m) out.add(m[1]);
  const s = SKILL_LINE_RE.exec(desc);
  if (s) out.add(s[1]);
  const list = SKILLS_LINE_RE.exec(desc);
  if (list) {
    const inline = list[2].replace(/[[\]]/g, '').trim();
    if (inline) {
      for (const name of inline.split(',')) if (name.trim()) out.add(name.trim());
    } else {
      // YAML block list: the `- name` lines directly under `skills:`.
      const rest = desc.slice(list.index + list[0].length).split(/\r?\n/).slice(1);
      for (const line of rest) {
        const item = /^\s*-\s*([\w:-]+)\s*$/.exec(line);
        if (!item) break;
        out.add(item[1]);
      }
    }
  }
  for (const l of Array.isArray(issue.labels) ? issue.labels : []) {
    const name = typeof l === 'string' ? l : (l && l.name) || '';
    const lm = REQUIREMENT_LABEL_RE.exec(name.trim());
    if (lm) out.add(lm[1]);
  }
  return [...out].map((r) => r.toLowerCase()).sort();
}

// An agent's capabilities: its own `capabilities` list if AGENTS declares one,
// else its runtime's entry in RUNTIME_CAPABILITIES.
export function agentCapabilities(name, cfg) {
  const agent = cfg.AGENTS && cfg.AGENTS[name];
  if (!agent) return [];
  const caps = Array.isArray(agent.capabilities)
    ? agent.capabilities
    : (cfg.RUNTIME_CAPABILITIES && cfg.RUNTIME_CAPABILITIES[agent.runtime]) || [];
  return caps.map((c) => String(c).toLowerCase());
}

// Methodology-aware DEFAULT_LANE (VISION.md ②). Pure. The fallback lane for a
// story with no PROJECT_LANE entry, narrowed to agents that can run what the
// story declares (declaredRequirements). Returns { lane, reason, required }:
//   - nothing declared, or every DEFAULT_LANE agent can run it
//       -> DEFAULT_LANE unchanged, reason 'default_lane'
//   - otherwise -> the capable agents from DEFAULT_LANE then HIVE_LANE, in that
//       order, reason 'methodology_lane'
//   - none of them can -> [] with reason 'no_capable_lane'; the story is held
//       (or handed up) rather than sent to a lane that would self-block
// A requirement no agent in AGENTS declares at all is ignored: the router has
// no way to tell which lane can run it, so it routes as before instead of
// stranding the story on a typo.
export function methodologyFallbackLane(issue, cfg) {
  const defaultLane = cfg.DEFAULT_LANE || [];
  const known = new Set(Object.keys(cfg.AGENTS || {}).flatMap((n) => agentCapabilities(n, cfg)));
  const required = declaredRequirements(issue || {}).filter((r) => known.has(r));
  const canRun = (name) => {
    const caps = new Set(agentCapabilities(name, cfg));
    return required.every((r) => caps.has(r));
  };
  if (!required.length || defaultLane.every(canRun)) {
    return { lane: defaultLane, reason: 'default_lane', required };
  }
  const lane = [...new Set([...defaultLane, ...(cfg.HIVE_LANE || [])])].filter(canRun);
  return { lane, reason: lane.length ? 'methodology_lane' : 'no_capable_lane', required };
}

// storyKey/slugKey/descStoryDeps/descStoryId now live in
// ./story-identity.mjs — imported + re-exported above (t011 decomposition).

// classifyRun/hasActiveRun/latestRun now live in ./run-classification.mjs —
// imported + re-exported above (t011 decomposition).

// computeInflight/computeAssignedQueued/computeQueuedHeld/computeRuntimeInflight/
// agentHasCapacity now live in ./capacity.mjs — imported + re-exported
// above (t011 decomposition).

// Is this issue an un-planned "seed" that must route to the Minerva planning
// lane instead of a build lane (PAN-6646: build agents can't plan and just
// self-block on unplanned work)? True when either:
//   - it is explicitly marked ('idea' or 'needs-plan' label), OR
//   - it is unmarked, top-level (no parent_issue_id), AND childless (no issue
//     in allIssues has parent_issue_id === issue.id).
// allIssues should be the same in-memory candidate/scan array the caller
// already has (e.g. the `issues` passed into selectAssignments) — "childless"
// is only checked within that scanned set, which is expected.
//
// Scope note: the story's design doc frames the heuristic as three AND'd legs
// (no epic.yaml + no children + top-level). The "no epic.yaml" leg is
// deliberately dropped here — this router only has the Multica issue API, no
// filesystem access to any repo's .pHive/epics/, so it cannot check for an
// epic.yaml at all. This is a scope reduction, not an oversight: the
// remaining two legs (childless + top-level) match this story's verbatim
// acceptance criteria, which only asks for "unmarked AND childless AND
// top-level" and never mentions epic.yaml.
//
// LOOP FIX (found live 2026-09-01, PANT-79): the childless+top-level fallback
// misclassifies any standalone, already-scoped bug/fix ticket as a seed --
// there is no such thing in this heuristic as "top-level but not actually an
// idea." Minerva correctly declines these (see its own instructions' non-seed
// check) and unassigns, but isSeed() re-evaluates true on the very next
// cycle since the issue is still top-level and still childless, producing an
// infinite minerva-dev<->unassign dispatch loop (confirmed live: PANT-79
// cycled 4 times before Minerva self-mitigated by setting status to
// `blocked`, which only sidesteps the candidate-pool filter rather than
// fixing the misclassification). The `not-a-seed` label is the durable
// escape hatch: Minerva applies it when declining an issue for this reason
// (see minerva-dev's own live agent instructions), and it's checked FIRST,
// before the explicit-mark and heuristic legs, so it always wins even if a
// human later adds 'idea'/'needs-plan' back by mistake.
//
// PANT-2963: with the runner registry attached (cfg.RUNNERS, see
// lib/runner-registry.mjs) the explicit-label leg is the registry's: a ticket
// whose labels select a seed runner is a seed, and a ticket a non-seed runner
// claims by label (e.g. `change` -> change-applier) is NOT, heuristic or not:
// an explicit label beats the childless guess. The top-level+childless leg is
// structural, which the registry's label-only match can't express, so it stays
// here and applies only to tickets no runner claims. Without a registry (or
// with no seed runner in it) the hard-coded seed labels apply, as before.
export function isSeed(issue, allIssues = [], cfg = null) {
  if (labelNames(issue).includes(NOT_A_SEED_LABEL)) return false;
  if (isExplicitSeed(issue, cfg)) return true;
  if (claimingRunner(issue, cfg)) return false;
  const isTopLevel = !issue.parent_issue_id;
  const isChildless = !allIssues.some((i) => i.parent_issue_id === issue.id);
  return isTopLevel && isChildless;
}

// The planning lane every seed routes to (PAN-6646). PLANNING_AGENT is the
// fallback; planningAgentFor(cfg, issue) reads it from the runner registry's
// seed runner when the cycle has one (PANT-2963).
export { PLANNING_AGENT, planningAgentFor, claimingRunner };

// Does this tenant's config include the planning lane? A cfg with no AGENTS map
// at all (bare {} in pure-function tests/callers) is "unknown" and keeps the
// historical behaviour, so only a real agent roster lacking minerva-dev counts.
export function hasPlanningAgent(cfg, issue = null) {
  return !cfg || !cfg.AGENTS || !!cfg.AGENTS[planningAgentFor(cfg, issue)];
}

// isSeed, scoped to what this tenant can actually do with a seed (PANT-772).
// The top-level+childless heuristic exists to steer un-planned work to Minerva;
// on a tenant with no planning agent (e.g. firefly-events/Flayr) that steer
// has nowhere to go and silently disabled every top-level ticket. There, a
// heuristic-only seed is just a build ticket. Explicitly-labeled seeds
// ('idea'/'needs-plan'/'consus-idea') stay seeds — a human asked for planning.
export function isSeedForTenant(issue, allIssues = [], cfg) {
  if (!isSeed(issue, allIssues, cfg)) return false;
  if (hasPlanningAgent(cfg, issue)) return true;
  return isSeedByLabel(issue, cfg);
}

// Is this issue explicitly marked for hand-up to this instance's registered
// parent (t015 — orchestrator hand-up)? Mirrors isSeed()'s label-detection
// shape exactly: a `hand-up` label is the durable, human/Minerva-applied
// signal that "this doesn't fit anything I have access to" — a judgment
// call the router never makes on its own (see this epic's design-discussion.md,
// Open Question 1). Same label-object-vs-string normalization isSeed() needs
// (`multica issue list`/`get` return labels as [{id, name, ...}], not plain
// strings).
//
// This predicate alone does NOT decide whether a hand-up actually happens —
// selectAssignments only acts on it when NO normal local route exists (the
// label means "if nothing else fits", never an unconditional override of a
// working local dispatch) AND a real parent board is configured
// (opts.parentBoardConfig, from orchestrator-topology.mjs's
// resolveParentBoardConfig()) — see selectAssignments below.
export function isHandUp(issue) {
  const labelNames = (issue.labels || []).map((l) => (typeof l === 'string' ? l : l && l.name));
  return labelNames.includes('hand-up');
}

// Where does this todo go (t016 — orchestrator hand-down)? Pure: a project's
// route is either an agent lane (today's behaviour, and the implicit default
// for every registry entry without a `route`) or a registered child board
// (cfg.PROJECT_ROUTE, from projects.json). `childBoards` is
// orchestrator-topology.mjs's resolveChildBoardConfigs() output: every
// registered child id -> its reachability config, or null when it has none.
//
// Returns one of:
//   { kind: 'agent', lane }               — dispatch to a local agent lane
//   { kind: 'child', childId, board }     — create it on that child's board
//   { kind: 'human', reason, childId }    — the project names a child that is
//     not registered in the topology ('unknown-child') or has no reachability
//     config ('child-unreachable'). The config is rejected: the issue is held
//     for a human (the same human-todo path an unroutable ticket takes) and is
//     NEVER dispatched to an agent — falling back to the agent lane would
//     silently build work the operator explicitly routed elsewhere.
export function resolveRouteTarget(issue, cfg, childBoards = {}) {
  const route = cfg.PROJECT_ROUTE && cfg.PROJECT_ROUTE[issue.project_id];
  if (!route || route.kind !== 'child') {
    return { kind: 'agent', lane: (cfg.PROJECT_LANE && cfg.PROJECT_LANE[issue.project_id]) || cfg.DEFAULT_LANE };
  }
  const { childId } = route;
  if (!childId || !childBoards || !Object.hasOwn(childBoards, childId)) {
    return { kind: 'human', reason: 'unknown-child', childId: childId || null };
  }
  const board = childBoards[childId];
  if (!board) return { kind: 'human', reason: 'child-unreachable', childId };
  return { kind: 'child', childId, board };
}

// Does this issue's project route to a child board at all (valid or not)?
// Used by passes other than selectAssignments that would otherwise assign an
// agent directly (cascade dispatch) — a child-routed project's todos are
// never built locally.
export function isChildRouted(issue, cfg) {
  const route = cfg && cfg.PROJECT_ROUTE && cfg.PROJECT_ROUTE[issue.project_id];
  return !!(route && route.kind === 'child');
}

// Dependency gate: is this issue's declared depends_on satisfied enough to dispatch?
// Minerva carries a decomposed story's story->story DAG into Multica as a `depends_on`
// metadata value (comma-separated dependency ISSUE ids — see fileStoriesToMultica). The router
// must NOT dispatch a story whose dependency stories aren't done yet. `statusById` is a Map of
// issueId -> lowercased status built from the same scanned board the caller already has.
//
// Rule: a dependency BLOCKS iff we can SEE it (it's in the scanned set) AND it isn't a terminal
// success/dead state (done/cancelled). A dependency we can't see (different/unscanned project)
// is NOT treated as blocking — that would deadlock forever on something the router can't observe;
// in practice an epic's stories all land in the same project so every dep is visible.
export function depsSatisfied(issue, statusById) {
  if (hasUnfinishedNativeBlockers(issue)) return false;
  const raw = issue && issue.metadata && issue.metadata.depends_on;
  if (raw == null || raw === '') return true;
  const ids = String(raw).split(',').map((s) => s.trim()).filter(Boolean);
  for (const id of ids) {
    const st = statusById.get(id);
    if (st === undefined) continue; // unseen dep -> don't block (avoid deadlock)
    if (!isTerminalIssueStatus(st)) return false;
  }
  return true;
}

// Rank a lane: drop agents without capacity, on a blocked runtime, over the
// per-cycle cap, or disallowed by operator/team/machine/lane rules (PANT-2422),
// then prefer lowest current+projected load, lane order breaking ties.
// Returns { chosen, candidates } (candidates: see laneCandidates).
function rankLane(lane, cfg, inflight, runtimeInflight, projected, blockedRuntimes, maxPerAgent, issue = null, prevAgent = null) {
  const skips = new Map(lane.map((name) => [name,
    agentCapacityReason(name, cfg.AGENTS, cfg.RUNTIME_CAP, inflight, runtimeInflight, projected) ||
    (blockedRuntimes.has(cfg.AGENTS[name]?.runtime) ? 'runtime_blocked' : null) ||
    ((projected.perAgentCycle?.[name] || 0) >= maxPerAgent ? 'per_cycle_per_agent_cap' : null) ||
    (issue ? teamsRoutingRefusal(name, issue, cfg, { prevAgent }) : null),
  ]));
  const eligible = lane.filter((name) => skips.get(name) === null);
  eligible.sort((x, y) => {
    const lx = (inflight[x] || 0) + (projected.perAgent[x] || 0);
    const ly = (inflight[y] || 0) + (projected.perAgent[y] || 0);
    if (lx !== ly) return lx - ly;
    return lane.indexOf(x) - lane.indexOf(y);
  });
  const chosen = eligible[0] ?? null;
  return { chosen, candidates: laneCandidates(lane, chosen, skips, cfg.AGENTS) };
}

// PANT-2963: the registry runner that claims this issue by label (e.g. `change`
// -> change-applier), when this tenant has its agent. Its agent is the issue's
// whole lane, ahead of hive/tree/project lanes: it is the only agent that knows
// the job, so with no room this cycle the issue waits rather than going
// elsewhere. A runner whose agent the tenant lacks is ignored.
function runnerLaneFor(issue, cfg) {
  if (!issue) return null;
  const runner = claimingRunner(issue, cfg);
  return runner && cfg.AGENTS && cfg.AGENTS[runner.agent] ? runner : null;
}

// Choose the best lane agent for a project: a registry runner's agent when one
// claims the issue (runnerLaneFor); hive-tagged stories go to HIVE_LANE
// (never codex/opencode) regardless of project; everything else honors PROJECT_LANE
// order, else the methodology-aware DEFAULT_LANE (methodologyFallbackLane —
// needs `issue`; without it the plain DEFAULT_LANE). Picks the candidate with
// the lowest current+projected load that still has capacity.
// trace (optional object): filled with { reason, candidates } for the decision
// record (PANT-816) — the lane it routed by and every agent it considered.
export function chooseAgentForProject(projectId, cfg, inflight, runtimeInflight, projected, isHive = false, blockedRuntimes = new Set(), maxPerAgent = Infinity, trace = null, issue = null) {
  let lane;
  let reason;
  const runner = runnerLaneFor(issue, cfg);
  if (runner) {
    lane = [runner.agent];
    reason = 'registry_runner';
  } else if (isHive) {
    lane = cfg.HIVE_LANE;
    reason = 'hive_story';
  } else if (cfg.PROJECT_LANE[projectId]) {
    lane = cfg.PROJECT_LANE[projectId];
    reason = 'project_lane';
  } else if (issue) {
    ({ lane, reason } = methodologyFallbackLane(issue, cfg));
  } else {
    lane = cfg.DEFAULT_LANE;
    reason = 'default_lane';
  }
  const { chosen, candidates } = rankLane(lane, cfg, inflight, runtimeInflight, projected, blockedRuntimes, maxPerAgent, issue);
  if (trace) {
    trace.reason = reason;
    trace.candidates = candidates;
  }
  return chosen;
}

// Choose the best agent for an issue, consulting TREE_AGENT_ATTACHMENTS first.
// Hive stories always bypass tree-path routing (HIVE_LANE is unconditional).
// Falls back to chooseAgentForProject when no tree-path attachment matches or
// all matched agents are at capacity or on blocked runtimes. `trace` as for
// chooseAgentForProject; a fallback keeps the rejected tree-path candidates.
export function chooseAgentForIssue(issue, cfg, inflight, runtimeInflight, projected, blockedRuntimes = new Set(), maxPerAgent = Infinity, trace = null) {
  if (runnerLaneFor(issue, cfg) || isHiveStory(issue)) {
    return chooseAgentForProject(issue.project_id, cfg, inflight, runtimeInflight, projected, true, blockedRuntimes, maxPerAgent, trace, issue);
  }
  const treeLane = getEligibleAgentsByTreePath(issue, cfg);
  let treeCandidates = [];
  if (treeLane.length) {
    const tree = rankLane(treeLane, cfg, inflight, runtimeInflight, projected, blockedRuntimes, maxPerAgent, issue);
    if (tree.chosen) {
      if (trace) { trace.reason = 'tree_attachment'; trace.candidates = tree.candidates; }
      return tree.chosen;
    }
    treeCandidates = tree.candidates;
  }
  const agent = chooseAgentForProject(issue.project_id, cfg, inflight, runtimeInflight, projected, false, blockedRuntimes, maxPerAgent, trace, issue);
  if (trace && treeCandidates.length) trace.candidates = [...treeCandidates, ...trace.candidates];
  return agent;
}

// Select this cycle's assignments from the board.
// Returns [{ identifier, issueId, projectId, agent, lane, runtime, decisionReason, candidates, ... }]
// (decisionReason + candidates feed the router's decision record, PANT-816).
// Respects per-agent inflight caps, per-runtime caps, and small per-cycle batch caps.
// blockedRuntimes: Set of runtime names to skip this cycle (rate-limited lanes).
function agentNameForAssignee(assigneeId, agents) {
  if (!assigneeId) return null;
  const found = Object.entries(agents).find(([, agent]) => agent.id === assigneeId);
  return found ? found[0] : null;
}

// PANT-1456: router_assignment_* metadata only proves Auriga owns the CURRENT
// assignment while router_assignment_agent still names the current assignee.
// Once anyone else reassigns the issue (a human, a squad, another agent), the
// metadata is stale: treating it as Auriga-owned overwrote the reassignment and
// started a second builder (FFE-691). Legacy metadata with only a fingerprint
// (no recorded agent) stays router-managed.
export function isRouterOwnedAssignment(issue, cfg) {
  if (!isRouterManagedAssignment(issue)) return false;
  if (!issue.assignee_id) return true;
  const recordedAgent = recordedAssignmentAgent(issue);
  if (!recordedAgent) return true;
  return agentNameForAssignee(issue.assignee_id, cfg.AGENTS || {}) === recordedAgent;
}

// Idempotent dispatch decision for a single issue + target agent (PAN-8245).
// Returns { action: 'assign'|'noop', reason, currentAgent }.
export function assignmentDecision(issue, targetAgent, cfg, opts = {}) {
  if (!issue.assignee_id) return { action: 'assign', reason: 'unassigned' };
  const currentAgent = agentNameForAssignee(issue.assignee_id, cfg.AGENTS);
  if (currentAgent === targetAgent) return { action: 'noop', reason: 'already-assigned-target', currentAgent };
  if (!isRouterOwnedAssignment(issue, cfg)) return { action: 'noop', reason: 'manual-assignment', currentAgent };
  if (currentAgent && assignmentFingerprintMatches(issue, currentAgent, cfg, opts)) {
    return { action: 'noop', reason: 'unchanged-router-assignment', currentAgent };
  }
  return { action: 'assign', reason: 'changed-router-assignment', currentAgent };
}

// PANT-3357: the metadata key the autopilot sweep writes on every ticket it
// sends to review or hands back (value: the board prefix). Only read when
// cfg.REVIEW_ROUTING_OWNER is 'autopilot'.
export const AUTOPILOT_ROUTED_KEY = 'autopilot_routed';

export function reviewRoutedByAutopilot(cfg) {
  return (cfg && cfg.REVIEW_ROUTING_OWNER) === 'autopilot';
}

// The sweep owns this ticket's review and hand-back routing.
export function isAutopilotRouted(issue, cfg) {
  if (!reviewRoutedByAutopilot(cfg)) return false;
  const v = issue && issue.metadata && issue.metadata[AUTOPILOT_ROUTED_KEY];
  return v !== undefined && v !== null && String(v).trim() !== '';
}

export function selectAssignments(issues, cfg, inflight, opts = {}) {
  const blockedRuntimes = opts.blockedRuntimes || new Set();
  const maxTotal = opts.maxTotal ?? cfg.CAPS.perCycleTotal;
  const maxPerAgent = opts.maxPerAgent ?? cfg.CAPS.perCyclePerAgent;
  // Identifiers already handled by the cascade pass this cycle — exclude them so a
  // just-cascaded (assigned+rerun) dependent is not double-dispatched here.
  const exclude = opts.exclude || new Set();

  const runtimeInflight = computeRuntimeInflight(inflight, cfg.AGENTS);
  const projected = { perAgent: {}, perRuntime: {}, perAgentCycle: { ...opts.priorAgentCycleAssigns } };
  // PANT-3987: per-project in-flight cap (lib/project-wip.mjs). perProject starts
  // from this cycle's earlier dispatches (cascade) so the cap sees them too.
  const countedIssueIds = opts.countedIssueIds ?? new Set();
  const projectInflight = opts.projectInflight ?? computeProjectInflight(issues, countedIssueIds);
  function countProjectDispatch(issue) {
    if (countedIssueIds.has(issue.id)) return;
    projected.perProject[issue.project_id] = (projected.perProject[issue.project_id] || 0) + 1;
  }
  projected.perProject = { ...opts.priorProjectCycleAssigns };

  // issueId -> lowercased status, over the WHOLE scanned board (not just candidates) so the
  // dependency gate can resolve a dep in any state (done/in_progress/todo/...).
  const statusById = new Map(issues.map((i) => [i.id, (i.status || '').toLowerCase()]));

  // Candidate pool: unassigned or router-managed assigned, status todo, project in scan
  // set, not smoke/scratch (explicit marker only — see smokeScratchReason), NOT a
  // human-todo (priority-1 rule — see isHumanTodo; routed to the human queue instead
  // via scripts/export-human-queue.mjs), and with its depends_on graph
  // satisfied (never dispatch a decomposed story whose dependency stories aren't done yet).
  // Router-managed assigned todos are included so idempotent dispatch can re-evaluate them
  // (PAN-8245: content changes trigger reassignment; unchanged router assignments noop).
  // PANT-1008: smoke/scratch drops are returned as data (candidateSkips) so the
  // router logs a candidate_skip with the reason instead of dropping silently.
  const candidateSkips = [];
  const unavailable = [];
  // auriga#282: tickets enforced routing turned away (premium_queued,
  // route_unavailable, route_lane_no_agent), each with the gate's answer.
  const routeSkips = [];
  const candidates = issues
    .filter((i) => (i.status || '').toLowerCase() === ISSUE_STATUS.TODO)
    .filter(isPlainTodo) // PANT-931: a backlog/blocked column mapped onto todo is parked, not work
    .filter((i) => !exclude.has(i.identifier))
    .filter((i) => !i.assignee_id || isRouterOwnedAssignment(i, cfg))
    .filter((i) => cfg.PROJECT_IDS.includes(i.project_id))
    .filter((i) => {
      const reason = smokeScratchReason(i);
      if (reason) candidateSkips.push({ identifier: i.identifier, issueId: i.id, reason });
      return !reason;
    })
    .filter((i) => {
      // PANT-3357: a hand-back the sweep holds for its sticky builder stays unassigned
      // while it waits; routing it here bypassed that wait (PANT-2847 -> auriga-build-codex).
      if (!isAutopilotRouted(i, cfg)) return true;
      candidateSkips.push({ identifier: i.identifier, issueId: i.id, reason: 'autopilot-routed' });
      return false;
    })
    .filter((i) => !isHumanTodo(i, cfg))
    .filter((i) => !isAgentParked(i))
    .filter((i) => allDepsSatisfied(i, statusById, issues));

  // Stable ordering. PANT-1117: foundations first: a candidate some other open
  // ticket depends on goes ahead of one nothing depends on, whatever its project
  // or number (FFE-90/91/94 were picked before their foundation FFE-86). Then by
  // project scan order, then by issue number ascending.
  // PANT-2967: priority first (effective, i.e. after aging), when
  // PRIORITY_ORDER is enabled; the keys below then break ties inside a band.
  // A cfg without PRIORITY_ORDER gets the defaults (on, 24h aging, no share).
  const foundations = dependedOnIds(issues);
  const prioCfg = cfg.PRIORITY_ORDER ?? parsePriorityConfig();
  const now = opts.now ?? Date.now();
  const prio = new Map(prioCfg.enabled
    ? candidates.map((i) => [i, effectivePriority(i, now, prioCfg.agingIntervalMs)])
    : []);
  candidates.sort((a, b) => {
    if (prioCfg.enabled) {
      const d = prio.get(a) - prio.get(b);
      if (d !== 0) return d;
    }
    const fa = foundations.has(a.id) ? 0 : 1;
    const fb = foundations.has(b.id) ? 0 : 1;
    if (fa !== fb) return fa - fb;
    const pa = cfg.PROJECT_IDS.indexOf(a.project_id);
    const pb = cfg.PROJECT_IDS.indexOf(b.project_id);
    if (pa !== pb) return pa - pb;
    return (a.number || 0) - (b.number || 0);
  });
  // PRIORITY_SHARE: weighted round-robin across bands so a p2 still gets a slot
  // when the caps are tiny. opts.priorityShareCounts persists across cycles
  // (the router keeps one per tenant); without it the share starts fresh.
  const share = prioCfg.enabled ? prioCfg.share : null;
  const shareCounts = opts.priorityShareCounts || {};
  const ordered = share
    ? interleaveByShare(candidates, share, shareCounts, (i) => prio.get(i))
    : candidates;

  // t015 — orchestrator hand-up: decisions are returned as DATA (never
  // acted on here — core.mjs stays pure/no-I/O, same invariant t011's
  // decomposition preserved everywhere else). auriga-router.mjs's cycle()
  // performs the actual cross-board createIssue + local comment/unassign/
  // status-change for each entry. Attached to the returned `chosen` array
  // as a non-array-breaking extra property (see the `return` below) so
  // every existing caller that treats this return value as a plain array
  // (`.length`, `for...of`, etc.) is unaffected.
  const handUps = [];
  // PANT-772: seeds seen on a tenant with no planning agent — returned as data
  // (like handUps) so the router can log them instead of skipping silently.
  // fallback=true: heuristic-only seed, routed to the build lane below.
  // fallback=false: explicitly-labeled seed, held (nothing can plan it here).
  const seedNoPlanning = [];
  // t016 — orchestrator hand-down: same decisions-as-data contract as
  // handUps. handDowns are created on a child board by the router;
  // handDownRejected are held for a human with a logged warning.
  const handDowns = [];
  const handDownRejected = [];

  const chosen = [];

  // Dispatch to one fixed agent (the planning lane, or a registry runner's agent)
  // instead of ranking lanes. True when the issue is handled this cycle (assigned
  // or already there), false when the agent has no room or is missing.
  function pinTo(issue, agent, decisionReason) {
    if (!cfg.AGENTS[agent]
        || !agentHasCapacity(agent, cfg.AGENTS, cfg.RUNTIME_CAP, inflight, runtimeInflight, projected)) return false;
    const runtime = cfg.AGENTS[agent].runtime;
    if (blockedRuntimes.has(runtime) || (projected.perAgentCycle[agent] || 0) >= maxPerAgent) return false;
    const decision = assignmentDecision(issue, agent, cfg, opts);
    if (decision.action !== 'noop') {
      countProjectDispatch(issue);
      projected.perAgent[agent] = (projected.perAgent[agent] || 0) + 1;
      projected.perRuntime[runtime] = (projected.perRuntime[runtime] || 0) + 1;
      projected.perAgentCycle[agent] = (projected.perAgentCycle[agent] || 0) + 1;
      chosen.push({
        identifier: issue.identifier,
        issueId: issue.id,
        projectId: issue.project_id,
        lane: cfg.PROJECT_NAMES[issue.project_id] || issue.project_id,
        agent,
        runtime,
        assignmentFingerprint: assignmentFingerprint(issue, agent, cfg, opts),
        assignmentReason: decision.reason,
        decisionReason,
        candidates: [{ agent, runtime, selected: true }],
      });
    }
    return true; // dispatched or noop — either way the issue is handled
  }

  for (const issue of ordered) {
    if (chosen.length >= maxTotal) break;

    // Explicit project -> child-board routing wins over every agent route
    // (seed/planning included): the child instance owns that work end to end.
    const target = resolveRouteTarget(issue, cfg, opts.childBoards);
    if (target.kind === 'child') {
      handDowns.push({ identifier: issue.identifier, issueId: issue.id, childId: target.childId, board: target.board });
      continue;
    }
    if (target.kind === 'human') {
      handDownRejected.push({ identifier: issue.identifier, issueId: issue.id, childId: target.childId, reason: target.reason });
      continue;
    }

    // PANT-3987: a project at its in-flight limit gets no new dispatch (seeds
    // included). Logged as a candidate_skip so the hold is never silent.
    const wipSkip = projectWipReason(issue.project_id, cfg, projectInflight, projected.perProject, countedIssueIds.has(issue.id));
    if (wipSkip) {
      candidateSkips.push({ identifier: issue.identifier, issueId: issue.id, reason: wipSkip });
      continue;
    }

    // Un-planned seeds MUST route to the Minerva planning lane, never a build
    // lane — and if the planning lane has no capacity this cycle, skip the
    // issue entirely rather than falling back to chooseAgentForProject.
    // PANT-518: when the planning lane is unavailable, fall through to the
    // isHandUp check (below) rather than always continuing — a seed with the
    // hand-up label and no planning route must escalate, not silently defer.
    const seed = isSeed(issue, issues, cfg) && !isHiveStory(issue);
    if (seed && !hasPlanningAgent(cfg, issue)) {
      seedNoPlanning.push({ identifier: issue.identifier, issueId: issue.id, fallback: !isSeedByLabel(issue, cfg) });
    }
    if (seed && isSeedForTenant(issue, issues, cfg)) {
      const seedHandled = pinTo(issue, planningAgentFor(cfg, issue), 'seed_planning');
      // Seeds never fall through to build-lane dispatch. When the planning
      // lane had no route, check hand-up before skipping this cycle.
      if (!seedHandled && isHandUp(issue) && opts.parentBoardConfig) {
        handUps.push({ identifier: issue.identifier, issueId: issue.id, reason: 'no-local-route' });
      }
      continue;
    }

    const trace = {};
    const picked = chooseAgentForIssue(issue, cfg, inflight, runtimeInflight, projected, blockedRuntimes, maxPerAgent, trace);
    if (!picked) {
      if (trace.candidates?.some((c) => laneUnavailable(cfg.AGENTS[c.agent]))) {
        unavailable.push({ identifier: issue.identifier, candidates: trace.candidates });
        continue;
      }
      // Hand-up fallback: ONLY when no normal local route exists (the
      // hand-up label means "if nothing else fits", never an unconditional
      // override of a working local dispatch) AND a real parent board is
      // configured. No configured parent -> falls through unchanged to the
      // existing isHumanTodo/human-queue-export path, exactly like any
      // other unroutable ticket.
      if (isHandUp(issue) && opts.parentBoardConfig) {
        handUps.push({ identifier: issue.identifier, issueId: issue.id, reason: 'no-local-route' });
      }
      continue;
    }
    // auriga#282: ROUTE_ENFORCEMENT=enforced. The router injects routeGate,
    // which classifies the ticket and asks Heimdall (through core-api) with
    // the lanes of the agents that could take it; the verdict then decides.
    // No routeGate (off/advisory) leaves today's pick untouched.
    let agent = picked;
    let decisionReason = trace.reason;
    let candidatesOut = trace.candidates;
    let gate = null;
    if (typeof opts.routeGate === 'function') {
      const eligible = (trace.candidates || [])
        .filter((c) => c.selected || c.skip === 'lower_ranked')
        .map((c) => c.agent);
      gate = opts.routeGate(issue, eligible) || {};
      const verdict = interpretVerdict(gate.route, {
        pinned: Boolean(gate.classification?.pinned),
        unavailablePinned: cfg.ROUTE_UNAVAILABLE_PINNED || 'fallback',
      });
      gate = { ...gate, verdict: verdict.verdict, action: verdict.action, lane: verdict.lane ?? null };
      if (verdict.action === 'skip') {
        // A queued ticket takes no slot: the next candidate gets this agent.
        routeSkips.push({ identifier: issue.identifier, issueId: issue.id, reason: verdict.reason, candidates: trace.candidates, route: gate });
        continue;
      }
      if (verdict.action === 'restrict') {
        const pool = agentsForLane(verdict.lane, eligible, cfg);
        if (!pool.length) {
          routeSkips.push({ identifier: issue.identifier, issueId: issue.id, reason: 'route_lane_no_agent', candidates: trace.candidates, route: gate });
          continue;
        }
        const ranked = rankLane(pool, cfg, inflight, runtimeInflight, projected, blockedRuntimes, maxPerAgent, issue);
        if (!ranked.chosen) {
          routeSkips.push({ identifier: issue.identifier, issueId: issue.id, reason: 'route_lane_no_agent', candidates: trace.candidates, route: gate });
          continue;
        }
        agent = ranked.chosen;
        if (verdict.reason) decisionReason = verdict.reason;
        const inPool = new Set(pool);
        candidatesOut = (trace.candidates || []).map((c) => {
          const { selected: _s, skip: _k, ...rest } = c;
          if (c.agent === agent) return { ...rest, selected: true };
          if (inPool.has(c.agent)) return { ...rest, selected: false, skip: 'lower_ranked' };
          if (c.selected || c.skip === 'lower_ranked') return { ...rest, selected: false, skip: 'not_route_lane' };
          return c;
        });
      }
    }

    const runtime = cfg.AGENTS[agent].runtime;
    const decision = assignmentDecision(issue, agent, cfg, opts);
    if (decision.action === 'noop') continue;

    // commit projection
    countProjectDispatch(issue);
    projected.perAgent[agent] = (projected.perAgent[agent] || 0) + 1;
    projected.perRuntime[runtime] = (projected.perRuntime[runtime] || 0) + 1;
    projected.perAgentCycle[agent] = (projected.perAgentCycle[agent] || 0) + 1;

    chosen.push({
      identifier: issue.identifier,
      issueId: issue.id,
      projectId: issue.project_id,
      lane: cfg.PROJECT_NAMES[issue.project_id] || issue.project_id,
      agent,
      runtime,
      assignmentFingerprint: assignmentFingerprint(issue, agent, cfg, opts),
      assignmentReason: decision.reason,
      decisionReason,
      candidates: candidatesOut,
      ...(gate ? { route: gate } : {}),
    });
  }
  if (share) {
    const bandOf = (i) => shareBand(prio.get(i), share);
    const byIdentifier = new Map(candidates.map((i) => [i.identifier, i]));
    recordShare(shareCounts, share, new Set(candidates.map(bandOf)), chosen.map((c) => bandOf(byIdentifier.get(c.identifier))));
  }
  chosen.handUps = handUps;
  chosen.handDowns = handDowns;
  chosen.handDownRejected = handDownRejected;
  chosen.seedNoPlanning = seedNoPlanning;
  chosen.candidateSkips = candidateSkips;
  chosen.unavailable = unavailable;
  chosen.routeSkips = routeSkips;
  return chosen;
}

// Pure-code state-machine: advance in_progress issues whose latest run
// completed successfully to in_review. No agent call — a done, non-failed run
// (see classifyRun) is the only signal. Only considers issues currently
// in_progress, so a re-scan after the transition naturally stops re-firing
// (the issue is no longer in the input set) — idempotent by construction.
export function detectRunCompletions(inProgressIssues, runsByIssue, now = Date.now(), cfg = {}, _allIssues = []) {
  const actions = [];
  for (const i of inProgressIssues) {
    if (isSmokeScratch(i)) continue;
    if (isAgentParked(i)) continue;
    if (isHumanTodo(i, cfg)) continue;
    if (isSeedByLabel(i, cfg)) continue; // label-only: heuristic fires on any top-level in_progress story
    const lr = latestRun(runsByIssue[i.identifier] || []);
    if (!lr) continue;
    if (classifyRun(lr, now).done) {
      actions.push({ identifier: i.identifier, issueId: i.id, projectId: i.project_id, action: 'advance-in-review' });
    }
  }
  return actions;
}

// Pure-code state-machine: advance in_review issues to done once verify_ok is
// real — a linked PR has actually merged (see isPrMerged in
// github-pr-state.mjs), not merely runStatus reporting success. This is the
// false-confidence guard: runStatus is never treated as "done" on its own.
// prsByIssue: { [identifier]: pullRequest[] } — real gh-CLI-shaped PR objects
// (see lib/adapters/pantheon-v2-l2/index.mjs's ghPrs()) as of the
// pantheon-owns-multica-board-bridge cutover; GH #81 found this function
// still checking the OLD Multica-native shape's casing (lowercase
// 'merged'/snake_case merged_at) and never firing on a real one.
export function detectVerifiedDone(inReviewIssues, prsByIssue, cfg = {}, allIssues = []) {
  const actions = [];
  for (const i of inReviewIssues) {
    if (isSmokeScratch(i)) continue;
    if (isAgentParked(i)) continue;
    if (isHumanTodo(i, cfg)) continue;
    if (isSeedForTenant(i, allIssues, cfg)) continue; // seeds have planning PRs that must not advance the epic to done
    const prs = prsByIssue[i.identifier] || [];
    // AUTHORITATIVE PATH (PANT-373): when the story records its OWN PR url, ONLY
    // that exact PR being merged can advance it. A stray merged PR that merely
    // matched the story (identifier/short key in its title, branch or body) must
    // not advance it while its own PR is still open — detectFalseDone would demote
    // it straight back (it trusts ownPrUrl), thrashing done<->in_review every cycle.
    // Mirrors detectFalseDone's ownPrUrl path so the two directions are symmetric.
    // FALLBACK (no recorded own PR): any matched merged PR counts (prior behavior).
    const own = ownPrUrl(i);
    const merged = own
      ? prs.some((p) => isPrMerged(p) && samePrUrl(p.url || p.html_url, own))
      : prs.some(isPrMerged);
    if (merged) {
      actions.push({ identifier: i.identifier, issueId: i.id, projectId: i.project_id, action: 'advance-done' });
    }
  }
  return actions;
}

// Detect zombies among in_progress issues.
// runsByIssue: { [identifier]: runs[] }. Returns recovery actions.
// action 'rerun' when the issue already has an assignee; 'assign' when it needs (re)routing.
// Is an assignee id one of the Claude+plugin-hive lanes that can actually run
// /hive:execute|review|test? Only these may hold a hive-methodology story.
export function isHiveCapableAssignee(assigneeId, cfg) {
  if (!assigneeId) return false;
  const laneNames = new Set([...(cfg.HIVE_LANE || []), ...(cfg.REVIEW_LANE || [])]);
  for (const name of laneNames) {
    const a = cfg.AGENTS[name];
    if (a && a.id === assigneeId) return true;
  }
  return false;
}

export function detectZombies(inProgressIssues, runsByIssue, cfg, now = Date.now(), allIssues = []) {
  const actions = [];
  // PANT-636: compute once before the loop — mirrors selectReviewDispatch / PANT-531.
  const reviewAgentIds = new Set((cfg.REVIEW_LANE || []).map((n) => cfg.AGENTS[n]?.id).filter(Boolean));
  for (const i of inProgressIssues) {
    if (isSmokeScratch(i)) continue;
    if (isAgentParked(i)) continue;
    if (isHumanTodo(i, cfg)) continue;
    if (isSeedByLabel(i, cfg)) continue; // PANT-519: Minerva owns seeds; zombie recovery re-triggers PANT-79 loop
    // auriga#274 / PANT-1203: a member (human) holding an in_progress ticket is
    // doing their own work, not a stalled agent run. A rerun on it has no agent
    // to land on and changes nothing, and with zero runs the zombieMaxAttempts
    // give-up is unreachable, so it re-fired every cycle forever.
    if (i.assignee_type === 'member') continue;
    // PANT-1383: a parent with open children waits on them; rerunning its builder
    // does nothing (FFE-1598 looped build -> review -> build on 2026-11-16).
    if (openChildren(i, allIssues).length) continue;
    const runs = runsByIssue[i.identifier] || [];
    if (hasActiveRun(runs, now, cfg.CAPS.zombieStaleMs)) continue; // healthy & fresh
    const lr = latestRun(runs);
    // PANT-1383: the router held this issue out of review after its run finished
    // (and commented why). A finished run is not a stall; only a failed one is.
    if (isReviewHeld(i) && lr && !classifyRun(lr, now).failed) continue;
    const stale = !lr || classifyRun(lr, now).failed || classifyRun(lr, now).ageMs > cfg.CAPS.zombieStaleMs;
    if (!stale) continue;
    const isHive = isHiveStory(i);
    // FIX 2026-07-31 (codex mis-routing): a hive story stuck on a NON-hive-capable
    // lane (codex/opencode) must never be re-run on that same lane — that just re-
    // fires the self-block ("plugin-hive execute is unavailable in this Codex
    // runtime"). Force a REASSIGN to a hive lane instead of a same-assignee rerun.
    const misLaned = isHive && !!i.assignee_id && !isHiveCapableAssignee(i.assignee_id, cfg);
    // GH #75 / t001-zombie-give-up: bound zombie-recovery retries instead of
    // re-firing assign/rerun forever. runsByIssue already gives us the
    // issue's own run history for free, so its length is a natural, stateless
    // attempt counter — no new persistent state needed.
    //
    // Hellsing boundary: this is a deliberate, BOUNDED stopgap, not the real
    // fix. pantheon-v2's plugins/hellsing/README.md reserves "the dangerous
    // actuation of terminating stuck processes" for a separate god (Hellsing),
    // keeping Auriga "a thin, event-driven state-machine consumer." Hellsing
    // is phase:concept with no runnable code today, and Auriga has no
    // SpawnAdapter method to actually terminate a stuck process (adding one
    // pre-emptively would violate adapters/README.md's no-pre-emptive-
    // integrations rule). So once an issue exhausts its attempt budget,
    // Auriga stops re-actuating and surfaces a clear 'give-up' signal (logged
    // + commented on the issue) instead of silently looping forever. Real
    // termination/actuation stays Hellsing's job once it exists and runs.
    // PANT-1445: the assignee's lane is out (Heimdall-reported or a limit Auriga saw
    // on its runs). Waiting out the reset on that account stalls the ticket for up to
    // a week; re-route it within its lane list instead (no active run, checked above).
    // The router's assign path picks only available agents, or skips with a reason.
    const zAssignee = i.assignee_id ? Object.values(cfg.AGENTS).find((a) => a && a.id === i.assignee_id) : null;
    if (laneUnavailable(zAssignee)) {
      actions.push({
        identifier: i.identifier,
        issueId: i.id,
        projectId: i.project_id,
        lane: cfg.PROJECT_NAMES?.[i.project_id] || i.project_id,
        hasAssignee: true,
        assigneeId: i.assignee_id,
        isHive,
        action: 'assign',
        reason: 'assignee-lane-unavailable',
        availabilityReason: zAssignee.availabilityReason,
      });
      continue;
    }
    // PANT-1025: a provider quota failure is transient — wait out the reset
    // instead of re-firing every cycle, and never count it as an attempt.
    if (runQuotaHold(runs, now, cfg, cfg.CAPS.redispatchCooldownMs)) continue;
    // PANT-1445: runs on a lane that is out right now are not attempts at the ticket.
    const buildRuns = countedRuns(runs, now).filter((r) => !reviewAgentIds.has(r.agent_id) &&
      !laneUnavailable(Object.values(cfg.AGENTS).find((a) => a && a.id === r.agent_id)));
    if (buildRuns.length >= cfg.CAPS.zombieMaxAttempts) {
      actions.push({
        identifier: i.identifier,
        issueId: i.id,
        projectId: i.project_id,
        lane: cfg.PROJECT_NAMES[i.project_id] || i.project_id,
        hasAssignee: !!i.assignee_id,
        isHive,
        action: 'give-up',
        reason: 'max-attempts-exhausted',
      });
      continue;
    }
    actions.push({
      identifier: i.identifier,
      issueId: i.id,
      projectId: i.project_id,
      lane: cfg.PROJECT_NAMES[i.project_id] || i.project_id,
      hasAssignee: !!i.assignee_id,
      assigneeId: i.assignee_id || null,
      isHive,
      action: (i.assignee_id && !misLaned) ? 'rerun' : 'assign',
      reason: misLaned ? 'hive-on-noncapable-lane'
        : (!lr ? 'no-runs' : (classifyRun(lr, now).failed ? 'last-run-failed' : 'run-stale')),
    });
  }
  return actions;
}

// ============================================================================
// BACK-HALF OF THE LOOP: review / ship dispatch (pure decision logic).
// ----------------------------------------------------------------------------
// The state-machine already advances in_progress -> in_review when a build run
// completes. But nothing then reviews/tests/merges the PR, so the ticket stalls
// at in_review. selectReviewDispatch decides which in_review stories to hand to
// the Claude+plugin-hive REVIEW lane (cfg.REVIEW_LANE). The review AGENT does the
// git work (find the PR, /hive:review, /hive:test, merge->done OR comment->back);
// this function only decides *dispatch*, exactly like selectAssignments decides
// build dispatch. Router shells out (assign + rerun) to actually enqueue.

// hasTargetRepo/prReferencesIssue/prMatchesStory/prIdentityMatchesStory/
// repoFromPrUrl/prIsOpen/hasOpenPrForIssue/normalizeRepoSlug/targetRepoValue
// now live in ./pr-matching.mjs — imported + re-exported above (t011
// decomposition).

// Whether to dispatch a review run for an in_review story. Auriga orchestrates —
// it never talks to GitHub to make this call (operator correction, repeated
// 2026-08 through 2026-09-13: "auriga has no need to integrate with github...
// it orchestrates, it isn't checking the PR... that is the review squad").
//
// The old STRICT gate required a real open PR discovered via gh, which made
// review-dispatch silently depend on whatever GitHub adapter shape the router
// happened to be using — it broke outright for any tenant routed through the
// core-api facade (see mdostal/auriga#87) and was the wrong layer for this
// decision even on the path where it happened to work. Status is the only
// signal Auriga needs: a story only ever reaches in_review via
// detectRunCompletions (a build agent finished a real in_progress run) — a
// seed/idea/parent ticket is routed to the planning lane and never passes
// through in_progress at all, so it can't legitimately land here either. If a
// genuinely wrong ticket ever does, that's the review squad's own job to
// notice and comment/reopen — not Auriga's job to pre-filter via GitHub.
export function reviewEligible(_issue = {}) {
  return true;
}

// How many review slots each review-lane agent currently occupies. An in_review
// computeReviewInflight/chooseReviewAgent now live in ./capacity.mjs —
// imported + re-exported above (t011 decomposition).

// When an in_review ticket started waiting for review (epoch ms), for oldest-first
// review dispatch (PANT-921). A ticket reaches in_review when its build run completes,
// and any later review run restarts its wait, so this is the latest run timestamp,
// falling back to created_at for a ticket with no runs. Deliberately NOT updated_at:
// any comment or label write advances it (PANT-440). Returns Infinity when no timestamp
// is known, so an undated ticket sorts after dated ones and ties keep caller order.
export function reviewWaitingSinceMs(issue = {}, runs = []) {
  const ms = Math.max(
    toMs(issue.created_at),
    ...runs.map((r) => toMs(r.completed_at || r.started_at || r.dispatched_at || r.created_at)),
  );
  return ms > 0 ? ms : Infinity;
}

// Decide this cycle's review/ship dispatches from the in_review board.
// runsByIssue: { [identifier]: runs[] } for the in_review issues.
// Returns [{ identifier, issueId, projectId, agent, action, reason }] where
//   action 'dispatch-review' = (re)assign to a review agent then enqueue a run;
//   action 'rerun-review'    = already assigned to a review agent but its run went
//                              stale/failed — re-enqueue the same assignment.
// IDEMPOTENCY: assignment to a review agent is the "already dispatched" marker.
//   - assignee is NOT a review agent  -> fresh review needed (dispatch-review).
//   - assignee IS a review agent + active/fresh run -> reviewing now, skip.
//   - assignee IS a review agent + run stale/failed -> rerun-review (safety net;
//     e.g. the agent finished but never merged/looped-back — re-fires after the
//     zombie window so a wedged review self-heals rather than stalling forever).
// A clean review leaves in_review by merging->done; a loop-back leaves by going
// back to todo+unassigned — either way the issue drops out of this input set next
// cycle, so this never double-acts on a resolved story.
export function selectReviewDispatch(inReviewIssues, runsByIssue, cfg, reviewInflight, opts = {}) {
  const now = opts.now ?? Date.now();
  const maxTotal = opts.maxTotal ?? (cfg.CAPS && cfg.CAPS.perCycleReview) ?? 1;
  const blockedRuntimes = (opts && opts.blockedRuntimes) || new Set();
  // PANT-814: perCyclePerAgent applies to review agents too, counting what earlier
  // passes this cycle already dispatched (opts.priorAgentCycleAssigns).
  const maxPerAgent = opts.maxPerAgent ?? (cfg.CAPS && cfg.CAPS.perCyclePerAgent) ?? Infinity;
  const perAgentCycle = { ...opts.priorAgentCycleAssigns };
  const staleMs = (cfg.CAPS && cfg.CAPS.zombieStaleMs) ?? Infinity;
  const lane = cfg.REVIEW_LANE || [];
  if (!lane.length) return [];
  // PANT-3357: the autopilot sweep routes this board's reviews; a second dispatcher
  // reading the same snapshot put two reviewers on PANT-2847 one second apart.
  if (reviewRoutedByAutopilot(cfg)) return [];
  const reviewAgentIds = new Set(lane.map((n) => cfg.AGENTS[n] && cfg.AGENTS[n].id).filter(Boolean));
  const idToName = {};
  for (const n of lane) { const a = cfg.AGENTS[n]; if (a) idToName[a.id] = n; }

  // PANT-658: agents that used to be in REVIEW_LANE. Run history alone can't tell a former
  // reviewer from the builder that is still assigned after the build->review handoff, so
  // this needs an explicit positive signal (cfg.FORMER_REVIEW_AGENT_IDS). Their runs count
  // as review-phase runs (fairness + give-up cap carry over across a lane change), but an
  // issue they hold is re-dispatched to a CURRENT lane reviewer, never rerun on them.
  const formerReviewIds = new Set((cfg.FORMER_REVIEW_AGENT_IDS || []).filter((id) => id && !reviewAgentIds.has(id)));
  const reviewPhaseIds = new Set([...reviewAgentIds, ...formerReviewIds]);
  const reviewMaxAttempts = (cfg.CAPS && cfg.CAPS.reviewMaxAttempts) ?? 5;
  // PANT-1025: provider quota failures are not review attempts (countedRuns).
  const reviewPhaseRuns = (runs) => countedRuns(runs, now).filter((r) => reviewPhaseIds.has(r.agent_id));
  const reviewRunsOf = (runs) => reviewPhaseRuns(runs).length;
  const quotaCooldownMs = (cfg.CAPS && cfg.CAPS.redispatchCooldownMs) ?? 15 * 60 * 1000;
  const giveUpReview = (i, agent, runs) => ({
    identifier: i.identifier, issueId: i.id, projectId: i.project_id,
    agent, action: 'give-up-review', reason: 'review-max-attempts-exhausted',
    diagnosis: diagnoseFailedRuns(reviewPhaseRuns(runs)),
  });
  // PANT-1445 (pantheon-v2#527): a lane failure must never block the ticket
  // (PANT-706 was parked blocked after 5 straight Gemini failures while its PR
  // was fine). Runs on a lane that is out right now (Heimdall, a provider limit,
  // a lane or runtime failure streak) are not attempts at the ticket, and
  // failures confined to one lane first move the ticket to a reviewer on
  // another lane. Only failures across lanes give up.
  const agentById = new Map(Object.values(cfg.AGENTS || {}).filter((a) => a?.id).map((a) => [a.id, a]));
  const laneKeyOf = (agentId) => agentById.get(agentId)?.laneId || `agent:${agentId}`;
  const attemptRunsOf = (runs) => reviewPhaseRuns(runs).filter((r) => !laneUnavailable(agentById.get(r.agent_id)));
  // A reviewer off every lane in `lanes`, or null.
  const chooseOffLanes = (lanes, projectedNow, trace) => {
    const agents = Object.fromEntries(Object.entries(cfg.AGENTS || {}).map(([n, a]) => [n,
      a && lanes.has(a.laneId || `agent:${a.id}`) ? { ...a, available: false, availabilityReason: 'review-failed-on-this-lane' } : a]));
    return chooseReviewAgent({ ...cfg, AGENTS: agents }, reviewInflight, projectedNow, blockedRuntimes, { perAgentCycle, maxPerAgent }, trace);
  };

  // FAIRNESS / ANTI-STARVATION (GH #102): with perCycleReview capped at 1, a
  // single in_review ticket that can never actually RESOLVE out of in_review
  // (e.g. a planning-only ticket with no PR ever coming, or one detectFalseDone
  // keeps bouncing done->in_review because a build agent lied about opening a
  // PR) would otherwise re-consume the lone slot every cycle forever, starving
  // every OTHER genuinely-reviewable in_review ticket sitting behind it in scan
  // order (live-reproduced: PANT-208 oscillated done/in_review for over an hour
  // while PANT-255..260 sat completely unreviewed).
  //
  // Mirrors detectZombies' own precedent exactly (see zombieMaxAttempts above):
  // runsByIssue already gives us each issue's own accumulated run count for
  // free — a natural, stateless "how many turns has this ticket already had"
  // signal, no new persisted state and no GitHub call required. Below the
  // fairness threshold, candidates are considered oldest-waiting first (PANT-921,
  // below). At/over it, a ticket is deprioritized
  // behind every ticket still under threshold; it's only reconsidered once
  // nothing under-threshold qualifies this cycle, so it's slowed, never
  // starved outright, while every other real in_review ticket gets first
  // crack at the slot.
  const fairnessMax = (cfg.CAPS && cfg.CAPS.reviewFairnessMaxAttempts) ?? 3;
  // PANT-531: count only review-phase runs (current or former review agents). Build-phase runs
  // must not inflate this counter — a story needing 3+ build iterations would otherwise be
  // deprioritized the moment it enters in_review, before any review run has ever fired.
  const attemptsOf = (i) => reviewRunsOf(runsByIssue[i.identifier] || []);
  // PANT-921 (GH #242): within each fairness tier, OLDEST-WAITING FIRST. The board
  // lists in_review newest-first, so walking it in caller order with one review slot
  // handed every slot to the newest arrival and a steady inflow starved the tail
  // forever (live: PANT-697 sat 25h unreviewed while the lane ran 10 reviews/hour).
  // Oldest-first bounds the wait: new arrivals queue behind it, so a ticket is served
  // once everything ahead of it has had its turn.
  const waitingSince = {};
  for (const i of inReviewIssues) waitingSince[i.identifier] = reviewWaitingSinceMs(i, runsByIssue[i.identifier] || []);
  const ordered = [...inReviewIssues].sort((a, b) => {
    const ea = attemptsOf(a) >= fairnessMax ? 1 : 0;
    const eb = attemptsOf(b) >= fairnessMax ? 1 : 0;
    if (ea !== eb) return ea - eb;
    const wa = waitingSince[a.identifier], wb = waitingSince[b.identifier];
    return wa === wb ? 0 : (wa < wb ? -1 : 1);
  });

  const actions = [];
  // PANT-584: give-up-review is an administrative action, not a dispatch — it must
  // not consume a perCycleReview slot. Collect give-ups separately so they don't
  // increment actions.length and starve real dispatches. Mirrors how zombie give-ups
  // bypass the maxAssign counter in the router's zombie loop.
  const giveUps = [];
  const projected = {};
  for (const i of ordered) {
    if (actions.length >= maxTotal && !reviewAgentIds.has(i.assignee_id)) continue; // PANT-675: still evaluate already-assigned issues (potential give-ups) after budget consumed
    // smoke / parked / human-todo / seed. Shared with computeReviewInflight so a
    // skipped ticket can never hold a review slot (PANT-737, PANT-843).
    if (isReviewDispatchSkipped(i, cfg)) continue;
    const runs = runsByIssue[i.identifier] || [];

    if (reviewAgentIds.has(i.assignee_id)) {
      // already under review — only re-fire when its run is stale/failed
      if (hasActiveRun(runs, now, staleMs)) continue; // reviewing now
      const lr = latestRun(runs);
      const stale = !lr || classifyRun(lr, now).failed || classifyRun(lr, now).ageMs > staleMs;
      if (!stale) continue; // finished recently — give the agent time to act
      // PANT-1025: the last run hit a provider limit — wait out the reset rather
      // than re-dispatching into an exhausted account every cycle.
      if (runQuotaHold(runs, now, cfg, quotaCooldownMs)) continue;
      // PANT-1445: the reviewer's lane is out — move the ticket to a reviewer on
      // a lane that is up (chooseReviewAgent skips unavailable agents), or wait.
      // Never a rerun into the dead lane, never a give-up.
      const assigneeAgent = cfg.AGENTS[idToName[i.assignee_id]];
      if (laneUnavailable(assigneeAgent)) {
        if (actions.length >= maxTotal) continue;
        const trace = {};
        const agent = chooseReviewAgent(cfg, reviewInflight, projected, blockedRuntimes, { perAgentCycle, maxPerAgent }, trace);
        if (!agent) continue;
        projected[agent] = (projected[agent] || 0) + 1;
        perAgentCycle[agent] = (perAgentCycle[agent] || 0) + 1;
        actions.push({
          identifier: i.identifier, issueId: i.id, projectId: i.project_id, agent, action: 'dispatch-review',
          reason: 'assignee-lane-unavailable', availabilityReason: assigneeAgent.availabilityReason, candidates: trace.candidates,
        });
        continue;
      }
      // PANT-262: give-up after reviewMaxAttempts review-phase runs, parallel to detectZombies'
      // own give-up path (zombieMaxAttempts). PANT-531: count only review-phase runs
      // (agent_id in reviewAgentIds) — a story with 5+ build iterations must not trigger
      // give-up-review on its very first review dispatch. The give-up action sets the issue
      // blocked + posts a diagnostic comment so a human can investigate (PANT-262 / GitHub #94).
      // PANT-1445: runs on a lane that is out don't count, and failures all on one
      // lane try a reviewer on another lane before giving up.
      const attempts = attemptRunsOf(runs);
      if (attempts.length >= reviewMaxAttempts) {
        const failedLanes = new Set(attempts.map((r) => laneKeyOf(r.agent_id)));
        if (failedLanes.size === 1) {
          // No reviewer on any other lane that is up: give up now, as before
          // (PANT-675). One exists but is busy, or this cycle's budget is spent:
          // try again next cycle.
          const otherLaneUp = lane.some((n) => {
            const a = cfg.AGENTS[n];
            return a && a.available !== false && !failedLanes.has(a.laneId || `agent:${a.id}`);
          });
          const trace = {};
          const agent = otherLaneUp && actions.length < maxTotal ? chooseOffLanes(failedLanes, projected, trace) : null;
          if (otherLaneUp && !agent) continue;
          if (agent) {
            projected[agent] = (projected[agent] || 0) + 1;
            perAgentCycle[agent] = (perAgentCycle[agent] || 0) + 1;
            actions.push({
              identifier: i.identifier, issueId: i.id, projectId: i.project_id, agent, action: 'dispatch-review',
              reason: 'review-failed-on-one-lane', failedLane: [...failedLanes][0], candidates: trace.candidates,
            });
            continue;
          }
        }
        giveUps.push(giveUpReview(i, idToName[i.assignee_id], runs));
        continue;
      }
      if (actions.length >= maxTotal) continue; // PANT-675: budget full — only give-ups bypass perCycleReview
      const rerAgentName = idToName[i.assignee_id];
      const rerRuntime = rerAgentName && cfg.AGENTS?.[rerAgentName]?.runtime;
      if (rerRuntime && blockedRuntimes.has(rerRuntime)) continue; // PANT-588/PANT-666: don't consume the slot re-dispatching into a blocked runtime
      if ((perAgentCycle[rerAgentName] || 0) >= maxPerAgent) continue; // PANT-814
      perAgentCycle[rerAgentName] = (perAgentCycle[rerAgentName] || 0) + 1;
      actions.push({
        identifier: i.identifier, issueId: i.id, projectId: i.project_id,
        agent: rerAgentName, action: 'rerun-review', reason: 'review-stale',
      });
      continue;
    }

    if (formerReviewIds.has(i.assignee_id)) {
      if (hasActiveRun(runs, now, staleMs)) continue; // let the former reviewer's live run finish
      if (attemptRunsOf(runs).length >= reviewMaxAttempts) {
        giveUps.push(giveUpReview(i, `former-review:${i.assignee_id}`, runs));
        continue;
      }
      if (runQuotaHold(runs, now, cfg, quotaCooldownMs)) continue; // PANT-1025
    }

    // PANT-3272: whoever holds the ticket (a reviewer outside REVIEW_LANE such as
    // pantheon-review-hive, or anyone else) may have a live run on it right now.
    // Dispatching a second reviewer over it ran a duplicate parallel review on
    // PANT-3162 and kicked off the reassign churn the health check flagged.
    if (hasActiveRun(runs, now, staleMs)) continue;

    // not yet under review — pick a review agent with free capacity. Dispatch is
    // status-only now (reviewEligible no longer checks GitHub) — see
    // reviewEligible's own doc comment for why.
    if (!reviewEligible(i)) continue;

    const trace = {};
    const agent = chooseReviewAgent(cfg, reviewInflight, projected, blockedRuntimes, { perAgentCycle, maxPerAgent }, trace);
    if (!agent) continue;
    projected[agent] = (projected[agent] || 0) + 1;
    perAgentCycle[agent] = (perAgentCycle[agent] || 0) + 1;
    actions.push({
      identifier: i.identifier, issueId: i.id, projectId: i.project_id,
      agent, action: 'dispatch-review', reason: 'needs-review', candidates: trace.candidates,
    });
  }
  return [...giveUps, ...actions];
}

// ============================================================================
// MULTI-STORY CRUX: blocked -> todo auto-unblock (PAN-6662, 2026-07-31)
// ----------------------------------------------------------------------------
// A decomposed epic parks its non-root stories in `blocked` at plan time because
// their dependency stories aren't built yet. Every other pass here only ever
// looks at todo/in_progress/in_review — NOTHING un-parks a blocked story once its
// deps merge. So an epic builds its root story, advances it to done, and then
// stalls forever: cm-02 (depends on cm-01) never leaves `blocked`, even though
// cm-01 is done. This pass closes that gap.
//
// A blocked story is READY to become `todo` iff:
//   (a) it DECLARES a dependency graph — metadata.depends_on is non-empty, AND
//   (b) every declared dependency is in a terminal-success state (depsSatisfied,
//       the same gate the build-dispatch candidate pool uses).
// A blocked story with NO declared deps is parked for some other (human) reason
// and is deliberately left untouched — this pass never touches `deps=NONE`
// blocked work.
//
// The router applies the transition (status->todo + unassign so it re-enters
// routing as a fresh candidate). Zero-prior-runs guard (PANT-1052): the router
// passes `runsOf`, and a blocked story that already carries runs is never
// unblocked. A plan-time dependency park has never run; one with runs was parked
// by an agent or a human (e.g. a `[needs-decision]` park that didn't set
// metadata.blocked_reason — PANT-1031 was flipped back to todo three times).
// Are this story's DESCRIPTION-declared dependency slugs all satisfied? Each dep
// slug (e.g. "m-01-core-recall-interface" or "p1-router-capability-routing") is
// resolved to its SIBLING story (same parent_issue_id) by, in order:
//   1. an EXACT match against the sibling's own declared `id:` slug (descStoryId)
//      — the "p1-..." convention, where the full slug IS the identity; or
//   2. the short epic-scoped key (storyKey === slugKey) — the "m-01"/"cm-07"
//      convention, kept for backward compatibility.
// A resolved sibling BLOCKS unless it is terminal (done/cancelled). A parseable
// short-key slug that has no matching sibling does not block, matching the legacy
// anti-deadlock rule. An unparseable declared slug blocks unless it resolved by
// exact id first; this keeps p1/v1/s1-style exact-id deps from silently satisfying.
export function descDepsSatisfied(issue, allIssues = []) {
  const slugs = descStoryDeps(issue);
  if (!slugs.length) return true;
  const siblings = allIssues.filter((s) => s.id !== issue.id && s.parent_issue_id === issue.parent_issue_id);
  for (const slug of slugs) {
    const slugLower = slug.toLowerCase();
    let dep = siblings.find((s) => descStoryId(s) === slugLower);
    if (!dep) {
      const k = slugKey(slug);
      if (!k) return false; // exact-id-style dep declared but unresolved: conservative block
      dep = siblings.find((s) => storyKey(s) === k);
      if (!dep) continue; // unresolved — don't block (avoid deadlock)
    }
    if (!isTerminalIssueStatus((dep.status || '').toLowerCase())) return false;
  }
  return true;
}

// PANT-1117: issue-identifier deps, from human-written "Depends on: FFE-86" /
// "Blocked by:" description lines plus a `dependency:<ids>` blocked_reason.
// Resolved by identifier (or issue id) across the WHOLE scanned board, not only
// siblings, so a cross-parent or cross-project foundation is seen.
export function identifierDeps(issue = {}) {
  const ids = [...descIdentifierDeps(issue), ...(dependencyParkIds(issue) || [])];
  return [...new Set(ids)].filter((d) => d !== issue.identifier && d !== issue.id);
}

// identifier/id -> issue over one scanned board, cached per board array so the
// per-candidate gate stays linear.
const boardIndexCache = new WeakMap();
function boardIndex(allIssues = []) {
  let idx = boardIndexCache.get(allIssues);
  if (!idx) {
    idx = new Map();
    for (const i of allIssues) {
      if (i.id) idx.set(i.id, i);
      if (i.identifier) idx.set(String(i.identifier).toUpperCase(), i);
    }
    boardIndexCache.set(allIssues, idx);
  }
  return idx;
}

function resolveIdentifierDep(dep, allIssues) {
  const idx = boardIndex(allIssues);
  return idx.get(dep) || idx.get(String(dep).toUpperCase()) || null;
}

// A resolved identifier dep BLOCKS unless terminal. An identifier we can't see on
// the scanned board doesn't block, the same anti-deadlock rule as depsSatisfied.
export function identifierDepsSatisfied(issue, allIssues = []) {
  for (const dep of identifierDeps(issue)) {
    const d = resolveIdentifierDep(dep, allIssues);
    if (!d) continue;
    if (!isTerminalIssueStatus((d.status || '').toLowerCase())) return false;
  }
  return true;
}

// True when a story DECLARES a dependency graph anywhere (metadata, description
// slugs, description identifiers, or a `dependency:` blocked_reason).
export function hasDeclaredDeps(issue) {
  const raw = issue && issue.metadata && issue.metadata.depends_on;
  if (raw != null && String(raw).trim() !== '') return true;
  return descStoryDeps(issue).length > 0 || identifierDeps(issue).length > 0;
}

// A story's full dependency gate: its metadata ticket-id deps (depsSatisfied),
// its description slug deps (descDepsSatisfied) AND its identifier deps
// (identifierDepsSatisfied) must all be satisfied.
export function allDepsSatisfied(issue, statusById, allIssues = []) {
  return depsSatisfied(issue, statusById) && descDepsSatisfied(issue, allIssues)
    && identifierDepsSatisfied(issue, allIssues);
}

// Ids of every issue this story depends on that can be resolved: metadata ids
// as given, slug deps via resolveDepSibling, identifier deps via the board.
export function resolvedDepIds(issue, allIssues = []) {
  const out = new Set();
  const raw = issue && issue.metadata && issue.metadata.depends_on;
  if (raw != null && raw !== '') {
    for (const id of String(raw).split(',').map((s) => s.trim()).filter(Boolean)) out.add(id);
  }
  const slugs = descStoryDeps(issue);
  if (slugs.length) {
    const siblings = allIssues.filter((s) => s.id !== issue.id && s.parent_issue_id === issue.parent_issue_id);
    for (const slug of slugs) {
      const dep = resolveDepSibling(slug, siblings);
      if (dep) out.add(dep.id);
    }
  }
  for (const dep of identifierDeps(issue)) {
    const d = resolveIdentifierDep(dep, allIssues);
    if (d) out.add(d.id);
  }
  return out;
}

// PANT-1117: ids that some NON-terminal ticket on the board depends on, the
// foundations selectAssignments dispatches first.
export function dependedOnIds(allIssues = []) {
  const out = new Set();
  for (const i of allIssues) {
    if (isTerminalIssueStatus((i.status || '').toLowerCase())) continue;
    for (const id of resolvedDepIds(i, allIssues)) out.add(id);
  }
  return out;
}

// blocked -> todo when a story's declared deps clear. `allIssues` (optional, added
// 2026-07-31) lets the pass resolve DESCRIPTION-declared slug deps against siblings,
// not just metadata ticket-id deps — the m-02-depends-on-m-01 case, where the dep
// lived only in the description and the child never unblocked though its dep was done.
// `runsOf` (optional): (issue) => runs[] | null. When given, a story with any run is
// skipped, and so is one whose runs are unknown (null — a failed fetch); it is only
// consulted for stories that pass every other check, so the fetch stays bounded.
export function detectUnblocks(blockedIssues, statusById, allIssues = [], cfg = {}, runsOf = null) {
  const actions = [];
  for (const i of blockedIssues) {
    if (isSmokeScratch(i)) continue;
    // PANT-1117: an agent's `dependency:<ids>` park is re-queued once its deps
    // are terminal even though it has runs; every other blocked ticket keeps the
    // zero-runs guard.
    const dependencyPark = dependencyParkIds(i) !== null;
    // PANT-669: seeds must not auto-advance from blocked — human-gated planning step.
    // A dependency park is not waiting on a human but on named tickets, so it skips
    // this guard; otherwise every flat-filed (top-level, childless = heuristic seed)
    // story parked on `dependency:<ids>` stayed blocked forever (PANT-1174, auriga#270).
    if (!dependencyPark && isSeedForTenant(i, allIssues, cfg)) continue;
    if (isAgentParked(i)) continue;
    if (isHumanTodo(i, cfg)) continue;
    if (!hasDeclaredDeps(i)) continue; // parked for a non-dependency reason — leave it
    if (!allDepsSatisfied(i, statusById, allIssues)) continue; // a declared dep isn't done yet
    if (runsOf && !dependencyPark) {
      const runs = runsOf(i);
      if (!Array.isArray(runs) || runs.length > 0) continue; // PANT-1052: already ran -> parked, not dependency-blocked
    }
    const action = { identifier: i.identifier, issueId: i.id, projectId: i.project_id, action: 'unblock-to-todo' };
    if (dependencyPark) action.clearBlockedReason = true;
    actions.push(action);
  }
  return actions;
}

// ============================================================================
// STATUS TRUTH: "done" must mean MERGED, not branch-pushed (2026-07-31).
// ----------------------------------------------------------------------------
// A story can reach `done` via a build/ship agent that set the status directly
// after merely pushing a branch / opening a PR (bypassing the router's merged
// gate in detectVerifiedDone, which only ever ADVANCES to done on a real merge —
// it never DEMOTES a wrongly-done story). detectFalseDone is that missing guard:
// a `done` story that STILL has a matching OPEN (unmerged) PR is a lie — demote it
// back to in_review so the review lane picks it up and either merges it (truth) or
// loops it back. STRICTLY PR-gated: only fires when a real open PR referencing the
// story is found. A done story with NO discoverable open PR is left untouched — it
// may be a legitimately-done non-code task (planning/decision/doc), and demoting it
// on absence would be wrong. `openPrs` is the board-wide open-PR array the router
// already gathered (gh pr list across the search repos).
// The story's OWN recorded PR url (metadata.pr_url, or a `pr_url:` line in the
// description), or null. This is the authoritative "this exact PR belongs to this
// story" signal the build/ship lane records when it opens the PR.
export function ownPrUrl(issue = {}) {
  const meta = issue && issue.metadata && issue.metadata.pr_url;
  if (typeof meta === 'string' && meta.trim()) return meta.trim();
  const m = (issue.description || '').match(/(^|\n)\s*pr_url:\s*(\S+)/i);
  return m ? m[2].trim() : null;
}

// PANT-1383: does anything link this issue to code — a PR row on the board, its
// own recorded pr_url, a PR url in its description (PANT-1457), or a recorded branch?
export function hasLinkedPrOrBranch(issue = {}, prs = []) {
  if ((prs || []).length) return true;
  if (ownPrUrl(issue)) return true;
  if (prUrlsInText(issue && issue.description).length) return true;
  const m = (issue && issue.metadata) || {};
  return ['branch', 'pr_branch', 'head_branch'].some((k) => typeof m[k] === 'string' && m[k].trim() !== '');
}

// PANT-1383: why this issue must not go to the review squad, or null.
//   open-children  – it has non-terminal child issues (a parent closes by rollup);
//   no-linked-pr   – nothing to review (cfg.CAPS.reviewRequiresLinkedPr=false turns this leg off);
//   review-loop    – opts.metaKey names the head the router last sent to review
//                    and the head has not moved since (no new commit).
// Pure: prs are the issue's linked PR rows (backlog.getIssuePullRequests).
export function reviewHoldReason(issue, allIssues = [], prs = [], cfg = {}, opts = {}) {
  const children = openChildren(issue, allIssues);
  if (children.length) return { reason: REVIEW_HOLD.OPEN_CHILDREN, children };
  const requirePr = !(cfg.CAPS && cfg.CAPS.reviewRequiresLinkedPr === false);
  if (requirePr && !hasLinkedPrOrBranch(issue, prs)) return { reason: REVIEW_HOLD.NO_LINKED_PR };
  if (opts.metaKey) {
    const headKey = reviewHeadKey(issue, prs);
    const last = issue && issue.metadata && issue.metadata[opts.metaKey];
    if (typeof last === 'string' && last !== '' && last === headKey) {
      return { reason: REVIEW_HOLD.REVIEW_LOOP, headKey, metaKey: opts.metaKey };
    }
  }
  return null;
}

// Compare two github PR urls ignoring protocol / trailing slash / .git.
export function samePrUrl(a, b) {
  const norm = (u) => String(u || '').trim().toLowerCase()
    .replace(/^https?:\/\//, '').replace(/\/+$/, '').replace(/\.git$/, '');
  return !!a && !!b && norm(a) === norm(b);
}

export function detectFalseDone(doneIssues, openPrs = [], cfg = {}, allIssues = [], mergedPrs = []) {
  const actions = [];
  for (const i of doneIssues) {
    if (isSmokeScratch(i)) continue;
    if (isAgentParked(i)) continue;
    if (isHumanTodo(i, cfg)) continue;
    if (allIssues.length > 0 && isSeedForTenant(i, allIssues, cfg)) continue; // seeds must not be demoted to in_review — review lane dispatches build artifacts, not planning docs
    // AUTHORITATIVE PATH (collision-proof): when the story records its OWN PR url,
    // ONLY that exact PR being still open can demote it. If its own PR is merged or
    // closed (absent from the gathered open-PR set) the story is truly shipped and
    // must NEVER be demoted. This closes the generic-key collision loop: a story
    // keyed "s1"/"p1" was being demoted by an UNRELATED open PR that merely said
    // "S1 ..." in its title, re-dispatching the review lane onto already-merged work
    // every cycle (PAN-6952: own PR mdostal/logic-loops#1 was MERGED, yet
    // dostal-swarm#96 "docs: S1 pipeline-contract" kept demoting it). The fuzzy
    // story key is never trusted for a STATUS MUTATION when an authoritative url exists.
    const own = ownPrUrl(i);
    if (own) {
      const ownStillOpen = (openPrs || []).find((p) => prIsOpen(p) && samePrUrl(p.url || p.html_url, own));
      if (!ownStillOpen) continue; // own PR merged/closed -> genuinely done, leave it
      actions.push({
        identifier: i.identifier, issueId: i.id, projectId: i.project_id,
        action: 'demote-to-in-review', prUrl: own,
      });
      continue;
    }
    // FALLBACK (no recorded own PR — older slug-branched stories whose PR branch
    // carries the story key but not the PAN id): match by branch/title identity,
    // repo-qualified. Kept so the m-01-style genuine false-done still fires.
    const wantRepo = normalizeRepoSlug(targetRepoValue(i) || '');
    const repoQualifies = (p) => {
      if (!wantRepo) return true;
      const prRepo = normalizeRepoSlug(p._repo || repoFromPrUrl(p) || '');
      return !prRepo || prRepo === wantRepo;
    };
    const pr = (openPrs || []).find((p) => {
      if (!prIsOpen(p)) return false;
      if (!prIdentityMatchesStory(p, i)) return false; // branch/title identity only (never body)
      return repoQualifies(p);
    });
    if (!pr) continue; // no OWN open PR -> either merged or a non-code done task -> leave it
    // GUARD (GitHub issue #76 / PANT-4 thrash): a stray still-open PR that merely
    // identity-matches the story (a stale retry, an old draft, anything else
    // referencing the same ticket id/key) must not out-rank a REAL merged PR for the
    // same story in the same repo. Without this, detectVerifiedDone advances the story
    // to done off the merged PR while detectFalseDone immediately demotes it again off
    // the unrelated open one, and the two detectors thrash done<->in_review forever.
    // A merged identity-matching PR means the story is genuinely done -> skip the demotion.
    // PANT-656: an open-only `openPrs` never holds merged PRs, so merged ones must come in
    // via `mergedPrs`; `openPrs` is still searched in case the caller passed a mixed-state list.
    const mergedPr = [...(mergedPrs || []), ...(openPrs || [])].find((p) => {
      if (!isPrMerged(p)) return false;
      if (!prIdentityMatchesStory(p, i)) return false;
      return repoQualifies(p);
    });
    if (mergedPr) continue; // a merged own PR beats a stray open one -> genuinely done, leave it
    actions.push({
      identifier: i.identifier, issueId: i.id, projectId: i.project_id,
      action: 'demote-to-in-review', prUrl: pr.url || pr.html_url || null,
    });
  }
  return actions;
}

// Pure-code state-machine: which non-terminal PARENT issues should roll up to
// `done` because every one of their children is already terminal (done/cancelled)?
// Nothing else advances a parent/epic when its last child completes — detectVerifiedDone
// only advances the leaf story that owns a merged PR. `issues` is the whole scanned
// board; a parent is any issue that at least one other issue names via parent_issue_id.
// Only fires when the parent is IN the scanned set, is not already terminal, and ALL of
// its (visible) children are terminal — so it never rolls up an epic mid-flight.
export function detectParentDone(issues, cfg = {}) {
  const byId = new Map(issues.map((i) => [i.id, i]));
  const childrenByParent = new Map();
  for (const i of issues) {
    if (!i.parent_issue_id) continue;
    if (!childrenByParent.has(i.parent_issue_id)) childrenByParent.set(i.parent_issue_id, []);
    childrenByParent.get(i.parent_issue_id).push(i);
  }
  const actions = [];
  for (const [parentId, kids] of childrenByParent) {
    const parent = byId.get(parentId);
    if (!parent) continue; // parent not in scanned set — can't judge
    if (isSmokeScratch(parent)) continue;
    if (isAgentParked(parent)) continue; // agent parked: human must close
    if (isHumanTodo(parent, cfg)) continue; // human-todo gate: never auto-close
    const pst = (parent.status || '').toLowerCase();
    // PANT-627: a seed epic must not auto-close mid-planning (more stages may still
    // be added). PANT-930 (GH #244): once the planner moves the seed to in_review it
    // has declared the plan finished, and seeds are skipped by the review lane
    // (PANT-625/737), so nothing else would ever close it. Roll that one up.
    if (isSeed(parent, issues, cfg) && pst !== ISSUE_STATUS.IN_REVIEW) continue;
    if (isTerminalIssueStatus(pst)) continue; // already closed
    if (!kids.length) continue;
    const allDone = kids.every((k) => isTerminalIssueStatus((k.status || '').toLowerCase()));
    if (allDone) actions.push({ identifier: parent.identifier, issueId: parent.id, projectId: parent.project_id, action: 'advance-parent-done' });
  }
  return actions;
}

// DEFAULT_SQUAD_RULES/reviewSquadPlan/squadPlanSummary now live in
// ./review-squad.mjs — imported + re-exported above (t011 decomposition).

// ============================================================================
// CASCADE RE-DISPATCH — completion -> enqueue now-unblocked dependents (2026-08-01).
// ----------------------------------------------------------------------------
// THE self-draining fix (cascade gap). When a story reaches `done`, its
// dependents whose full dependency graph is NOW satisfied must be ENQUEUED so
// they actually build. Historically nothing did this end-to-end: detectUnblocks
// flipped a blocked dependent to `todo`+unassign and then RELIED on
// selectAssignments to pick it out of a throttled, board-deep FIFO — and because
// assignee-mutation alone does not reliably enqueue a run (the dispatch
// dead-zone), a dependency chain only advanced when a human ran
// `multica issue rerun`. This pass closes that: it finds the genuine dependents
// of what has completed and hands the router a targeted, idempotent enqueue action.

// Resolve a dependency SLUG to the exact sibling story it names — UNAMBIGUOUSLY.
// Order:
//   1. exact match on the sibling's declared `id:` slug (descStoryId) — the
//      "p1-<name>" convention, where the full slug IS the identity; else
//   2. the short epic-scoped key (storyKey === slugKey) ONLY when that key
//      resolves to EXACTLY ONE sibling. This is the false-unblock guard: the "p1"
//      short key is shared by every p1-* sibling (slugKey collapses them all to
//      "p1"), so a non-unique short-key match is REJECTED rather than resolved to
//      an arbitrary sibling — a story is never treated as satisfied against the
//      wrong dependency. Returns the sibling issue, or null when unresolved.
export function resolveDepSibling(slug, siblings = []) {
  const slugLower = String(slug || '').toLowerCase();
  if (!slugLower) return null;
  const byId = siblings.find((s) => descStoryId(s) === slugLower);
  if (byId) return byId;
  const k = slugKey(slug);
  if (!k) return null;
  const matches = siblings.filter((s) => storyKey(s) === k);
  return matches.length === 1 ? matches[0] : null; // unique short key only
}

// Does this story declare a dependency on ANY of the given completed story ids?
// Resolves metadata ticket-id deps, description slug deps (via resolveDepSibling,
// so an ambiguous short key never mis-attributes a dependency) and identifier deps.
export function dependsOnAny(issue, completedIds, allIssues = []) {
  if (!completedIds || completedIds.size === 0) return false;
  for (const id of resolvedDepIds(issue, allIssues)) {
    if (completedIds.has(id)) return true;
  }
  return false;
}

// Pure-code cascade selector. `completedIds`: Set of issue ids in a terminal-done
// state (the router passes the board's done/cancelled ids, because a story usually
// reaches `done` via an agent setting status directly, not via the router's
// merged-PR gate — a purely event-based trigger would miss most completions).
// Returns the dependents to ENQUEUE now — each is:
//   - status todo or blocked (never in_progress/in_review/done -> no double-dispatch),
//   - declares a dep on one of the completed stories (dependsOnAny) -> only the
//     genuine dependents of what completed, not every satisfied todo on the board,
//   - has its FULL declared graph satisfied (allDepsSatisfied — the genuine
//     metadata+slug gate, so a still-unmet sibling dep blocks it), and
//   - lives in a dispatch-aligned project (cfg.PROJECT_IDS) -> never fire into an
//     unaligned/unagented project.
// The caller completes idempotency (skip a candidate with an active run or an
// existing PR) and applies a per-cycle cap, so a wide board never mass-fires.
export function detectCascadeDispatch(issues, completedIds, statusById, cfg = {}) {
  if (!completedIds || completedIds.size === 0) return [];
  const aligned = new Set((cfg && cfg.PROJECT_IDS) || []);
  const actions = [];
  for (const i of issues) {
    const st = (i.status || '').toLowerCase();
    if (st !== ISSUE_STATUS.TODO && st !== ISSUE_STATUS.BLOCKED) continue;
    // Already assigned+queued: the cascade path would re-route it via
    // chooseAgentForProject and reassign it to whichever lane agent has room.
    // Kept over main's PANT-662 removal (sync/main-into-dev); an idle assigned
    // todo is recovered by detectAssignedIdle instead, on its CURRENT assignee.
    if (i.assignee_id && st === ISSUE_STATUS.TODO) continue;
    if (isAgentParked(i)) continue; // parked for a human — never cascade-redispatch
    if (isSmokeScratch(i)) continue;
    if (aligned.size && !aligned.has(i.project_id)) continue;
    if (isHumanTodo(i, cfg)) continue;
    if (isSeedByLabel(i, cfg)) continue; // seeds belong to the planning lane — never cascade to build
    if (isChildRouted(i, cfg)) continue; // t016: handed down to a child board, never built here
    if (!hasDeclaredDeps(i)) continue;
    if (!dependsOnAny(i, completedIds, issues)) continue;
    if (!allDepsSatisfied(i, statusById, issues)) continue;
    actions.push({ identifier: i.identifier, issueId: i.id, projectId: i.project_id, status: st, action: 'cascade-enqueue' });
  }
  return actions;
}

// Pure-code state-machine: advance changes_requested issues back to todo so a
// build lane can iterate on the reviewer's feedback. The review lane sets this
// status as the formal "send back" signal; the router owns the transition to
// todo + unassign (the router must never rely solely on agent free-text for a
// status mutation the state machine should handle).
export function detectChangesRequested(changesRequestedIssues, cfg = {}, _allIssues = []) {
  const actions = [];
  for (const i of changesRequestedIssues) {
    if (isSmokeScratch(i)) continue;
    if (isAgentParked(i)) continue;
    if (isHumanTodo(i, cfg)) continue;
    if (isSeedByLabel(i, cfg)) continue; // never override a human changes_requested on a labeled planning seed
    actions.push({ identifier: i.identifier, issueId: i.id, projectId: i.project_id, action: 'changeback-to-todo' });
  }
  return actions;
}


// PANT-844: true when an issue is waiting on a human decision — labelled
// `needs-decision`, or carrying that status (custom workflows surface it via
// status / status_name). Only a human answer can move these forward, so
// re-running the assignee just burns a session that re-reports "nothing changed".
export function isAwaitingDecision(issue = {}) {
  const labels = (issue.labels || []).map((l) => (typeof l === 'string' ? l : l?.name || '').toLowerCase());
  if (labels.includes(NEEDS_DECISION)) return true;
  return [issue.status, issue.status_name].some((v) => normStatus(v) === NEEDS_DECISION);
}

// ---- PAN-7492 self-heal: recover assigned-but-idle stories ----

// PANT-1603: an agent archived in Multica (withAgentRoster) is not router-managed
// any more, so a todo still assigned to it is unassigned and re-routed (PANT-684).
export function agentIdSet(agents = {}) {
  return new Set(Object.values(agents).filter((a) => a && !a.archived).map((a) => a.id).filter(Boolean));
}

// Timestamp -> epoch ms; missing/unparseable values become 0 so they never win a max().
function toMs(ts) {
  const ms = ts ? new Date(ts).getTime() : 0;
  return Number.isFinite(ms) ? ms : 0;
}

// Detect assigned `todo` issues that should have dispatched already but are
// still idle. An idle one holds no slot (computeQueuedHeld counts only a todo
// with a live run, by this same hasActiveRun test), so recovery is a separate
// bounded pass instead of part of route selection.
export function detectAssignedIdle(todoIssues, runsByIssue, cfg, knownAgentIds = agentIdSet(cfg.AGENTS), now = Date.now(), _allIssues = []) {
  const staleMs = cfg.CAPS.assignedIdleStaleMs ?? cfg.CAPS.zombieStaleMs;
  // PANT-1154 / auriga#261: a run still waiting in the queue is behind a
  // saturated runtime, not hung. Rerunning it cancels it (Multica's rerun is
  // destructive) and sends the ticket to the back of the line, so it never
  // reaches the front. Unbounded by default; set the cap to bound queue wait.
  const queuedStaleMs = cfg.CAPS.assignedIdleQueuedStaleMs ?? Infinity;
  // PANT-736: review-lane agents on todo (not in_review) tickets must be unassigned,
  // not re-dispatched — re-running the reviewer on a non-in_review ticket causes a
  // tight loop that starves the review queue (confirmed live: 7 reruns in 1 hour).
  const reviewLaneIds = new Set(
    (cfg.REVIEW_LANE || []).map((n) => cfg.AGENTS[n] && cfg.AGENTS[n].id).filter(Boolean)
  );
  const actions = [];
  for (const i of todoIssues) {
    if (hasUnfinishedNativeBlockers(i)) continue;
    if (!isPlainTodo(i)) continue; // PANT-844: never backlog / blocked / custom non-todo columns
    if (!i.assignee_id || !knownAgentIds.has(i.assignee_id)) continue;
    if (isSmokeScratch(i)) continue;
    if (isAgentParked(i)) continue;
    if (isHumanTodo(i, cfg)) continue;
    if (isAwaitingDecision(i)) continue; // PANT-844: waits on a human answer, not a rerun
    // PANT-643: do NOT guard seeds here — detectAssignedIdle calls rerunIssue (re-enqueues the
    // CURRENT assignment, never re-routes to a build lane), so a seed assigned to minerva-dev
    // must be recovered just like any other assigned-idle issue.

    // PANT-440: idle age is measured from the LATER of issue creation and the
    // last run start — explicitly NOT i.updated_at. Any write (a comment, a
    // label, the router's own side-effects) advances updated_at, so using it
    // let a genuine dead-zone reset its stale timer forever. updated_at is only
    // a fallback for records that carry no created_at.
    const runs = runsByIssue[i.identifier] || [];

    // PANT-1278: a send-back (review-closer's changes-requested / not-mergeable /
    // gate-refused paths in core-api) reassigns the ORIGINAL builder directly,
    // bypassing routing, so a ticket lands on a lane Heimdall reports unavailable
    // (live: codex `degraded`, every FFE send-back back on flayr-build-codex) and
    // stalls there: selectAssignments skips it as a non-router assignment and the
    // rerun below is gated off. Once no run is active, unassign it at once (no
    // stale wait) so the build pass re-routes it within its configured list, or
    // holds it with `no_available_lane`. An active run is never touched.
    // PANT-1445: also when Auriga itself saw the lane hit its limit (`auriga:`), so a
    // ticket whose run just failed on a limit moves to the next agent in its list
    // instead of waiting out the reset on the limited account.
    const assignee = Object.values(cfg.AGENTS).find((a) => a && a.id === i.assignee_id);
    if (laneUnavailable(assignee)) {
      if (!hasActiveRun(runs, now, staleMs, queuedStaleMs)) {
        actions.push({
          identifier: i.identifier,
          issueId: i.id,
          assigneeId: i.assignee_id,
          projectId: i.project_id,
          lane: cfg.PROJECT_NAMES?.[i.project_id] || i.project_id,
          action: 'unassign',
          reason: 'assignee-lane-unavailable',
          availabilityReason: assignee.availabilityReason,
        });
      }
      continue;
    }

    const baseTime = Math.max(
      toMs(i.created_at || i.updated_at),
      ...runs.map((r) => toMs(r.created_at || r.dispatched_at || r.started_at)),
    );
    const idleAgeMs = baseTime > 0 ? now - baseTime : Infinity;
    if (idleAgeMs < staleMs) continue;

    if (hasActiveRun(runs, now, staleMs, queuedStaleMs)) continue;

    if (reviewLaneIds.has(i.assignee_id)) {
      actions.push({
        identifier: i.identifier,
        issueId: i.id,
        assigneeId: i.assignee_id,
        projectId: i.project_id,
        lane: cfg.PROJECT_NAMES[i.project_id] || i.project_id,
        idleAgeMs,
        action: 'unassign',
        reason: 'review-lane-on-todo',
      });
      continue;
    }

    // PANT-436: a hive story on a non-hive-capable lane (codex/opencode) can't
    // run /hive:execute — rerunning it just burns a slot. Unassign so fresh
    // routing sends it to the hive lane (detectZombies only sees in_progress,
    // so a plain skip would leave it stuck in todo).
    if (isHiveStory(i) && !isHiveCapableAssignee(i.assignee_id, cfg)) {
      actions.push({
        identifier: i.identifier,
        issueId: i.id,
        assigneeId: i.assignee_id,
        projectId: i.project_id,
        lane: cfg.PROJECT_NAMES[i.project_id] || i.project_id,
        idleAgeMs,
        action: 'unassign',
        reason: 'hive-on-noncapable-lane',
      });
      continue;
    }

    // PANT-1459 (pantheon-v2#598): the assignee already declined this ticket, or
    // its last N runs delivered nothing. Re-running it only repeats the decline
    // (live: FFE-880, 35 reruns in 24 h, each "Routed to me again. Nothing has
    // changed"). Unassign it and park it for a human instead (see the router).
    const giveUp = assignedIdleGiveUp(i, runs, cfg, now);
    if (giveUp) {
      actions.push({
        identifier: i.identifier,
        issueId: i.id,
        assigneeId: i.assignee_id,
        projectId: i.project_id,
        lane: cfg.PROJECT_NAMES?.[i.project_id] || i.project_id,
        idleAgeMs,
        action: 'unassign',
        reason: giveUp.reason,
        park: true,
        noProgressRuns: giveUp.runs,
      });
      continue;
    }

    // PANT-1155 / auriga#263: a provider limit fails the run in ~1s, so the
    // ticket is idle again at once and re-qualified every stale boundary
    // (live: 71 session-limit failures in 2h). Wait out the reset, as
    // detectZombies and the review paths already do.
    if (runQuotaHold(runs, now, cfg, cfg.CAPS.redispatchCooldownMs)) continue;

    const lr = latestRun(runs);
    const classified = lr ? classifyRun(lr, now) : null;
    actions.push({
      identifier: i.identifier,
      issueId: i.id,
      assigneeId: i.assignee_id,
      projectId: i.project_id,
      lane: cfg.PROJECT_NAMES[i.project_id] || i.project_id,
      idleAgeMs,
      action: 'start',
      reason: !lr ? 'assigned-todo-no-runs' : (classified.failed ? 'assigned-todo-last-run-failed' : 'assigned-todo-stale'),
    });
  }
  return actions;
}

// Detect `todo` issues assigned to an agent that is no longer in cfg.AGENTS
// (archived or removed agent). These slip through every dispatch pass:
//   - selectAssignments: has an assignee that is not router-managed → skipped
//   - detectZombies: status is todo, not in_progress → skipped
//   - detectAssignedIdle: knownAgentIds.has(i.assignee_id) is false → skipped
// The only fix is to unassign them so they re-enter the normal candidate pool
// as fresh, unassigned todos for selectAssignments to route next cycle.
// (PANT-684)
export function detectArchivedAssignments(todoIssues, cfg, knownAgentIds = agentIdSet(cfg.AGENTS)) {
  const actions = [];
  for (const i of todoIssues) {
    // PANT-1173 (auriga#246): a backlog-parked ticket is never routed, so unassigning
    // it to "re-enter the candidate pool" only rewrites a ticket a human parked.
    if (!isPlainTodo(i)) continue;
    if (!i.assignee_id || knownAgentIds.has(i.assignee_id)) continue;
    if (isSmokeScratch(i)) continue;
    if (isAgentParked(i)) continue;
    if (isHumanTodo(i, cfg)) continue;
    actions.push({
      identifier: i.identifier,
      issueId: i.id,
      assigneeId: i.assignee_id,
      projectId: i.project_id,
      lane: cfg.PROJECT_NAMES?.[i.project_id] || i.project_id,
      action: 'unassign',
      reason: 'archived-agent',
    });
  }
  return actions;
}

// Select this cycle's assigned-idle recoveries — oldest-idle-first, bounded by
// the SAME capacity math as fresh routing (per-agent maxInflight, per-runtime
// cap, blocked/rate-limited runtimes) instead of a flat 1-per-agent throttle.
export function limitAssignedIdleRecoveries(actions, cfg, opts = {}) {
  const maxTotal = opts.maxTotal ?? cfg.CAPS.assignedIdlePerCycle ?? cfg.CAPS.perCycleTotal;
  const maxPerAgent = opts.maxPerAgent ?? cfg.CAPS.perCyclePerAgent ?? Infinity;
  const agents = opts.agents || cfg.AGENTS;
  const agentNameById = opts.agentNameById || Object.fromEntries(
    Object.entries(agents).map(([name, a]) => [a.id, name])
  );
  const blockedRuntimes = opts.blockedRuntimes || new Set();
  const inflight = opts.inflight || {};
  const runtimeCap = opts.runtimeCap || cfg.RUNTIME_CAP || {};
  const runtimeInflight = opts.runtimeInflight || computeRuntimeInflight(inflight, agents);
  const projected = { perAgent: {}, perRuntime: {}, perAgentCycle: { ...opts.priorAgentCycleAssigns } };

  const selected = [];
  const skipped = [];
  for (const action of [...actions].sort((a, b) => b.idleAgeMs - a.idleAgeMs)) {
    const name = agentNameById[action.assigneeId];
    const agent = name && agents[name];
    if (!agent) { skipped.push({ ...action, skipReason: 'unknown-agent' }); continue; }
    if (agent.available === false) {
      skipped.push({ ...action, agent: name, runtime: agent.runtime, runtimeId: agent.runtimeId, skipReason: 'runtime-offline' });
      continue;
    }
    if (selected.length >= maxTotal) { skipped.push({ ...action, agent: name, skipReason: 'per-cycle-cap' }); continue; }
    if (blockedRuntimes.has(agent.runtime)) {
      skipped.push({ ...action, agent: name, runtime: agent.runtime, skipReason: 'rate-limited' });
      continue;
    }
    if (!agentHasCapacity(name, agents, runtimeCap, inflight, runtimeInflight, projected)) {
      skipped.push({ ...action, agent: name, runtime: agent.runtime, skipReason: 'at-capacity' });
      continue;
    }
    if ((projected.perAgentCycle[name] || 0) >= maxPerAgent) {
      skipped.push({ ...action, agent: name, runtime: agent.runtime, skipReason: 'per-cycle-per-agent-cap' });
      continue;
    }
    projected.perAgent[name] = (projected.perAgent[name] || 0) + 1;
    projected.perRuntime[agent.runtime] = (projected.perRuntime[agent.runtime] || 0) + 1;
    projected.perAgentCycle[name] = (projected.perAgentCycle[name] || 0) + 1;
    selected.push({ ...action, agent: name, runtime: agent.runtime });
  }
  return { selected, skipped };
}
