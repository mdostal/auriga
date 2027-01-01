// PANT-1794 (PANT-1754, Infinitary patterns): three task rigor levels.
// Pure module: no I/O, no clock reads. Resolves a task's rigor from its
// explicit setting, then the repository default, then Default.
//
// Levels:
//   quick    — smallest relevant verification, record the result.
//   default  — relevant tests + before/after evidence for changed views.
//   careful  — default + independent grill review before handoff.
//
// Required repository checks, approval rules and merge policy apply at
// every level — rigor scales the *extra* verification, never the floor.

export const RIGOR_LEVELS = Object.freeze(['quick', 'default', 'careful']);
export const DEFAULT_RIGOR = 'default';

// Issue metadata key for the resolved rigor level.
export const RIGOR_METADATA_KEY = 'rigor';

// Issue metadata key recording why the rigor was set/changed.
export const RIGOR_REASON_METADATA_KEY = 'rigor_reason';

// Description line pattern: `rigor: quick` / `rigor: careful` etc.
const RIGOR_LINE_RE = /^\s*rigor:\s*(quick|default|careful)\s*$/im;

// Label pattern: `rigor:quick`, `rigor:careful`, etc.
const RIGOR_LABEL_RE = /^rigor:\s*(quick|default|careful)$/i;

function normalizeLevel(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim().toLowerCase();
  return RIGOR_LEVELS.includes(s) ? s : null;
}

// Extract the explicit rigor from an issue's description (`rigor: <level>` line)
// or labels (`rigor:<level>`). Returns null when no explicit setting exists.
export function explicitRigor(issue = {}) {
  if (!issue || typeof issue !== 'object') return null;
  // Metadata takes highest precedence (set by Minerva or a human via the API).
  const meta = normalizeLevel(issue.metadata?.[RIGOR_METADATA_KEY]);
  if (meta) return meta;

  // Description line.
  const desc = issue.description || '';
  const m = RIGOR_LINE_RE.exec(desc);
  if (m) return m[1].toLowerCase();

  // Labels.
  for (const l of Array.isArray(issue.labels) ? issue.labels : []) {
    const name = typeof l === 'string' ? l : (l && l.name) || '';
    const lm = RIGOR_LABEL_RE.exec(name.trim());
    if (lm) return lm[1].toLowerCase();
  }

  return null;
}

// Resolve the repository-default rigor from config. cfg.RIGOR_DEFAULTS maps
// project_id -> level. Returns null when no default is configured.
export function repoDefaultRigor(issue = {}, cfg = {}) {
  if (!cfg || typeof cfg !== 'object') return null;
  const defaults = cfg.RIGOR_DEFAULTS;
  if (!defaults || !issue.project_id) return null;
  return normalizeLevel(defaults[issue.project_id]);
}

// Resolve a task's rigor level.
// Precedence: explicit task setting → repository default → 'default'.
// Returns { level, source, reason } where source is one of:
//   'explicit'  — the task itself declared a rigor (metadata, description, label)
//   'repo'      — the repository/project default applied
//   'fallback'  — no explicit or repo setting; Default fallback
export function resolveRigor(issue = {}, cfg = {}) {
  const explicit = explicitRigor(issue);
  if (explicit) {
    return { level: explicit, source: 'explicit', reason: `task declares rigor: ${explicit}` };
  }

  const repo = repoDefaultRigor(issue, cfg);
  if (repo) {
    return { level: repo, source: 'repo', reason: `repository default: ${repo}` };
  }

  return { level: DEFAULT_RIGOR, source: 'fallback', reason: 'no explicit or repo setting; Default fallback' };
}

// Metadata to stamp on an issue when rigor is resolved at intake.
// Returns an object suitable for setIssueMetadata.
export function rigorMetadata(resolved) {
  return {
    [RIGOR_METADATA_KEY]: resolved.level,
    [RIGOR_REASON_METADATA_KEY]: resolved.reason,
  };
}

// Does this rigor level require an independent review before handoff?
export function requiresIndependentReview(level) {
  return level === 'careful';
}

// Does this rigor level require before/after evidence for changed views?
export function requiresChangedViewEvidence(level) {
  return level === 'default' || level === 'careful';
}

// Does this rigor level require running relevant tests?
// Quick runs the smallest relevant verification; Default and Careful run full tests.
export function requiresFullTests(level) {
  return level === 'default' || level === 'careful';
}

// One-line human summary for logging / ticket comments.
export function rigorSummary(resolved) {
  return `rigor[${resolved.level}] (${resolved.source}): ${resolved.reason}`;
}
