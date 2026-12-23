// PANT-2967 (auriga#280): priority-aware candidate ordering for
// selectAssignments, with aging and a per-band share so low bands never starve.
//
// Pure functions only (no I/O). selectAssignments sorts by effective priority
// first, then the existing foundations / project order / number keys, then
// (when PRIORITY_SHARE is set) interleaves the bands by weight. The share
// counters live in a caller-owned object that persists across cycles in the
// same process, like the spawn adapter's _decisions Map.
//
// Priority source: labels `priority:pN` / `pN`, then the Multica board's own
// `priority` field (urgent/high/medium/low), then p2. auriga#279's
// classifyWork() will own this precedence (plus work_class defaults); when it
// lands, issuePriority() should delegate to it.

export const DEFAULT_PRIORITY = 2;
export const DEFAULT_AGING_INTERVAL_MS = 24 * 60 * 60 * 1000;

// Multica issue priority values (checked against the live board: urgent, high,
// medium, low, none). `none` means unset.
const BOARD_PRIORITY = { urgent: 0, high: 1, medium: 2, low: 3 };

function labelNames(issue) {
  return (Array.isArray(issue.labels) ? issue.labels : [])
    .map((l) => (typeof l === 'string' ? l : (l && l.name) || '').trim().toLowerCase());
}

// Base priority 0 (p0, most urgent) .. 3 (p3). A label wins over the board
// field; with several priority labels the most urgent one counts.
export function issuePriority(issue = {}) {
  let fromLabel = null;
  for (const name of labelNames(issue)) {
    const m = /^(?:priority:\s*)?p([0-3])$/.exec(name);
    if (m && (fromLabel === null || Number(m[1]) < fromLabel)) fromLabel = Number(m[1]);
  }
  if (fromLabel !== null) return fromLabel;
  const board = BOARD_PRIORITY[String(issue.priority || '').toLowerCase()];
  return board ?? DEFAULT_PRIORITY;
}

// When the issue entered todo, judged from the board's own timestamps. The
// board records no status-change time, and updated_at moves on every metadata
// write (the router's own assignment fingerprints included), which would reset
// the age forever, so created_at is the clock. An explicit todo_since /
// status_changed_at wins if an adapter ever exposes one.
export function todoSinceMs(issue = {}) {
  for (const ts of [issue.todo_since, issue.status_changed_at, issue.created_at]) {
    const ms = ts ? new Date(ts).getTime() : NaN;
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

// Effective priority: one level more urgent per agingIntervalMs spent in todo,
// never above p0. No timestamp, or aging off (interval <= 0 / Infinity), means
// no lift.
export function effectivePriority(issue, now = Date.now(), agingIntervalMs = DEFAULT_AGING_INTERVAL_MS) {
  const base = issuePriority(issue);
  if (!(agingIntervalMs > 0) || !Number.isFinite(agingIntervalMs)) return base;
  const since = todoSinceMs(issue);
  if (since === null || now <= since) return base;
  return Math.max(0, base - Math.floor((now - since) / agingIntervalMs));
}

// The share band an effective priority belongs to: `pN` when the share names
// it, else `rest`.
export function shareBand(priority, share) {
  const key = `p${priority}`;
  return Object.prototype.hasOwnProperty.call(share, key) ? key : 'rest';
}

// Weighted round-robin over bands. `sorted` is the candidate list already in
// priority order; priorityOf(issue) gives its effective priority. Returns a
// new array: each next slot goes to the band with the lowest
// (served + 1) / weight, where served starts from the persisted counters.
// Ties (and bands with no weight, which only fill in once every weighted band
// is empty) go to the more urgent band. Order inside a band is kept.
export function interleaveByShare(sorted, share, counts = {}, priorityOf) {
  const bands = new Map(); // band -> { items, rank }
  for (const issue of sorted) {
    const p = priorityOf(issue);
    const band = shareBand(p, share);
    if (!bands.has(band)) bands.set(band, { items: [], rank: p });
    bands.get(band).items.push(issue);
  }
  const served = {};
  for (const band of bands.keys()) served[band] = counts[band] || 0;
  const out = [];
  while (out.length < sorted.length) {
    let best = null;
    let bestScore = Infinity;
    for (const [band, b] of bands) {
      if (!b.items.length) continue;
      const w = Number(share[band]) || 0;
      const score = w > 0 ? (served[band] + 1) / w : Infinity;
      if (best === null || score < bestScore || (score === bestScore && b.rank < bands.get(best).rank)) {
        best = band;
        bestScore = score;
      }
    }
    out.push(bands.get(best).items.shift());
    served[best] += 1;
  }
  return out;
}

// Update the persisted share counters after a cycle. chosenBands: the band of
// each issue actually picked. presentBands: every band that had a candidate
// this cycle. A band with no candidates banks no credit: it is lifted to the
// served level of the bands that did compete, so it cannot come back later
// and take a run of slots it never waited for.
export function recordShare(counts, share, presentBands, chosenBands) {
  for (const band of chosenBands) counts[band] = (counts[band] || 0) + 1;
  const present = [...presentBands].filter((b) => Number(share[b]) > 0);
  if (!present.length) return counts;
  const level = Math.max(...present.map((b) => (counts[b] || 0) / Number(share[b])));
  for (const band of Object.keys(share)) {
    const w = Number(share[band]);
    if (w > 0 && !presentBands.has(band)) counts[band] = Math.max(counts[band] || 0, Math.floor(level * w));
  }
  return counts;
}

// '24h' / '30m' / '90s' / '2d' / a number of milliseconds -> ms.
function parseInterval(v) {
  if (typeof v === 'number' && v >= 0) return v;
  const m = typeof v === 'string' && /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/.exec(v.trim());
  if (!m) return null;
  const unit = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2]];
  return Number(m[1]) * unit;
}

// AURIGA_CONFIG keys -> { enabled, agingIntervalMs, share }. Throws on a bad
// value so config.mjs can fail closed, like config-loader does.
export function parsePriorityConfig(ext = {}) {
  const enabled = ext.PRIORITY_ORDER_ENABLED ?? true;
  if (typeof enabled !== 'boolean') throw new Error('PRIORITY_ORDER_ENABLED must be true or false');
  let agingIntervalMs = DEFAULT_AGING_INTERVAL_MS;
  if (ext.PRIORITY_AGING_INTERVAL !== undefined) {
    agingIntervalMs = parseInterval(ext.PRIORITY_AGING_INTERVAL);
    if (agingIntervalMs === null) {
      throw new Error('PRIORITY_AGING_INTERVAL must be milliseconds or a duration like "24h" (0 = no aging)');
    }
  }
  let share = null;
  if (ext.PRIORITY_SHARE !== undefined && ext.PRIORITY_SHARE !== null) {
    const s = ext.PRIORITY_SHARE;
    if (typeof s !== 'object' || Array.isArray(s)) throw new Error('PRIORITY_SHARE must be an object like {"p0":0.6,"p1":0.25,"rest":0.15}');
    for (const [k, v] of Object.entries(s)) {
      if (!/^(p[0-3]|rest)$/.test(k)) throw new Error(`PRIORITY_SHARE key "${k}" must be p0..p3 or rest`);
      if (typeof v !== 'number' || !(v >= 0)) throw new Error(`PRIORITY_SHARE.${k} must be a non-negative number`);
    }
    if (!Object.values(s).some((v) => v > 0)) throw new Error('PRIORITY_SHARE needs at least one positive weight');
    share = { ...s };
  }
  return { enabled, agingIntervalMs, share };
}
