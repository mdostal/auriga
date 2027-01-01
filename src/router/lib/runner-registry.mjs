// Runner registry (PANT-2963): pantheon-v2 publishes the runners Auriga routes
// tickets to as data (GET /api/runners/registry, contracts/l1/runner-registry.ts
// in pantheon-v2, sourced from pantheon.gods.yaml's `runners:`). The
// pantheon-v2-l2 backlog adapter reads it once a cycle (listRunners), the router
// attaches it to the cycle cfg (withRunnerRegistry), and core.mjs resolves the
// planning agent and label-claimed runners from it here. Pure: no I/O.
//
// Selection mirrors the contract exactly: a runner matches when the ticket has
// every `labels_all` label, at least one `labels_any` label (when any are
// listed) and no `labels_none` label; highest `priority` wins, then declaration
// order. Nothing here names a runner. The one piece of meaning Auriga attaches
// is the `seed` ticket kind: a runner whose `ticket_kinds` include it is the
// planning runner, and the tickets it matches are seeds.
//
// No registry (core-api unreachable, adapter without listRunners, empty list)
// leaves cfg.RUNNERS unset and every helper falls back to the hard-coded
// behaviour below, so routing never depends on core-api being up.

// The planning lane every seed routes to when the registry has no seed runner (PAN-6646).
export const PLANNING_AGENT = 'minerva-dev';
// Explicit seed labels when the registry has no seed runner.
export const FALLBACK_SEED_LABELS = ['idea', 'needs-plan', 'consus-idea'];
// Escape hatch Minerva applies when it declines a ticket (PANT-79). Always wins,
// registry or not, because it also has to switch off the childless heuristic.
export const NOT_A_SEED_LABEL = 'not-a-seed';
export const SEED_KIND = 'seed';

// `multica issue list`/`get` return labels as objects ({ id, name, ... }); tests
// use plain strings. Normalize to names.
export function labelNames(issue) {
  return ((issue && issue.labels) || []).map((l) => (typeof l === 'string' ? l : l && l.name)).filter(Boolean);
}

function strings(v) {
  return Array.isArray(v) ? v.filter((s) => typeof s === 'string' && s) : [];
}

// Keep only descriptors Auriga can act on: an id, an agent, and a match that
// requires at least one label (the contract rejects match-everything runners).
function normalizeRunner(r) {
  if (!r || typeof r !== 'object' || typeof r.id !== 'string' || !r.id) return null;
  if (typeof r.agent !== 'string' || !r.agent) return null;
  const m = r.match || {};
  const match = { labels_all: strings(m.labels_all), labels_any: strings(m.labels_any), labels_none: strings(m.labels_none) };
  if (!match.labels_all.length && !match.labels_any.length) return null;
  return {
    id: r.id,
    agent: r.agent,
    ticket_kinds: strings(r.ticket_kinds),
    capabilities: strings(r.capabilities),
    priority: Number.isInteger(r.priority) ? r.priority : 0,
    match,
  };
}

// The cycle cfg with the registry attached as cfg.RUNNERS. A null/empty/unusable
// read returns cfg unchanged: a core-api hiccup never changes routing.
export function withRunnerRegistry(cfg, runners) {
  if (!Array.isArray(runners)) return cfg;
  const usable = runners.map(normalizeRunner).filter(Boolean);
  if (!usable.length) return cfg;
  return { ...cfg, RUNNERS: usable };
}

function registryOf(cfg) {
  return cfg && Array.isArray(cfg.RUNNERS) && cfg.RUNNERS.length ? cfg.RUNNERS : null;
}

export function matchesTicket(match, labels) {
  const set = new Set(labels);
  if (!match.labels_all.every((l) => set.has(l))) return false;
  if (match.labels_any.length > 0 && !match.labels_any.some((l) => set.has(l))) return false;
  return !match.labels_none.some((l) => set.has(l));
}

// Every runner, or every runner matching `keep`, best first.
function rank(runners, keep = () => true) {
  return runners
    .map((runner, order) => ({ runner, order }))
    .filter(({ runner }) => keep(runner))
    .sort((a, b) => b.runner.priority - a.runner.priority || a.order - b.order)
    .map(({ runner }) => runner);
}

// The runner this issue's labels select, or null (no registry, or no match).
export function selectRunner(issue, cfg) {
  const runners = registryOf(cfg);
  if (!runners) return null;
  const labels = labelNames(issue);
  return rank(runners, (r) => matchesTicket(r.match, labels))[0] || null;
}

export function isSeedRunner(runner) {
  return !!runner && runner.ticket_kinds.includes(SEED_KIND);
}

// The best-ranked seed runner, or null. Only when one exists do seed labels
// come from the registry; otherwise FALLBACK_SEED_LABELS apply.
function seedRunner(cfg) {
  const runners = registryOf(cfg);
  return runners ? rank(runners, isSeedRunner)[0] || null : null;
}

// The agent that plans seeds. For a given issue, the seed runner its labels
// select; otherwise the best-ranked seed runner (heuristic seeds carry no
// label); PLANNING_AGENT without one.
export function planningAgentFor(cfg, issue = null) {
  if (issue) {
    const r = selectRunner(issue, cfg);
    if (isSeedRunner(r)) return r.agent;
  }
  const s = seedRunner(cfg);
  return s ? s.agent : PLANNING_AGENT;
}

// Is this issue explicitly labeled a seed? With a seed runner in the registry,
// it is when its labels select a seed runner; otherwise the fallback labels.
export function isExplicitSeed(issue, cfg) {
  const labels = labelNames(issue);
  if (labels.includes(NOT_A_SEED_LABEL)) return false;
  if (seedRunner(cfg)) return isSeedRunner(selectRunner(issue, cfg));
  return labels.some((l) => FALLBACK_SEED_LABELS.includes(l));
}

// The non-seed runner this issue's labels select (e.g. a `change` ticket), or
// null. A ticket a runner claims by label is never a heuristic seed.
export function claimingRunner(issue, cfg) {
  const r = selectRunner(issue, cfg);
  return r && !isSeedRunner(r) ? r : null;
}
