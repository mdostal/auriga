// PANT-4626 (auriga#281): which Heimdall lane each Multica agent runs on, so a
// route request can name its candidate lanes and a verdict can be turned back
// into agents.
//
// Pure functions only. Where the lane comes from, first match wins:
//   1. AGENTS[name].heimdall_lane  explicit per-agent setting (AURIGA_CONFIG
//                                  AGENTS override or config-substrate.mjs).
//   2. AGENTS[name].laneId         set by withLaneState from (3), so a cfg that
//                                  went through it answers the same.
//   3. AGENT_LANES[name] / AGENT_LANES[agent id]  config/agent-lanes.json, the
//                                  derived core-api /api/runners/lane-map
//                                  (lib/lane-map.mjs) and AURIGA_CONFIG pins.
// Lane discovery goes through core-api only (lane-map, /api/route/select);
// nothing here talks to Heimdall.
//
// An agent with no lane can't be named in candidate_lanes. It is left out of
// the request and listed as unbound in the decision record, so the operator
// sees which agents need a lane binding.
//
// An agent with LANE_FALLBACKS (PANT-4768) is offered under its primary lane
// only: which lane of the chain a run is charged to is the runtime's choice,
// not Heimdall's.

function validLane(v) {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

export function laneForAgent(name, cfg = {}) {
  const agent = cfg.AGENTS?.[name];
  const explicit = validLane(agent?.heimdall_lane) ?? validLane(agent?.laneId);
  if (explicit) return explicit;
  const map = cfg.AGENT_LANES || {};
  return validLane(map[name]) ?? (agent?.id ? validLane(map[agent.id]) : null);
}

// The candidates (agent names) that run on laneId, in the order given.
export function agentsForLane(laneId, candidates = [], cfg = {}) {
  const want = validLane(laneId);
  if (!want) return [];
  return candidates.filter((name) => laneForAgent(name, cfg) === want);
}

// { candidate_lanes: [laneId...] (first-seen order, no repeats),
//   unbound: [agent names with no lane] }
export function candidateLanes(candidates = [], cfg = {}) {
  const lanes = [];
  const unbound = [];
  for (const name of candidates) {
    const lane = laneForAgent(name, cfg);
    if (!lane) unbound.push(name);
    else if (!lanes.includes(lane)) lanes.push(lane);
  }
  return { candidate_lanes: lanes, unbound };
}
