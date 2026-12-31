// PANT-4626 (auriga#279): classify a ticket into a Heimdall work_class, a
// priority (p0..p3) and an optional tier pin, before any agent is picked.
//
// Pure functions only (no I/O). The issue comes from the backlog adapter (the
// same object selectAssignments sees); the rules come from AURIGA_CONFIG
// `WORK_CLASS_RULES`, with the same override style as REVIEW_SQUAD_RULES: a
// key you set replaces that class's default rule; classes you don't name keep
// theirs. A bad rule throws (config.mjs exits on it, like PRIORITY_ORDER), so a
// typo never silently routes premium work as `build`.
//
// Precedence:
//   work_class  review pass -> `review`; seed/planning -> `architecture`;
//               a class label; a class keyword in the title; `build`.
//   priority    label `priority:pN` / `pN` (most urgent wins); the board's
//               `priority` field (urgent/high/medium/low); the class default;
//               p2.
//   tier_pin    label `model:opus` / `model:fable` / `tier:premium` ->
//               `premium`; `tier:standard` / `tier:economy` pin those tiers.
//
// The route contract (heimdall#136) takes these as work_class, priority and
// tier_pin. `pinned` says whether a Heimdall outage may fall back to today's
// pick (see ROUTE_UNAVAILABLE_PINNED in config.mjs).

export const WORK_CLASS_DEFAULT = 'build';
export const PRIORITY_DEFAULT = 'p2';
export const TIERS = Object.freeze(['premium', 'standard', 'economy']);
export const ROUTE_ENFORCEMENT_MODES = Object.freeze(['off', 'advisory', 'enforced']);
export const ROUTE_UNAVAILABLE_PINNED_MODES = Object.freeze(['skip', 'fallback']);

// Label and keyword matches are checked in this order, so a ticket labelled
// both `incident` and `docs` is an incident.
export const DEFAULT_CLASS_ORDER = Object.freeze([
  'incident', 'security', 'release', 'architecture', 'review', 'test', 'docs', 'build',
]);

// labels: exact label names (case-insensitive), also matched as `class:<name>`
//         and `work:<name>`.
// keywords: whole words or phrases in the title (case-insensitive).
// priority: the class default when no label or board priority is set.
// pinned: a Heimdall outage never falls back to an unrouted pick when
//         ROUTE_UNAVAILABLE_PINNED=skip.
export const DEFAULT_WORK_CLASS_RULES = Object.freeze({
  incident: { labels: ['incident', 'outage', 'sev1', 'sev2'], keywords: ['incident', 'outage', 'production down', 'prod down', 'hotfix'], priority: 'p0', pinned: true },
  security: { labels: ['security', 'vuln', 'cve'], keywords: ['security', 'vulnerability', 'cve', 'xss', 'csrf', 'injection', 'secret leak'], priority: 'p1', pinned: true },
  release: { labels: ['release'], keywords: ['release', 'promote to main', 'release pr'], priority: 'p1', pinned: true },
  architecture: { labels: ['architecture', 'design', 'epic', 'seed', 'planning'], keywords: ['architecture', 'design doc', 'adr', 'rfc', 'epic'], priority: null, pinned: false },
  review: { labels: ['review'], keywords: ['code review'], priority: null, pinned: false },
  test: { labels: ['test', 'tests', 'qa'], keywords: ['test', 'tests', 'e2e', 'coverage', 'flaky'], priority: null, pinned: false },
  docs: { labels: ['docs', 'documentation'], keywords: ['docs', 'documentation', 'readme', 'changelog', 'typo'], priority: null, pinned: false },
  build: { labels: ['build', 'feature', 'bug'], keywords: [], priority: null, pinned: false },
});

const CLASS_NAME = /^[a-z][a-z0-9_-]*$/;
const PRIORITY = /^p[0-3]$/;
const BOARD_PRIORITY = { urgent: 'p0', high: 'p1', medium: 'p2', low: 'p3' };
const RULE_KEYS = new Set(['labels', 'keywords', 'priority', 'pinned']);

function stringList(v, where) {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((s) => typeof s !== 'string' || !s.trim())) {
    throw new Error(`${where} must be an array of non-empty strings`);
  }
  return v.map((s) => s.trim().toLowerCase());
}

function parseRule(name, rule) {
  const where = `WORK_CLASS_RULES.${name}`;
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) throw new Error(`${where} must be an object`);
  for (const k of Object.keys(rule)) {
    if (!RULE_KEYS.has(k)) throw new Error(`${where}: unknown key "${k}" (allowed: ${[...RULE_KEYS].join(', ')})`);
  }
  const priority = rule.priority ?? null;
  if (priority !== null && (typeof priority !== 'string' || !PRIORITY.test(priority.toLowerCase()))) {
    throw new Error(`${where}.priority must be p0..p3 or null, got ${JSON.stringify(rule.priority)}`);
  }
  if (rule.pinned !== undefined && typeof rule.pinned !== 'boolean') {
    throw new Error(`${where}.pinned must be true or false`);
  }
  return Object.freeze({
    labels: Object.freeze(stringList(rule.labels, `${where}.labels`)),
    keywords: Object.freeze(stringList(rule.keywords, `${where}.keywords`)),
    priority: priority === null ? null : priority.toLowerCase(),
    pinned: rule.pinned === true,
  });
}

// Validate and merge AURIGA_CONFIG WORK_CLASS_RULES over the defaults. Returns
// { rules: {class: rule}, order: [class...] }. Throws on anything malformed.
export function parseWorkClassRules(override) {
  if (override !== undefined && override !== null && (typeof override !== 'object' || Array.isArray(override))) {
    throw new Error('WORK_CLASS_RULES must be an object keyed by work class');
  }
  const merged = { ...DEFAULT_WORK_CLASS_RULES, ...(override || {}) };
  const rules = {};
  for (const [name, rule] of Object.entries(merged)) {
    if (!CLASS_NAME.test(name)) throw new Error(`WORK_CLASS_RULES: bad class name ${JSON.stringify(name)}`);
    rules[name] = parseRule(name, rule);
  }
  if (!rules[WORK_CLASS_DEFAULT]) throw new Error(`WORK_CLASS_RULES must keep a "${WORK_CLASS_DEFAULT}" class`);
  // Default order first, then any extra classes in the order given.
  const order = [...DEFAULT_CLASS_ORDER, ...Object.keys(rules).filter((n) => !DEFAULT_CLASS_ORDER.includes(n))];
  return Object.freeze({ rules: Object.freeze(rules), order: Object.freeze(order.filter((n) => rules[n])) });
}

function oneOf(value, allowed, key, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const v = String(value).trim().toLowerCase();
  if (!allowed.includes(v)) throw new Error(`${key} must be one of ${allowed.join(' | ')}, got ${JSON.stringify(value)}`);
  return v;
}

// All three route keys from the external config (AURIGA_CONFIG) and env.
// Env wins over AURIGA_CONFIG for the two mode switches, so an operator can
// flip advisory -> enforced -> off without editing the config blob. Throws on
// a bad value (fail closed).
export function parseRouteConfig(ext = {}, env = {}) {
  return Object.freeze({
    WORK_CLASS_RULES: parseWorkClassRules(ext.WORK_CLASS_RULES),
    ROUTE_ENFORCEMENT: oneOf(env.AURIGA_ROUTE_ENFORCEMENT ?? ext.ROUTE_ENFORCEMENT, ROUTE_ENFORCEMENT_MODES, 'ROUTE_ENFORCEMENT', 'advisory'),
    ROUTE_UNAVAILABLE_PINNED: oneOf(env.AURIGA_ROUTE_UNAVAILABLE_PINNED ?? ext.ROUTE_UNAVAILABLE_PINNED, ROUTE_UNAVAILABLE_PINNED_MODES, 'ROUTE_UNAVAILABLE_PINNED', 'fallback'),
  });
}

function labelNames(issue) {
  return (Array.isArray(issue && issue.labels) ? issue.labels : [])
    .map((l) => (typeof l === 'string' ? l : (l && l.name) || '').trim().toLowerCase())
    .filter(Boolean);
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasPhrase(text, phrase) {
  return new RegExp(`(^|[^a-z0-9])${escapeRe(phrase)}([^a-z0-9]|$)`).test(text);
}

function priorityOf(issue, labels, classDefault) {
  let best = null;
  for (const name of labels) {
    const m = /^(?:priority:\s*)?p([0-3])$/.exec(name);
    if (m && (best === null || Number(m[1]) < best)) best = Number(m[1]);
  }
  if (best !== null) return { priority: `p${best}`, priority_source: 'label' };
  const board = BOARD_PRIORITY[String((issue && issue.priority) || '').toLowerCase()];
  if (board) return { priority: board, priority_source: 'board' };
  if (classDefault) return { priority: classDefault, priority_source: 'class' };
  return { priority: PRIORITY_DEFAULT, priority_source: 'default' };
}

function tierPinOf(labels) {
  let pin = null;
  for (const name of labels) {
    let tier = null;
    if (name === 'model:opus' || name === 'model:fable') tier = 'premium';
    else {
      const m = /^tier:\s*(premium|standard|economy)$/.exec(name);
      if (m) tier = m[1];
    }
    // With several pins, the highest tier wins.
    if (tier && (pin === null || TIERS.indexOf(tier) < TIERS.indexOf(pin))) pin = tier;
  }
  return pin;
}

// The rules on cfg, validated. cfg.WORK_CLASS_RULES may be the parsed form
// (from config.mjs) or a raw override (tests, tenant config); both validate.
const _parsed = new WeakMap();
function rulesFrom(cfg) {
  const raw = cfg && cfg.WORK_CLASS_RULES;
  if (raw && raw.rules && raw.order) return raw;
  if (raw && typeof raw === 'object') {
    if (!_parsed.has(raw)) _parsed.set(raw, parseWorkClassRules(raw));
    return _parsed.get(raw);
  }
  if (raw !== undefined && raw !== null) return parseWorkClassRules(raw); // throws
  return DEFAULT_PARSED;
}
const DEFAULT_PARSED = parseWorkClassRules(undefined);

// classifyWork(issue, cfg, { pass, seed }) ->
//   { work_class, priority: 'pN', tier_pin: tier|null, pinned, source,
//     priority_source }
// source: 'pass' | 'seed' | 'label' | 'keyword' | 'default'.
// pass: 'review' for the review lane; seed: true when the ticket is routed to
// the planning (seed) agent.
export function classifyWork(issue = {}, cfg = {}, { pass = null, seed = false } = {}) {
  const { rules, order } = rulesFrom(cfg);
  const labels = labelNames(issue);
  let work_class = null;
  let source = 'default';

  if (pass === 'review') { work_class = 'review'; source = 'pass'; }
  else if (seed) { work_class = 'architecture'; source = 'seed'; }

  if (!work_class) {
    for (const name of order) {
      const r = rules[name];
      if (labels.some((l) => r.labels.includes(l) || l === `class:${name}` || l === `work:${name}`)) {
        work_class = name; source = 'label'; break;
      }
    }
  }
  if (!work_class) {
    const title = String((issue && issue.title) || '').toLowerCase();
    if (title) {
      for (const name of order) {
        if (rules[name].keywords.some((k) => hasPhrase(title, k))) { work_class = name; source = 'keyword'; break; }
      }
    }
  }
  if (!work_class) work_class = WORK_CLASS_DEFAULT;

  const rule = rules[work_class] || null;
  const tier_pin = tierPinOf(labels);
  return {
    work_class,
    ...priorityOf(issue, labels, rule && rule.priority),
    tier_pin,
    pinned: Boolean(tier_pin === 'premium' || (rule && rule.pinned)),
    source,
  };
}
