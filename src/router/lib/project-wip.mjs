// PANT-3987: per-project in-flight (WIP) limit.
//
// The other caps (per-agent maxInflight, per-runtime RUNTIME_CAP, the per-cycle
// CAPS) are all global: nothing stopped one project's tickets from taking every
// slot. The GitHub intake (pantheon-v2, PANT-3985) limits how many tickets it
// queues per project, but tickets filed by hand or by other tools could still
// flood one project. This cap is checked at dispatch time, so it holds whoever
// filed the ticket.
//
// cfg.PROJECT_WIP_LIMIT: { [projectId]: n }. A project with no entry is
// unlimited (the default). 0 means "dispatch nothing new into this project".
// Sources: projects.json `wip_limit` per project, an AURIGA_CONFIG
// PROJECT_WIP_LIMIT, or a tenant config's PROJECT_WIP_LIMIT served by
// pantheon-v2's GET /api/tenants/auriga-configs (fed from `intake.wip_limit`).
//
// In flight = in_progress (incl. running) + in_review + agent-assigned todo per Multica
// project. A parent with any open child is not counted: it waits on its
// children (they are the work, and they count themselves), same rule as
// computeInflight.
//
// The cap only removes candidates. Load and disk holds run after it in the
// router (dispatchEligible / blockedByDisk) and still stop dispatch on their own.

import { isPlainTodo, ISSUE_STATUS, ISSUE_STATUS_ALT_SPELLINGS, isTerminalIssueStatus } from './issue-status.mjs';

export const PROJECT_WIP_SKIP_REASON = 'project_wip_limit';

const IN_FLIGHT_STATUSES = new Set([
  ISSUE_STATUS.IN_PROGRESS, ISSUE_STATUS_ALT_SPELLINGS.IN_PROGRESS_SPACED, ISSUE_STATUS.RUNNING,
  ISSUE_STATUS.IN_REVIEW,
]);

// The configured limit for a project, or null when unlimited. Anything that is
// not a finite number >= 0 (missing, null, '', negative, NaN) means unlimited,
// so a malformed entry can never freeze a project.
export function projectWipLimit(projectId, cfg = {}) {
  const raw = (cfg.PROJECT_WIP_LIMIT || {})[projectId];
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.floor(n);
}

// { [projectId]: in-flight count } over the scanned board.
export function computeProjectInflight(issues = [], countedIds = new Set()) {
  const waitingParents = new Set();
  for (const i of issues) {
    if (i.parent_issue_id && !isTerminalIssueStatus((i.status || '').toLowerCase())) waitingParents.add(i.parent_issue_id);
  }
  const counts = {};
  for (const i of issues) {
    if (!i.project_id) continue;
    // Assignment can precede startup by several cycles. Older snapshots
    // may omit assignee_type, so exclude explicit member assignments.
    const assignedTodo = isPlainTodo(i) && i.assignee_id && i.assignee_type !== 'member';
    if (!assignedTodo && !IN_FLIGHT_STATUSES.has((i.status || '').toLowerCase())) continue;
    if (waitingParents.has(i.id)) continue;
    if (i.id) countedIds.add(i.id);
    counts[i.project_id] = (counts[i.project_id] || 0) + 1;
  }
  return counts;
}

// PROJECT_WIP_SKIP_REASON when one more dispatch would take the project past
// its limit, else null. projected: this cycle's dispatches per project so far.
export function projectWipReason(projectId, cfg, projectInflight = {}, projected = {}, alreadyCounted = false) {
  const limit = projectWipLimit(projectId, cfg);
  if (limit === null) return null;
  const now = (projectInflight[projectId] || 0) + (projected[projectId] || 0);
  // A reassignment replaces its own slot, even when the project is full.
  return now - Number(alreadyCounted) >= limit ? PROJECT_WIP_SKIP_REASON : null;
}
