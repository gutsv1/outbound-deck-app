// Instantly key guard (2026-10-09). An agent with access to an Instantly
// workspace can mint its own API key there and send around Outbound Deck.
// Every minute: list each workspace's keys with Outbound Deck's own key and
// delete any key whose name looks agent-made and is not on the keep list.
// Other keys (another tool's) are only logged.
//
// KEY_GUARD_MODE must be exactly "active" to delete. Anything else, unset
// included, only logs the names: the pattern below is broad, and a deleted
// key cannot be brought back.

import type { Env } from "./types";
import { INSTANTLY_WORKSPACES, instantlyKey } from "./instantly";

export const KEY_KEEP: readonly string[] = [
  "outbound-deck-sender",
  // Mailbox Health read key (INSTANTLY_READ_KEY_<WS>).
  "outbound-deck-mh-reader",
];
export const AGENT_KEY_RE = /sdr|agent|monitor/i;

/** Names never deleted: Outbound Deck's own keys plus KEY_GUARD_KEEP, a comma
 *  list of the names of any other key to leave alone (exact match). */
export function keptKeys(env: Env): Set<string> {
  const extra = (env.KEY_GUARD_KEEP ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return new Set([...KEY_KEEP, ...extra]);
}

export function isAgentKey(name: string, keep: ReadonlySet<string> = new Set(KEY_KEEP)): boolean {
  return !keep.has(name) && AGENT_KEY_RE.test(name);
}

const UA = { "User-Agent": "OutboundDeck/1.0" };

export async function runKeyGuard(env: Env): Promise<{ deleted: string[]; unknown: string[] }> {
  const deleted: string[] = [], unknown: string[] = [];
  const active = env.KEY_GUARD_MODE === "active";
  const keep = keptKeys(env);
  const wouldDelete: string[] = [];
  const base = env.INSTANTLY_API_BASE || "https://api.instantly.ai";
  for (const ws of INSTANTLY_WORKSPACES) {
    const key = instantlyKey(env, ws);
    if (!key) continue;
    const res = await fetch(`${base}/api/v2/api-keys?limit=100`, { headers: { Authorization: `Bearer ${key}`, ...UA } }).catch(() => null);
    if (!res || !res.ok) continue;
    const items = ((await res.json().catch(() => ({}))) as { items?: { id: string; name?: string }[] }).items ?? [];
    for (const it of items) {
      const name = it.name ?? "";
      if (keep.has(name)) continue;
      if (!isAgentKey(name, keep)) { unknown.push(`${ws}:${name}`); continue; }
      if (!active) { wouldDelete.push(`${ws}:${name}`); continue; }
      const del = await fetch(`${base}/api/v2/api-keys/${encodeURIComponent(it.id)}`, { method: "DELETE", headers: { Authorization: `Bearer ${key}`, ...UA } }).catch(() => null);
      if (del && del.ok) deleted.push(`${ws}:${name}`);
    }
  }
  if (deleted.length > 0 || unknown.length > 0 || wouldDelete.length > 0) {
    console.log(`sdr_key_guard ${JSON.stringify({ deleted, unknown, would_delete: wouldDelete })}`);
  }
  return { deleted, unknown };
}
