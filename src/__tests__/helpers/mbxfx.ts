// Fixtures for the Mailbox Health read-route suites. Rows are
// written straight into the sdr_mh_* tables: each case needs an exact
// score / level / bench / age mix, and the scoring path that produces them
// is covered by mhsweep.scoring.test.ts (one end-to-end case per suite
// drives a real sweep instead).
import { vi } from "vitest";
import { levelFor } from "../../mailboxhealth";
import { mhLaneFor } from "../../mhlane";
import { MH_WORKSPACES, type Env } from "../../types";
import type { Harness } from "./harness";
import { KEYS } from "./mhsweepfx";

export const ago = (min: number, now = Date.now()) => new Date(now - min * 60_000).toISOString();
export const dayAgo = (d: number, now = Date.now()) => new Date(now - d * 86_400_000).toISOString().slice(0, 10);
export const COMPONENTS = { bounces: 0.5, spam: 1, warmup: 0.8, dns: 1, dead_threads: 1 };

/** INSTANTLY_KEY_<WS> on the harness env (the router reads h.env). */
export function withKeys(h: Harness, wss: string[] = Object.keys(KEYS)): void {
  for (const ws of wss) (h.env as unknown as Record<string, string>)[`INSTANTLY_KEY_${ws.toUpperCase()}`] = KEYS[ws];
}

export type Seed = Record<string, string | number | null>;

async function insert(env: Env, table: string, row: Seed): Promise<number> {
  const cols = Object.keys(row);
  const r = await env.DB.prepare(
    `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")}) RETURNING rowid AS id`,
  ).bind(...cols.map((c) => row[c])).first<{ id: number }>();
  return Number(r?.id);
}

export async function seedMailbox(env: Env, email: string, o: Seed = {}): Promise<void> {
  const ws = String(o.workspace ?? "westpeak");
  const score = o.score === undefined ? 80 : o.score;
  await insert(env, "sdr_mh_mailboxes", {
    email, workspace: ws, domain: email.split("@")[1], lane: mhLaneFor(ws, email.split("@")[1]),
    first_name: email.split(/[.@]/)[0], status: 1, warmup_status: 1, warmup_score: 80, sent_7d: 100, bounced_7d: 1,
    score, level: levelFor(score === null ? null : Number(score)), components_json: JSON.stringify(COMPONENTS),
    first_seen_at: ago(600), last_seen_at: ago(5), updated_at: ago(5), ...o,
  });
}

export async function seedDomain(env: Env, domain: string, o: Seed = {}): Promise<void> {
  const ws = String(o.workspace ?? "westpeak");
  const score = o.score === undefined ? 80 : o.score;
  await insert(env, "sdr_mh_domains", {
    domain, workspace: ws, lane: mhLaneFor(ws, domain), mailboxes: 1, rated: 1,
    score, level: levelFor(score === null ? null : Number(score)), spf: "pass", dkim: "pass", dmarc: "pass",
    updated_at: ago(5), ...o,
  });
}

/** A domain plus mailboxes with the given scores (null = unrated). */
export async function seedDomainWith(env: Env, domain: string, scores: (number | null)[], o: Seed = {}): Promise<string[]> {
  const rated = scores.filter((s) => s !== null) as number[];
  const score = rated.length ? Math.round(rated.reduce((a, b) => a + b, 0) / rated.length) : null;
  await seedDomain(env, domain, { score, mailboxes: scores.length, rated: rated.length, ...o });
  const emails: string[] = [];
  for (let i = 0; i < scores.length; i++) {
    const email = `m${i}@${domain}`;
    emails.push(email);
    await seedMailbox(env, email, { workspace: o.workspace ?? "westpeak", score: scores[i] });
  }
  return emails;
}

/** A finished (default complete) sweep; every keyed workspace done/ok unless overridden. */
export async function seedSweepDone(
  env: Env, finishedAgoMin = 5, ws: Record<string, { phase?: string; state?: string; http_status?: number }> = {},
  status = "complete",
): Promise<number> {
  const workspaces = Object.fromEntries(MH_WORKSPACES.map((w) => [w, {
    phase: "done", state: "ok",
    lane: mhLaneFor(w), accounts: 10, http_status: null, ...ws[w],
  }]));
  return insert(env, "sdr_mh_sweeps", {
    started_at: ago(finishedAgoMin + 3), finished_at: ago(finishedAgoMin), status,
    cursor_json: JSON.stringify({ window_end: dayAgo(0), workspaces }),
  });
}

export async function seedEvent(env: Env, o: Seed): Promise<number> {
  return insert(env, "sdr_mh_events", { at: ago(1), kind: "level_red", severity: "damage", detail: "x", shadow: 0, ...o });
}

export async function seedGuard(env: Env, o: Seed): Promise<number> {
  return insert(env, "sdr_mh_guard_events", {
    created_at: ago(1), guard: "right_mailbox", mode: "shadow", decision: "would_block", workspace: "westpeak",
    agent: "westi", lane: "westi", deal_id: 88123, eaccount: "igor.v@westpeak.example", expected: "mark@bryt.example", ...o,
  });
}

export async function seedSentReply(env: Env, sent: 0 | 1): Promise<number> {
  return insert(env, "sdr_sent_replies", {
    workspace: "westpeak", reply_to_uuid: `u${Math.random()}`, eaccount: "igor.v@westpeak.example", body_sha: "x",
    guard_action: sent ? "send" : "refused", sent, created_at: ago(1),
  });
}

export async function seedHistory(env: Env, scope: string, key: string, day: string, score: number | null, level?: string): Promise<void> {
  await insert(env, "sdr_mh_history", { scope, key, day, score, level: level ?? levelFor(score) });
}

/** UI-RT-002 / DRILL-INT-013: every fetch to anything but the Miniflare
 *  loopback is recorded and THROWS (so a route that tried would 503, not
 *  pass quietly). Install AFTER createAuthHarness / stubInstantly. */
export function trapOutbound(): string[] {
  const seen: string[] = [];
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const host = new URL(raw).hostname;
    if (host === "127.0.0.1" || host === "localhost" || host === "[::1]") return previous(input as RequestInfo, init);
    seen.push(`${(init?.method ?? "GET").toUpperCase()} ${raw}`);
    throw new Error(`unexpected outbound call from a mailbox route: ${raw}`);
  });
  return seen;
}
