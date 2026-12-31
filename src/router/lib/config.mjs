// Auriga auto-router configuration.
// Project -> agent-lane map, agent metadata, and caps. AGENTS' own ids now
// live entirely in config-substrate.mjs (see that file's header for the
// GH #79 re-verification against the correct workspace).
//
// AURIGA_CONFIG: optional path to a partial JSON override file (PANT-70). Any
// key present in the file replaces the corresponding export; absent keys keep
// their defaults. config-substrate.mjs handles substrate keys (AGENTS, lanes,
// etc.); this file handles policy keys (CAPS, HUMAN_NAMES, REVIEW_SQUAD_RULES).
//
// AGENTS/PROJECT_NAMES/PROJECT_IDS moved to ./config-substrate.mjs
// (p2-multica-backlog-adapter — the substrate/policy config split; see
// .pHive/epics/p2-adapter-interface/stories/p2-multica-backlog-adapter.yaml).
// RUNTIME_CAP/PROJECT_LANE/DEFAULT_LANE/HIVE_LANE/REVIEW_LANE moved there
// too, completing that split (p2-multica-spawn-adapter). Imported + re-exported
// here (not just re-exported) because this module still MUTATES AGENTS and
// RUNTIME_CAP below (adding the 'auriga-review' agent + its runtime-cap bucket)
// and reads PROJECT_NAMES elsewhere; re-exporting keeps every existing
// `cfg.AGENTS` / `cfg.PROJECT_NAMES` / `cfg.PROJECT_IDS` / `cfg.RUNTIME_CAP` /
// `cfg.PROJECT_LANE` / `cfg.DEFAULT_LANE` / `cfg.HIVE_LANE` / `cfg.REVIEW_LANE`
// call site (auriga-router.mjs, tests, scripts) working unchanged during the split.
import {
  AGENTS, PROJECT_NAMES, PROJECT_IDS,
  RUNTIME_CAP, PROJECT_LANE, PROJECT_ROUTE, PROJECT_WIP_LIMIT, DEFAULT_LANE, HIVE_LANE,
  RUNTIME_CAPABILITIES, REVIEW_LANE, FORMER_REVIEW_AGENT_IDS,
} from './config-substrate.mjs';
import { loadExternalConfig, warnDeprecatedConfigKeys } from './config-loader.mjs';
import { parsePriorityConfig } from './priority-order.mjs';
import { parseRouteConfig } from './classify-work.mjs';
const _ext = loadExternalConfig();
export const AGENT_LANES = _ext.AGENT_LANES ?? {};
// PANT-3357: who routes in_review tickets and changes-requested hand-backs on
// this board. 'auriga' (default): the review pass below. 'autopilot': the
// pantheon-v2 autopilot sweep (tools/autopilot) does it, with its sticky
// reviewer/builder waits and gate capacity, so the review pass dispatches
// nothing and the build pass leaves alone every todo the sweep marked with
// AUTOPILOT_ROUTED_KEY. Both routing the same board gave PANT-2847 two
// reviewer runs a second apart and sent its hand-back past its sticky builder.
export const REVIEW_ROUTING_OWNER = _ext.REVIEW_ROUTING_OWNER ?? 'auriga';
export {
  AGENTS, PROJECT_NAMES, PROJECT_IDS,
  RUNTIME_CAP, PROJECT_LANE, PROJECT_ROUTE, PROJECT_WIP_LIMIT, DEFAULT_LANE, HIVE_LANE,
  RUNTIME_CAPABILITIES, REVIEW_LANE, FORMER_REVIEW_AGENT_IDS,
};

// PANT-2964: MODEL_PREFERENCES / MODEL_FALLBACK_CHAINS (PAN-7938) were retired.
// Work-type -> model tier choice belongs to Heimdall's routing policy
// (heimdall#132); an AURIGA_CONFIG that still sets them gets a warning, not a failure.
warnDeprecatedConfigKeys(_ext);

// Known human names for the `waiting_on: <human>` priority-1 dispatch filter
// (see isHumanTodo in lib/core.mjs). Matched case-insensitively, substring OK
// (e.g. "Mathew" matches a waiting_on of "Mathew" or "waiting on Mathew").
// Add a name here when a new human-owned ticket needs to route to the human
// queue (scripts/export-human-queue.mjs) instead of an agent lane.
// PANT-1327: per-task model override and queue hold from Heimdall's route
// verdict (heimdall#142). `enabled: false` turns both off (dispatch as before).
// The hold is kept in issue metadata under these keys. See
// lib/model-override.mjs for the rules.
export const MODEL_OVERRIDE = _ext.MODEL_OVERRIDE ?? {
  enabled: true,
  holdUntilKey: 'heimdall_queue_until',
  holdReasonKey: 'heimdall_queue_reason',
};

export const HUMAN_NAMES = _ext.HUMAN_NAMES ?? ['mathew', 'dostal'];

// PANT-1459 (pantheon-v2#598): description phrases that mark a ticket as claimed
// by a founder/human. Such a ticket is a human todo (isHumanTodo): never routed,
// never re-run by assigned_idle. Same list the dragon autopilot reads as
// `founder_claim_markers` (either spelling is accepted). "claimed by <name>" for
// every HUMAN_NAMES entry always matches as well (lib/agent-decline.mjs).
export const FOUNDER_CLAIM_MARKERS = _ext.FOUNDER_CLAIM_MARKERS ?? _ext.founder_claim_markers ?? [];

// Batch / cadence caps.
export const CAPS = _ext.CAPS ?? {
  perCyclePerAgent: 2, // never mass-flip
  perCycleTotal: 5,
  // PANT-2102: no fixed cycle timer any more. Cycles run on core-api bus events
  // (lib/event-trigger.mjs), coalesced over eventDebounceMs and at most one per
  // eventMinGapMs, plus the declared safety sweep below (TIMERS).
  sweepMs: 10 * 60 * 1000, // safety sweep: a cycle this long after the last one ended (AURIGA_SWEEP_SECONDS; AURIGA_SWEEP_ENABLED=0 = off)
  eventDebounceMs: 3000, // a burst of events within this window runs one cycle
  eventMinGapMs: 10_000, // least time between two cycle starts, however many events arrive
  zombieStaleMs: 20 * 60 * 1000, // 20 min
  zombieMaxAttempts: 3, // GH #75: cap bounded zombie-recovery retries before giving up (see core.mjs detectZombies)
  verifyDelayMs: 6000, // wait after assign before checking a run started
  perCycleReview: 1, // BACK-HALF: at most one review/ship dispatch per cycle (sparing on the Claude account)
  perCycleFalseDone: 3, // STATUS TRUTH: at most N wrongly-done->in_review demotions per cycle (never a mass flip)
  perCycleCascade: 5, // CASCADE: at most N completion->dependent enqueues per cycle (bounded self-drain, never a mass fire)
  reviewFairnessMaxAttempts: 3, // GH #102: a ticket with this many+ accumulated runs is deprioritized (not starved) behind fresher in_review tickets for the lone perCycleReview slot (see core.mjs selectReviewDispatch)
  reviewMaxAttempts: 5, // PANT-262: give up on review dispatch after this many accumulated runs — parallel to zombieMaxAttempts; sets blocked + posts a comment quoting the runs' real error (PANT-1025: provider quota failures don't count)
  assignedIdleStaleMs: 10 * 60 * 1000, // PAN-7492: assigned todo older than this is re-dispatched
  assignedIdleQueuedStaleMs: Infinity, // PANT-1154 / auriga#261: a queued, never-started run is never treated as idle (rerun would cancel it and lose its queue place)
  assignedIdlePerCycle: 5, // total recoveries per cycle; per-agent count is capacity-bound (PAN-8244), not a flat 1
  assignedIdleNoProgressRuns: 3, // PANT-1459: stop re-running an assigned todo whose assignee's last N completed runs delivered no PR/push/commit; unassign + park instead (0 = off). A run that declines the ticket parks it at once.
  redispatchCooldownMs: 15 * 60 * 1000, // IDEMPOTENT DISPATCH: never cascade-re-dispatch a story whose last run finished < 15 min ago (PAN-7771)
  decisionSkipWindowCycles: 10, // PANT-816: at most one `skip` decision record per issue per N cycles (see lib/decisions.mjs)
};

// PANT-2967 (auriga#280): build-candidate ordering by priority, with aging and
// an optional per-band share. AURIGA_CONFIG keys: PRIORITY_ORDER_ENABLED
// (default true; false = the old foundations/project/number order),
// PRIORITY_AGING_INTERVAL (ms or "24h"; 0 = no aging), PRIORITY_SHARE (e.g.
// {"p0":0.6,"p1":0.25,"rest":0.15}; unset = strict priority). A bad value
// fails closed, like config-loader. See lib/priority-order.mjs.
export const PRIORITY_ORDER = (() => {
  try {
    return parsePriorityConfig(_ext);
  } catch (e) {
    process.stderr.write(`[auriga] AURIGA_CONFIG: ${e.message}\n`);
    process.exit(1);
  }
})();

// PANT-4626 (auriga#279/#282): work classification and how far Auriga obeys
// Heimdall's route verdict. AURIGA_CONFIG keys:
//   WORK_CLASS_RULES          per-class {labels, keywords, priority, pinned};
//                             a key replaces that class's default rule (see
//                             lib/classify-work.mjs DEFAULT_WORK_CLASS_RULES).
//   ROUTE_ENFORCEMENT         off | advisory (default) | enforced. Env
//                             AURIGA_ROUTE_ENFORCEMENT wins.
//                               off       today's behavior, v1 route request.
//                               advisory  today's pick; the route request
//                                         carries the v2 fields and the
//                                         decision record logs agreement.
//                               enforced  ask Heimdall before picking; route/
//                                         downgrade restrict the pick to that
//                                         lane's agents, queue skips the
//                                         ticket (premium_queued).
//   ROUTE_UNAVAILABLE_PINNED  skip | fallback (default): enforced mode, pinned
//                             work, Heimdall says no_route or can't be asked.
//                             Env AURIGA_ROUTE_UNAVAILABLE_PINNED wins.
// A bad value fails closed (exit 1), like PRIORITY_ORDER.
const _routeCfg = (() => {
  try {
    return parseRouteConfig(_ext, process.env);
  } catch (e) {
    process.stderr.write(`[auriga] AURIGA_CONFIG: ${e.message}\n`);
    process.exit(1);
  }
})();
export const WORK_CLASS_RULES = _routeCfg.WORK_CLASS_RULES;
export const ROUTE_ENFORCEMENT = _routeCfg.ROUTE_ENFORCEMENT;
export const ROUTE_UNAVAILABLE_PINNED = _routeCfg.ROUTE_UNAVAILABLE_PINNED;

// PANT-2102: the router's declared timers (the rule is that nothing polls; a
// timer that stays is listed, with its interval and its off switch, like
// pantheon-v2's park-waker in docs/TIMERS.md). docs/TIMERS.md in this repo is
// the prose register; test/event-trigger.test.mjs checks the two agree.
export const TIMERS = [
  {
    name: 'router-safety-sweep',
    where: 'src/router/lib/event-trigger.mjs createCycleScheduler (daemon loop in auriga-router.mjs)',
    intervalMs: CAPS.sweepMs,
    intervalEnv: 'AURIGA_SWEEP_SECONDS',
    offSwitch: 'AURIGA_SWEEP_ENABLED=0',
    why: 'Catches bus events lost in delivery or sent while the router was down, re-posts the core-api subscription, and drives assigned-idle recovery (assignedIdleStaleMs) on a quiet board.',
    removedBy: 'Nothing planned: webhook delivery is best effort, so some sweep stays.',
  },
];

// ============================================================================
// BACK-HALF OF THE LOOP: review / ship lane (2026-07-31)
// ----------------------------------------------------------------------------
// The front half works: a planned story builds, opens a PR, and auto-advances
// in_progress -> in_review (detectRunCompletions). But nothing then REVIEWS,
// TESTS, and MERGES that PR — so a ticket stalls at in_review forever. This lane
// closes that gap: an in_review story with an open PR is dispatched to a
// dedicated Claude+plugin-hive REVIEW agent that runs /hive:review + /hive:test
// on the PR branch, then either merges to dev + sets the story done, or comments
// the required changes + sends the story back to todo (the loop-back).
//
// The review agent MUST be on the Claude runtime (1d5e9b93) because only Claude
// agents have plugin-hive (/hive:review, /hive:test) — codex/opencode do not.
// In the router's capacity model it gets its OWN runtime bucket ('claude-review',
// same pattern as minerva-dev's 'claude-planning') so review dispatch is accounted
// separately and does not fight the build lanes for the claude RUNTIME_CAP slots.
// It is deliberately capped tight (maxInflight 1 + perCycleReview 1) because it
// physically shares the one Claude account (account usage is the real ceiling).
//
// The 'auriga-review' agent entry itself now lives in config-substrate.mjs's
// AGENTS default (moved there GH #79) — this file used to ADD it here via an
// unconditional `AGENTS['auriga-review'] = {...}` AFTER config-substrate.mjs's
// object was already built, which would silently stomp any future
// tenant-scoped AGENTS override for this one agent. Only the runtime-cap
// bucket registration is still this "policy" file's job.
//
// `??=`, not `=` (GH #248 / PANT-935): this runs AFTER config-substrate.mjs's
// `_ext.RUNTIME_CAP ?? {...}`, so an unconditional assignment silently
// reverted an operator's AURIGA_CONFIG `RUNTIME_CAP["claude-review"]` to 1.
// Only default the bucket when the external config doesn't set it.
RUNTIME_CAP['claude-review'] ??= 1;

// REVIEW_LANE/REVIEW_REPO_OWNER/REVIEW_SEARCH_REPOS themselves now live in
// ./config-substrate.mjs (imported + re-exported above) — see that file for
// their values and doc comments.

// ============================================================================
// REVIEW SQUAD RULES — scale-by-ticket-type (2026-07-31, PAN-6546).
// ----------------------------------------------------------------------------
// The EXPLICIT, INSPECTABLE rule the review lane uses to size the squad for a
// ticket. core.reviewSquadPlan(issue, cfg) reads this; the router logs the
// resulting plan and posts it onto the ticket, so what the squad will do is
// always visible up front. Edit the keyword lists / tier map here to change how
// tickets are sized — no code change needed.
//
// The four perspectives (Mathew's binding words): product (PO — does it satisfy
// the story's intent?), technical (correctness/conventions/security via
// /hive:review), qa (author + RUN tests + real build + Playwright/E2E — TRUE
// verification), ux (user-facing quality + accessibility via design-review).
//
// Sizing posture: the DEFAULT is the full four ("each and every ticket"). We
// only DROP a perspective on a CLEAR signal it is inapplicable — UX on a
// headless backend change, product+UX on a docs/chore change. Every drop is
// logged with its reason.
export const REVIEW_SQUAD_RULES = _ext.REVIEW_SQUAD_RULES ?? {
  // USER-FACING signals -> tier 'full' (product + technical + qa + ux, Playwright ON).
  ui: [
    'ui', 'ux', 'user-facing', 'frontend', 'front-end', 'page', 'screen', 'view',
    'component', 'dashboard', 'portal', 'css', 'tailwind', 'react', 'svelte', 'vue',
    'html', 'button', 'form', 'modal', 'layout', 'nav', 'menu', 'visual', 'design',
    'accessibility', 'a11y', 'responsive', 'animation', 'theme', 'styling', 'playwright',
  ],
  // HEADLESS backend signals -> tier 'backend' (product + technical + qa, NO ux).
  backend: [
    'api', 'endpoint', 'route', 'server', 'service', 'daemon', 'worker', 'schema',
    'model', 'database', 'migration', 'sql', 'query', 'integration', 'pipeline',
    'router', 'dispatch', 'auth', 'token', 'webhook', 'cron', 'queue', 'cli', 'sdk',
  ],
  // DOCS / CHORE / CONFIG signals -> tier 'light' (technical + qa-smoke only).
  light: [
    'docs', 'documentation', 'readme', 'comment', 'typo', 'rename', 'chore',
    'bump', 'version bump', 'lint', 'formatting', 'format', 'whitespace',
    'config', 'gitignore', 'license', 'changelog',
  ],
  // tier -> which perspectives run + whether QA must drive a real browser (Playwright).
  tiers: {
    full:     { product: true,  technical: true, qa: true, ux: true,  playwright: true },
    backend:  { product: true,  technical: true, qa: true, ux: false, playwright: false },
    light:    { product: false, technical: true, qa: true, ux: false, playwright: false },
    standard: { product: true,  technical: true, qa: true, ux: true,  playwright: true },
  },
};

// ============================================================================
// TASK RIGOR LEVELS (PANT-1794 / PANT-1754, Infinitary patterns).
// ----------------------------------------------------------------------------
// Per-project default rigor. Keyed by project_id. When a task has no explicit
// rigor setting (metadata, description line, or label), the repository default
// applies; when no repository default exists either, the global fallback is
// 'default'. See lib/rigor.mjs for the resolution logic.
//
// Levels:
//   quick    — smallest relevant verification, record the result.
//   default  — relevant tests + before/after evidence for changed views.
//   careful  — default + independent grill review before handoff.
//
// Required repository checks, approval rules and merge policy apply at every
// level — rigor scales the *extra* verification, never the floor.
export const RIGOR_DEFAULTS = _ext.RIGOR_DEFAULTS ?? {};
