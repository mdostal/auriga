// Teams & host-capability routing guards (PANT-2422, closing the PANT-2369 gap).
// Pure decision logic mirroring pantheon-v2 contracts/l1/teams.ts and autopilot.py:
//   - Host capabilities: host:<name> labels and title prefixes ([Mac session], [dragon host], [hive host])
//   - Lane invariants: lane.owner === operator, end_date >= today
//   - Machine controls: paused machines take no work
//   - Team membership & operator opt-in (teams + optional projects)
//   - No cross-operator fallback/rotation (prevAgent / explicit operator:<name>)

import { recordedAssignmentAgent } from './fingerprint.mjs';

const DEFAULT_HOST_TITLE_PATTERNS = [
  [/^\s*\[mac[ -]session\b/i, 'mac'],
  [/^\s*\[dragon[ -]host\]/i, 'dragon'],
  [/^\s*\[hive[ -]host\]/i, 'hive'],
];

function labelStrings(issue) {
  const labels = Array.isArray(issue?.labels) ? issue.labels : [];
  return labels.map((l) => (typeof l === 'string' ? l : (l && l.name) || '').trim().toLowerCase()).filter(Boolean);
}

function labelValue(issue, prefix) {
  for (const name of labelStrings(issue)) {
    if (name.startsWith(prefix)) {
      const val = name.slice(prefix.length).trim();
      if (val) return val;
    }
  }
  return null;
}

export function ticketHosts(issue, cfg = {}) {
  const out = new Set();
  for (const name of labelStrings(issue)) {
    if (name.startsWith('host:')) {
      const host = name.slice('host:'.length).trim();
      if (host) out.add(host);
    }
  }
  const title = issue?.title || '';
  for (const [re, host] of DEFAULT_HOST_TITLE_PATTERNS) {
    if (re.test(title)) out.add(host);
  }
  if (cfg?.HOST_TITLE_PATTERNS && typeof cfg.HOST_TITLE_PATTERNS === 'object') {
    for (const [pat, host] of Object.entries(cfg.HOST_TITLE_PATTERNS)) {
      if (host && new RegExp(pat, 'i').test(title)) out.add(String(host).trim().toLowerCase());
    }
  }
  return out;
}

export function ticketTeam(issue, cfg = {}) {
  const raw = labelValue(issue, 'team:') || issue?.team || issue?.metadata?.team || cfg?.TEAM || null;
  return raw ? String(raw).trim().toLowerCase() : null;
}

export function ticketProject(issue, cfg = {}) {
  const raw = issue?.project || issue?.project_id || cfg?.PROJECT || null;
  return raw ? String(raw).trim().toLowerCase() : null;
}

export function ticketOperator(issue) {
  const raw = labelValue(issue, 'operator:') || issue?.operator || issue?.metadata?.operator || null;
  return raw ? String(raw).trim().toLowerCase() : null;
}

export function agentCapability(name, cfg = {}) {
  const raw = cfg?.HOST_CAPABILITIES?.[name];
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (Array.isArray(raw)) return { hosts: raw };
  return { hosts: [] };
}

export function agentOperator(name, cfg = {}) {
  const op = agentCapability(name, cfg).operator;
  return op ? String(op).trim().toLowerCase() : null;
}

export function capabilityRefusal(cap, today = null) {
  const lane = cap?.lane;
  if (!lane && !cap?.operator) return null;
  if (!lane || typeof lane !== 'object' || !lane.owner || !cap?.operator) {
    return 'lane_invariant_violation';
  }
  if (String(lane.owner).trim().toLowerCase() !== String(cap.operator).trim().toLowerCase()) {
    return 'lane_invariant_violation';
  }
  const end = lane.end_date;
  const day = today || new Date().toISOString().slice(0, 10);
  if (end && String(end) < day) {
    return 'lane_expired';
  }
  return null;
}

function teamMembers(team, cfg = {}) {
  const teams = cfg?.TEAMS;
  if (!teams || typeof teams !== 'object' || Object.keys(teams).length === 0) return null;
  let entry = null;
  for (const [k, v] of Object.entries(teams)) {
    if (String(k).trim().toLowerCase() === team) {
      entry = v;
      break;
    }
  }
  if (entry === null) return new Set();
  const raw = Array.isArray(entry) ? entry : (entry?.members || []);
  return new Set(raw.map((m) => String(m).trim().toLowerCase()).filter(Boolean));
}

/**
 * Returns a skip reason string if `agentName` cannot take `issue` under
 * operator/team/machine/lane rules, or null when eligible.
 */
export function teamsRoutingRefusal(agentName, issue, cfg = {}, opts = {}) {
  const cap = agentCapability(agentName, cfg);
  const invErr = capabilityRefusal(cap, opts.today);
  if (invErr) return invErr;
  if (cap.paused === true) return 'machine_paused';

  const needHosts = ticketHosts(issue, cfg);
  if (needHosts.size > 0) {
    const hasHosts = new Set((cap.hosts || []).map((h) => String(h).trim().toLowerCase()).filter(Boolean));
    for (const h of needHosts) {
      if (!hasHosts.has(h)) return 'host_capability_mismatch';
    }
  }

  const op = agentOperator(agentName, cfg);
  const tOp = ticketOperator(issue);
  if (tOp && op !== tOp) return 'operator_mismatch';

  const prevAgent = opts.prevAgent || recordedAssignmentAgent(issue);
  if (prevAgent && prevAgent !== agentName) {
    const prevOp = agentOperator(prevAgent, cfg);
    if (prevOp && op !== prevOp) return 'cross_operator_fallback_blocked';
  }

  const team = ticketTeam(issue, cfg);
  if (team && op) {
    const members = teamMembers(team, cfg);
    if (members !== null && !members.has(op)) return 'team_not_member';
    const optedTeams = new Set((cap.teams || []).map((t) => String(t).trim().toLowerCase()).filter(Boolean));
    if (!optedTeams.has(team)) return 'team_not_opted_in';
  }

  const proj = ticketProject(issue, cfg);
  const optedProjects = new Set((cap.projects || []).map((p) => String(p).trim().toLowerCase()).filter(Boolean));
  if (proj && optedProjects.size > 0 && !optedProjects.has(proj)) {
    return 'project_not_opted_in';
  }

  return null;
}
