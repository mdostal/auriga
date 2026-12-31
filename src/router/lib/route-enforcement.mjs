// Route enforcement (auriga#282): what Auriga does with Heimdall's verdict.
// Pure: no I/O. The router asks Heimdall (through core-api only) and hands the
// answer here; selectAssignments() in core.mjs applies the action.
//
// ROUTE_ENFORCEMENT:
//   off       today's request (no v2 fields) and today's pick. Heimdall's
//             verdict is only logged.
//   advisory  (default) the v2 request, so Heimdall's class policy runs and
//             the decision record shows whether it agreed, but Auriga's pick
//             never changes. A class-policy `queue` is not turned into a hold.
//   enforced  asked before the agent is picked; the verdict decides:
//               route/downgrade  pick only among agents bound to chosen_lane
//               queue            skip (premium_queued); the slot stays free
//               no_route/error   pinned work + ROUTE_UNAVAILABLE_PINNED=skip
//                                -> skip (route_unavailable); else today's pick

import { candidateLanes } from './route-lanes.mjs';

// The v2 fields of a /route/select request for one ticket.
//   classification  classifyWork()'s result
//   candidates      the agent names Auriga may give the work to
//   queuedSince     ISO time the ticket became dispatchable (optional)
//   attempt         dispatch attempts so far (optional)
// Returns { request, unbound } where `request` is the selectRoute() options
// (priority, tierPin, candidateLanes, workClass, queuedSince, attempt) and
// `unbound` the candidates with no Heimdall lane (left out of candidateLanes).
export function routeRequest(classification, candidates, cfg, { queuedSince, attempt } = {}) {
  const c = classification || {};
  const { candidate_lanes, unbound } = candidateLanes(candidates, cfg);
  const request = { candidateLanes: candidate_lanes };
  if (c.work_class) request.workClass = c.work_class;
  if (c.priority) request.priority = c.priority;
  if (c.tier_pin) request.tierPin = c.tier_pin;
  if (queuedSince) request.queuedSince = queuedSince;
  if (Number.isInteger(attempt) && attempt >= 0) request.attempt = attempt;
  return { request, unbound };
}

function verdictOf(route) {
  if (!route || typeof route !== 'object') return 'error';
  const v = typeof route.verdict === 'string' && route.verdict.trim() ? route.verdict.trim() : 'route';
  return v;
}

function laneOf(route) {
  const l = route && (route.chosen_lane || route.lane_id);
  return typeof l === 'string' && l.trim() ? l.trim() : null;
}

// What enforced mode does with `route` (a selectRoute() answer, or null when
// Heimdall could not be asked or answered nothing).
//   pinned             classifyWork()'s `pinned`
//   unavailablePinned  ROUTE_UNAVAILABLE_PINNED ('skip' | 'fallback')
// Returns one of:
//   { action: 'restrict', lane, reason: null | 'premium_downgrade', verdict }
//   { action: 'skip', reason: 'premium_queued' | 'route_unavailable', verdict }
//   { action: 'fallback', reason: null, verdict }   (today's pick)
export function interpretVerdict(route, { pinned = false, unavailablePinned = 'fallback' } = {}) {
  const verdict = verdictOf(route);
  if (verdict === 'route' || verdict === 'downgrade') {
    const lane = laneOf(route);
    if (lane) return { action: 'restrict', lane, reason: verdict === 'downgrade' ? 'premium_downgrade' : null, verdict };
    // A verdict with no lane names nothing to restrict to: treat it as no route.
  }
  if (verdict === 'queue') return { action: 'skip', reason: 'premium_queued', verdict };
  if (pinned && unavailablePinned === 'skip') return { action: 'skip', reason: 'route_unavailable', verdict };
  return { action: 'fallback', reason: null, verdict };
}

// Advisory mode: should planDispatchFromRoute() see this verdict? A queue
// from Heimdall's class policy (a v2 answer, carrying `class_policy`) is
// advice only, so it must not become a hold; lane-state gating still holds
// work on exhausted lanes. Every other verdict passes through as today.
export function advisoryRouteForPlan(route) {
  if (route && typeof route === 'object' && route.verdict === 'queue' && route.class_policy) return null;
  return route;
}
