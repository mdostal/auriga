// PANT-1676 (PANT-1602, pantheon-v2#528): Pantheon derives the lane->agent map
// (core/runners/lane-sync.ts) and serves it at GET /api/runners/lane-map.
// Auriga routes by that derived agent->lane index instead of the hand-kept
// src/router/config/agent-lanes.json, which stays as the fallback whenever the
// endpoint is unreachable or has no report yet. Read once per cycle (the daemon
// is event-driven with a declared safety sweep; --once re-reads every process),
// so a route added in Heimdall or Multica shows up without a hand edit or restart.
//
// Real response shape (pantheon-v2 core/api/server.ts startLaneSync):
//   sync running:  { enabled: true, mode, generatedAt, laneRunnerMap: {laneId: [agentId...]},
//                    agents: {agentId: {laneId, source, name?}}, unmappedAgents, laneRuntimes,
//                    actions, conflicts, applied } | { enabled: true, pending: true, laneRunnerMap }
//   sync off:      { enabled: false, laneRunnerMap }
// Only a full report (generatedAt present) is routed from; anything else falls back.

// Flattens the report's agent assignments to { agentId: laneId }. Accepts both
// the real record shape ({laneId}) and a plain string value, defensively.
export function flattenAgentAssignments(agents) {
  const map = {};
  for (const [agentId, assignment] of Object.entries(agents || {})) {
    const laneId = typeof assignment === 'string' ? assignment : assignment?.laneId;
    if (typeof laneId === 'string' && laneId) map[agentId] = laneId;
  }
  return map;
}

// A bounded read each cycle, same pattern as lib/disk-backoff.mjs. Returns
// { agents, generatedAt, mode, error, source }: source 'live' when a full
// report was read, 'fallback' otherwise (unreachable, HTTP error, sync off,
// pending first tick, malformed body). Fallback never throws: the caller keeps
// routing from the shipped JSON map + operator config.
export async function readDerivedLaneMap({
  baseUrl = process.env.PANTHEON_API_URL || 'http://core-api:3012',
  fetchImpl = fetch,
} = {}) {
  const url = `${String(baseUrl).replace(/\/+$/, '')}/api/runners/lane-map`;
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) throw new Error(`GET /api/runners/lane-map: HTTP ${res.status}`);
    const body = await res.json();
    if (!body || typeof body.generatedAt !== 'string' || !body.agents || typeof body.agents !== 'object') {
      throw new Error('GET /api/runners/lane-map: no lane-sync report yet');
    }
    return {
      agents: flattenAgentAssignments(body.agents),
      generatedAt: body.generatedAt,
      mode: typeof body.mode === 'string' ? body.mode : null,
      error: null,
      source: 'live',
    };
  } catch (error) {
    return { agents: {}, generatedAt: null, mode: null, error: error.message, source: 'fallback' };
  }
}

// The effective AGENT_LANES for one cycle. Precedence, strongest first:
//   1. operator pins — cfg.AGENT_LANES entries not present in the fallback file
//      (AURIGA_CONFIG / tenant config; deliberate overrides always win);
//   2. Pantheon's derived agent->lane index, when this cycle read a report;
//   3. the shipped fallback file (cfg.AGENT_LANES entries that came from it).
// With no live report the result is exactly baseCfg.AGENT_LANES (file + pins),
// so an outage changes nothing. `fallback` is the flattened shipped file
// (loadAgentLanesFile()); library callers/tests pass {} and keep their cfg as is.
export function withDerivedAgentLanes(baseCfg, snapshot, fallback = {}) {
  if (!snapshot || snapshot.source !== 'live') return baseCfg;
  const pins = Object.fromEntries(Object.entries(baseCfg.AGENT_LANES || {}).filter(([key]) => !(key in fallback)));
  return { ...baseCfg, AGENT_LANES: { ...fallback, ...snapshot.agents, ...pins }, derivedLaneMap: snapshot };
}