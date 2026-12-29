// Mailbox Health read routes: query parsing (spec 6).
//
// WHY THIS FILE EXISTS: every /api/mailboxes* query value is untrusted text
// from a URL an admin may have shared, edited or bookmarked months ago. A
// bad value must fall back to its default (never a 400, never a 500), and
// NO query value may ever become SQL text. Values reach D1 only as bound
// parameters; the only caller-chosen SQL is an ORDER BY picked from a
// fixed map by key (mbxtable.ts, mbxdomains.ts), so "score;DROP TABLE x"
// is just an unknown key.
//
// Pure: imports ./types only.

import { MH_WORKSPACES } from "./types";

export const MH_LEVELS = ["red", "yellow", "green", "unrated"] as const;
export type MhLevelFilter = (typeof MH_LEVELS)[number];

const LANE_RE = /^[a-z0-9_-]{1,40}$/;
const DOMAIN_RE = /^[a-z0-9.-]{1,253}$/;
const Q_MAX = 100;
const OFFSET_MAX = 1_000_000;

const raw = (url: URL, name: string): string | null => url.searchParams.get(name);

/** Whole decimal number >= 0, else null. */
function wholeNumber(v: string | null): number | null {
  if (v === null || !/^\d{1,9}$/.test(v.trim())) return null;
  return Number(v.trim());
}

/** limit: missing / junk / 0 -> def; above max -> max. */
export function limitParam(url: URL, def: number, max: number): number {
  const n = wholeNumber(raw(url, "limit"));
  if (n === null || n === 0) return def;
  return Math.min(n, max);
}

/** offset: missing / junk / negative -> 0. */
export function offsetParam(url: URL): number {
  const n = wholeNumber(raw(url, "offset"));
  return n === null ? 0 : Math.min(n, OFFSET_MAX);
}

/** One of `allowed` (case-insensitive), else def. */
export function enumParam<T extends string>(url: URL, name: string, allowed: readonly T[], def: T): T {
  const v = (raw(url, name) ?? "").trim().toLowerCase();
  return (allowed as readonly string[]).includes(v) ? (v as T) : def;
}

export function levelParam(url: URL): MhLevelFilter | null {
  const v = (raw(url, "level") ?? "").trim().toLowerCase();
  return (MH_LEVELS as readonly string[]).includes(v) ? (v as MhLevelFilter) : null;
}

/** Known workspace only; anything else = no filter. */
export function workspaceParam(url: URL): string | null {
  const v = (raw(url, "workspace") ?? "").trim().toLowerCase();
  return (MH_WORKSPACES as readonly string[]).includes(v) ? v : null;
}

/** Lane key shape only (exact match, bound); junk = no filter. */
export function laneParam(url: URL): string | null {
  const v = (raw(url, "lane") ?? "").trim().toLowerCase();
  if (v === "none") return "unmapped";
  return LANE_RE.test(v) ? v : null;
}

/** Search text: trimmed, lower-cased, <= 100 chars; empty = none. */
export function qParam(url: URL): string | null {
  const v = (raw(url, "q") ?? "").trim().toLowerCase().slice(0, Q_MAX);
  return v === "" ? null : v;
}

/** A domain path segment -> lower-cased domain, or null (= 404). Decodes
 *  once; malformed escapes, empty labels ("a..b", ".a", "a.") and any
 *  character outside [a-z0-9.-] are refused (spec 6, DRILL-INT-002). */
export function domainParam(segment: string): string | null {
  let v: string;
  try {
    v = decodeURIComponent(segment);
  } catch {
    return null;
  }
  v = v.trim().toLowerCase();
  if (!DOMAIN_RE.test(v)) return null;
  return v.split(".").some((label) => label === "") ? null : v;
}

/** Exact-match text filter (email / domain on the feed): bound, clipped. */
export function textParam(url: URL, name: string, max: number): string | null {
  const v = (raw(url, name) ?? "").trim().toLowerCase();
  return v === "" ? null : v.slice(0, max);
}

/** Positive event id cursor, else null. */
export function idParam(url: URL, name: string): number | null {
  const n = wholeNumber(raw(url, name));
  return n === null || n === 0 ? null : n;
}

/** D3 combined cursor for Would-have-acted: (at, source, id). Opaque to
 *  the browser (base64url of "at|src|id"); junk decodes to null = page 1. */
export interface ActionsCursor { at: string; src: "e" | "g"; id: number }

/** Stored timestamps are ISO strings; the value is only ever BOUND. */
const AT_RE = /^[0-9T:.Z+-]{10,40}$/;

export function encodeCursor(c: ActionsCursor): string {
  return btoa(`${c.at}|${c.src}|${c.id}`).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeCursor(v: string | null): ActionsCursor | null {
  if (!v || v.length > 200) return null;
  try {
    const parts = atob(v.replace(/-/g, "+").replace(/_/g, "/")).split("|");
    if (parts.length !== 3) return null;
    const [at, src, id] = parts;
    if (!AT_RE.test(at) || (src !== "e" && src !== "g") || !/^\d{1,15}$/.test(id) || Number(id) < 1) return null;
    return { at, src, id: Number(id) };
  } catch {
    return null;
  }
}
