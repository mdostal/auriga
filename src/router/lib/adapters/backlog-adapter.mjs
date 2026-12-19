// BacklogAdapter — the read/write contract for whatever system tracks and
// stores work items (issues/stories/tickets). This file defines ONLY the
// shape, via a JSDoc @typedef; it has no runtime code and is never imported
// for its exports. Concrete implementations are plain factory-function
// modules (createXBacklogAdapter(cfg)) returning a frozen object literal —
// never an ES6 class (this codebase has zero `class` declarations anywhere).
// See stub/backlog.mjs for the reference in-memory implementation.
//
// This is one half of Auriga's two-adapter model — see ./README.md for the
// full rationale and the no-pre-emptive-integrations rule that governs both
// adapters. It must stay backlog-system-agnostic: no method here may name or
// assume a specific vendor (Multica, GitHub, Linear, Jira, ...) or a
// vendor-specific field shape.
//
// Every method is SYNCHRONOUS (returns its plain result directly, never a
// Promise) — that is the CONTRACT this story defines. auriga-router.mjs's
// cycle() (the pre-existing, unmodified consumer) calls its injected `mca`
// dependency synchronously and never `await`s it, because today's real
// implementation (lib/multica.mjs, backed by execFileSync) is genuinely
// synchronous — see that file's own doc comment on cycle(). Matching that
// call convention here means a future cutover of cycle() onto this adapter
// is a mechanical rename, not a control-flow refactor. See ./README.md for
// the fuller rationale.
//
// "id" / "identifier" below always means the issue's human-readable public
// identifier (e.g. "PAN-1234"), matching the convention every existing
// mca-shaped call site already uses (see test/support/mock-mca.mjs) — never
// an internal/opaque database id.

/**
 * @typedef {Object} BacklogAdapter
 *
 * @property {(projectId: string) => object[]} listIssues
 *   All issues (whatever the backlog calls a work item) in one project.
 *
 * @property {() => string[]} listAllProjectIds
 *   Every project id the backlog knows about — used for the board-wide scan
 *   the STATUS passes need (unblock, parent-rollup, false-done,
 *   run-completion, verified-done all look board-wide, not just at the
 *   dispatch-aligned project set).
 *
 * @property {(id: string) => object[]} getIssueRuns
 *   The dispatch/execution history for one issue (agent runs, builds,
 *   whatever the runner calls an attempt) — used to classify
 *   active/done/failed/stale (see lib/core.mjs's classifyRun).
 *
 * @property {(id: string) => object[]} getIssuePullRequests
 *   Pull/merge requests linked to one issue — used to verify a run's success
 *   claim against a REAL merge (see lib/core.mjs's detectVerifiedDone);
 *   run status alone is never trusted as "done".
 *
 * @property {(id: string, status: string) => void} setIssueStatus
 *   Move an issue to a new status (todo/in_progress/in_review/done/blocked/
 *   cancelled/...).
 *
 * @property {(id: string, body: string) => void} commentOnIssue
 *   Post a comment onto an issue (e.g. the review-squad plan — see
 *   lib/core.mjs's squadPlanSummary). Every comment wakes the assignee on
 *   Multica, so router notices go to metadata/logs instead (PANT-1457).
 *
 * @property {(id: string) => Array<{body?: string, content?: string}>} [listIssueComments]
 *   Optional (PANT-1457). The issue's comments, read by the review gate to find
 *   a PR url posted on the ticket when the PR linkage is empty. Best-effort: [].
 *
 * @property {() => object[] | null} [listRunners]
 *   Optional (PANT-2963). pantheon-v2's runner registry (GET
 *   /api/runners/registry): every runner's capability descriptor, which the
 *   router attaches to the cycle cfg (lib/runner-registry.mjs). null when it
 *   can't be read; the router then keeps its hard-coded seed/planning routing.
 *
 * @property {(ticket: {title: string, description?: string, project?: string, status?: string, labels?: string[], metadata?: object, parent?: string}) => object} createIssue
 *   Create a NEW issue (t015 — orchestrator hand-up). Every other method
 *   above acts on an EXISTING issue; this is the one genuinely new write
 *   capability. `title` is the only required field (matches every real
 *   backend's own validation). Returns the created issue in this adapter's
 *   normal read-shape (same fields listIssues/getIssueRuns callers already
 *   expect). An implementation MAY target a board other than the one its
 *   other methods read/write (see pantheon-v2-l2's cfg.baseUrl/cfg.project —
 *   a second adapter instance pointed at a parent board's config is how
 *   cross-board hand-up works, not a new adapter type).
 *
 * @property {(id: string, metadataObj: Record<string, unknown>) => void} setIssueMetadata
 *   Merge key-value pairs into an existing issue's metadata (PAN-8245 —
 *   idempotent re-routing fingerprint). The implementation MUST merge rather
 *   than replace — existing metadata keys not present in `metadataObj` must
 *   be preserved. Best-effort: implementations should degrade gracefully
 *   (return null on failure) so a metadata write never aborts a dispatch.
 */

export {};
