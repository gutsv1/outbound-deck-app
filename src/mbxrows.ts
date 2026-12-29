// Mailbox Health read routes: one serialiser for a mailbox row, shared by
// the table and the drill-down (spec 6).
//
// WHY THIS FILE EXISTS: a mailbox must read the same in the table and the
// drill-down - same bounce rate, same status words, same stale flag. The
// Instantly status codes become words HERE (the SPA holds no code table).
// Stale = last seen more than the workspace's stale threshold ago (default
// MH_STALE_MINUTES; S1: it follows the workspace's cadence) OR its workspace stale.

import { componentLevels, MH_COMPONENTS, type MhComponentLevels, type MhComponents } from "./mailboxhealth";
import { MH_STALE_MINUTES } from "./types";

const STATUS_WORDS: Readonly<Record<string, string>> = {
  "1": "active", "2": "paused", "3": "maintenance",
  "-1": "connection_error", "-2": "soft_bounce_error", "-3": "sending_error",
};
const WARMUP_WORDS: Readonly<Record<string, string>> = {
  "1": "active", "0": "paused", "-1": "banned", "-2": "spam_folder_unknown", "-3": "suspended",
};

const word = (map: Readonly<Record<string, string>>, v: number | null | undefined): string | null =>
  v === null || v === undefined ? null : map[String(v)] ?? "unknown";
export const statusWord = (v: number | null | undefined) => word(STATUS_WORDS, v);
export const warmupWord = (v: number | null | undefined) => word(WARMUP_WORDS, v);

/** bounced / sent over 7 days, 3 decimals; null with no sends. */
export function bounceRate(sent: number | null, bounced: number | null): number | null {
  const s = Number(sent ?? 0);
  if (!(s > 0)) return null;
  return Math.round((Number(bounced ?? 0) / s) * 1000) / 1000;
}

/** Stored components (all five keys, null = unrated) + their levels (D2). */
export function componentsOf(raw: string | null, levelsRaw: string | null): {
  components: MhComponents; component_levels: MhComponentLevels; unrated_components: string[];
} {
  let parsed: Record<string, unknown> = {};
  try {
    const p = raw ? JSON.parse(raw) : null;
    if (p && typeof p === "object") parsed = p as Record<string, unknown>;
  } catch { /* unscored: all null */ }
  const components = {} as MhComponents;
  for (const k of MH_COMPONENTS) {
    const v = parsed[k];
    components[k] = typeof v === "number" && Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : null;
  }
  let levels = componentLevels(components);
  try {
    const l = levelsRaw ? JSON.parse(levelsRaw) : null;
    if (l && typeof l === "object" && MH_COMPONENTS.every((k) => typeof (l as Record<string, unknown>)[k] === "string")) {
      levels = l as MhComponentLevels;
    }
  } catch { /* computed above */ }
  return { components, component_levels: levels, unrated_components: MH_COMPONENTS.filter((k) => components[k] === null) };
}

/** Last seen > `afterMin` ago (or never), or the workspace is stale. */
export function rowStale(lastSeenAt: string | null, wsStale: boolean, now: Date, afterMin: number = MH_STALE_MINUTES): boolean {
  const t = lastSeenAt ? Date.parse(lastSeenAt) : NaN;
  return wsStale || !Number.isFinite(t) || now.getTime() - t > afterMin * 60_000;
}
