import type { AgentJobRecord, AgentSessionRecord } from "./agent-session-manager.js";

/** When somebody last worked in a session: its last job, its last selection or its
 * last live activity. 0 means there is no evidence. The record's own `updatedAt` is
 * left out on purpose: imports, renames and metadata repairs stamp hundreds of old
 * sessions at once, which pushed the ones really in use out of every short list. */
export function sessionUsedAt(
  session: Pick<AgentSessionRecord, "lastSelectedAt">,
  job?: Pick<AgentJobRecord, "updatedAt">,
  activityAt = 0,
): number {
  return Math.max(job?.updatedAt ?? 0, session.lastSelectedAt ?? 0, activityAt);
}

export interface RankedSession { agent: string; usedAt: number; createdAt: number; running?: boolean }

/** The most recently used sessions, newest first. Sessions without evidence of use come
 * after all others. The latest used one of every agent is always kept, so an agent that
 * is used less often (a social profile, say) never drops out of reach of "that session". */
export function pickRecentSessions<T extends RankedSession>(sessions: T[], limit: number): T[] {
  const ranked = [...sessions].sort((a, b) =>
    Number(Boolean(b.running)) - Number(Boolean(a.running)) || b.usedAt - a.usedAt || b.createdAt - a.createdAt);
  const picked = ranked.slice(0, limit);
  const agents = new Set(picked.map(s => s.agent));
  for (const session of ranked.slice(limit)) {
    if (agents.has(session.agent)) continue;
    agents.add(session.agent);
    picked.push(session);
  }
  return picked;
}
