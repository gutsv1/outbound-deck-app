// Fixtures shared by the mhsweep*.test.ts suites. Instantly
// is always helpers/instantlystub.ts (GET only; writes throw and are
// recorded -- every suite asserts nonGetCalls(calls) is empty, R1).
import type { Env } from "../../types";
import type { Harness } from "./harness";
import { stubDoh } from "./dohstub";
import { rawAccount, rawDaily, stubInstantly, type IxCall, type IxStubOpts } from "./instantlystub";

/** Fresh Miniflare per case; heavy fleets need more than the 5 s default. */
export const SLOW = 60_000;

export const KEYS: Record<string, string> = {
  westpeak: "ixk-SECRET-wp", salescanyon: "ixk-SECRET-sc", pelicaniq: "ixk-SECRET-pq",
  salescanyon_ws2: "ixk-SECRET-ws2",
};
/** The MH workspaces (keyed by default). salescanyon_ws2 keeps a key in
 *  KEYS only to prove a keyed ws2 is still never swept (2026-11-02). */
export const KEYED = Object.keys(KEYS).filter((ws) => ws !== "salescanyon_ws2");
/** Workspace i's share of a fleet of `total` over KEYED (remainder first),
 *  so the shares always add up to `total` (6,200 / 3 is not whole). */
export const share = (total: number, i: number): number =>
  Math.floor(total / KEYED.length) + (i < total % KEYED.length ? 1 : 0);
const BY_KEY = Object.fromEntries(Object.entries(KEYS).map(([ws, k]) => [k, ws]));

export const T0 = new Date("2026-11-01T12:00:00.000Z");
export const at = (min: number, base = T0) => new Date(base.getTime() + min * 60_000);

/** Env with INSTANTLY_KEY_<WS> for the given workspaces (default the three MH workspaces). */
export function mhEnv(h: Harness, wss: string[] = KEYED, extra: Record<string, unknown> = {}): Env {
  const keys = Object.fromEntries(wss.map((ws) => [`INSTANTLY_KEY_${ws.toUpperCase()}`, KEYS[ws]]));
  return { ...h.env, ...keys, ...extra } as Env;
}

const pad = (i: number) => String(i).padStart(4, "0");
/** `n` accounts per workspace: m0001@<ws>-d<k>.test (3 domains each). */
export function fleet(counts: Record<string, number>): Record<string, Record<string, unknown>[]> {
  const out: Record<string, Record<string, unknown>[]> = {};
  for (const [ws, n] of Object.entries(counts)) {
    out[ws] = Array.from({ length: n }, (_, i) => rawAccount(`m${pad(i + 1)}@${ws.replace("_", "")}-d${i % 3}.test`));
  }
  return out;
}

/** Two days per mailbox inside the 7-day window ending 2026-11-01 (10 sent,
 *  1 bounced each) and one day outside it, which must not count. */
export function dailyFor(accounts: Record<string, Record<string, unknown>[]>): Record<string, Record<string, unknown>[]> {
  const out: Record<string, Record<string, unknown>[]> = {};
  for (const [ws, list] of Object.entries(accounts)) {
    out[ws] = list.flatMap((a) => [
      rawDaily(String(a.email), "2026-10-26", 10, 1),
      rawDaily(String(a.email), "2026-11-01", 10, 1),
      rawDaily(String(a.email), "2026-10-25", 99, 99),
    ]);
  }
  return out;
}

/** Also installs a DoH stub that answers 503 to every name (TASK-004-011:
 *  the tick now checks due domains), so no suite reaches real DNS and the
 *  DNS state stays `unknown` (no score penalty, C4). A suite that cares
 *  calls stubDoh() AFTER this; the later stub answers first. */
export function stubFleet(accounts: Record<string, Record<string, unknown>[]>, opts: Partial<IxStubOpts> = {}): IxCall[] {
  stubDoh({}, { fallback: 503 });
  return stubInstantly({ workspaces: BY_KEY, accounts, daily: dailyFor(accounts), ...opts });
}

/** Instantly reads made by the sweep (the key guard's api-keys GET excluded). */
// The hourly A/B Tests snapshot (sc-00001) rides the */10 audit slot and reads
// campaigns/analytics + leads/list -- paths the mailbox sweep never calls. They
// are not sweep traffic, so they are excluded here like the key guard.
// The Cold Emailing Campaigns sync (audit slot) also reads campaigns, their
// daily analytics and single campaigns -- not sweep traffic either.
const AB_READ_PATHS = new Set(["/api/v2/campaigns/analytics", "/api/v2/leads/list", "/api/v2/campaigns", "/api/v2/campaigns/analytics/daily"]);
const isCampaignRead = (p: string) => AB_READ_PATHS.has(p) || /^\/api\/v2\/campaigns\/[0-9a-f-]{36}$/i.test(p);
export const sweepCalls = (calls: IxCall[]) => calls.filter((c) => c.path !== "/api/v2/api-keys" && !isCampaignRead(c.path));
export const callsFor = (calls: IxCall[], ws: string) => sweepCalls(calls).filter((c) => c.ws === ws);
export const accountPages = (calls: IxCall[]) => sweepCalls(calls).filter((c) => c.path === "/api/v2/accounts");
export const analyticsReqs = (calls: IxCall[]) => sweepCalls(calls).filter((c) => c.path.endsWith("/analytics/daily"));

export interface SweepRec {
  id: number; started_at: string; finished_at: string | null; status: string; calls: number; notes: string | null;
  cursor: { window_end: string; lease_by?: string | null; lease_until?: string | null; workspaces: Record<string, Record<string, unknown>> };
}

export async function sweeps(env: Env): Promise<SweepRec[]> {
  const r = await env.DB.prepare("SELECT * FROM sdr_mh_sweeps ORDER BY id").all<Record<string, unknown>>();
  return (r.results ?? []).map((x) => ({ ...(x as unknown as SweepRec), cursor: JSON.parse(String(x.cursor_json)) }));
}

export async function mailboxes(env: Env, ws?: string): Promise<Record<string, unknown>[]> {
  const q = ws
    ? env.DB.prepare("SELECT * FROM sdr_mh_mailboxes WHERE workspace = ? ORDER BY email").bind(ws)
    : env.DB.prepare("SELECT * FROM sdr_mh_mailboxes ORDER BY email");
  return (await q.all<Record<string, unknown>>()).results ?? [];
}

export async function events(env: Env): Promise<Record<string, unknown>[]> {
  return (await env.DB.prepare("SELECT * FROM sdr_mh_events ORDER BY id").all<Record<string, unknown>>()).results ?? [];
}

export async function dayCalls(env: Env, ws: string, day = "2026-11-01"): Promise<number | null> {
  const r = await env.DB.prepare("SELECT calls FROM sdr_mh_calls WHERE workspace = ? AND day = ?").bind(ws, day).first<{ calls: number }>();
  return r?.calls ?? null;
}

export async function setDayCalls(env: Env, ws: string, calls: number, day = "2026-11-01"): Promise<void> {
  await env.DB.prepare("INSERT INTO sdr_mh_calls (workspace, day, calls) VALUES (?, ?, ?) ON CONFLICT(workspace, day) DO UPDATE SET calls = excluded.calls")
    .bind(ws, day, calls).run();
}

/** Insert a sweep row directly (lifecycle boundaries). */
export async function seedSweep(env: Env, startedAt: Date, status = "running", cursor = "{}", finishedAt: Date | null = null): Promise<number> {
  const r = await env.DB.prepare("INSERT INTO sdr_mh_sweeps (started_at, finished_at, status, cursor_json) VALUES (?, ?, ?, ?) RETURNING id")
    .bind(startedAt.toISOString(), finishedAt?.toISOString() ?? null, status, cursor).first<{ id: number }>();
  return r!.id;
}
