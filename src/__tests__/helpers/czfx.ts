// Outbound Deck Customizer test fixtures: a raw-CSV upload as an admin, the
// host's bearer calls, and generated BuiltWith files / host rows.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SESSION_COOKIE } from "../../types";
import { ORIGIN } from "./auth";
import type { Harness } from "./harness";

export const CZ_TOKEN = "test-leadgen-token";
const FX = join(__dirname, "..", "fixtures", "customizer");
export const BW_HEADER = readFileSync(join(FX, "bw-header.csv"), "utf8");
export const SL_HEADER = readFileSync(join(FX, "sl-header.csv"), "utf8");
/** Rue's SDR lead list shape (blank headers A/C/D), synthetic rows. */
export const RUE_CSV = readFileSync(join(FX, "rue-source.csv"), "utf8");
const BW_COLS = BW_HEADER.replace(/^﻿/, "").trim().split(",");

/** A BuiltWith export with `n` data rows (Domain + Emails filled). */
export function bwCsv(n: number): string {
  const lines = [BW_HEADER.trimEnd()];
  for (let i = 0; i < n; i++) {
    lines.push(BW_COLS.map((c) => (c === "Domain" ? `shop${i}.com` : c === "Emails" ? `a${i}@shop${i}.com` : c === "Company Name" ? `"Shop ${i}, Inc"` : "")).join(","));
  }
  return `${lines.join("\r\n")}\r\n`;
}

export function upload(h: Harness, cookie: string | null, csv: string, profile = "plq", filename = "bw.csv"): Promise<Response> {
  return h.fetch(new Request(`${ORIGIN}/api/customizer/jobs?profile=${profile}&filename=${encodeURIComponent(filename)}`, {
    method: "POST",
    headers: { "Content-Type": "text/csv", ...(cookie ? { Cookie: `${SESSION_COOKIE}=${cookie}` } : {}) },
    body: csv,
  }));
}

/** A bearer call on /api/ingest/customizer/<path>. */
export function host(h: Harness, method: string, path: string, body?: unknown, token: string | null = CZ_TOKEN): Promise<Response> {
  return h.fetch(new Request(`${ORIGIN}/api/ingest/customizer/${path}`, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json" },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  }));
}

export const GOOD_EXAMPLES = "We recently worked with Acme Rings and Bolt Jewelry";

/** One host NormalizedRow; loadable unless overridden. */
export function hostRow(idx: number, o: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    idx, company: `Shop ${idx}`, website: `https://www.shop${idx}.com`, email: `a${idx}@shop${idx}.com`, first_name: "Jane",
    services: "engraved jewelry", examples: GOOD_EXAMPLES, elv_result: "ok", dnc: false, raw: { Vertical: "Retail" }, ...o,
  };
}

export async function json<T = Record<string, unknown>>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

/** A session call on /api/customizer/<path> (same-origin, so writes pass sameOriginWrite). */
export function czApi(h: Harness, cookie: string | null, method: string, path: string, body?: unknown): Promise<Response> {
  return h.fetch(new Request(`${ORIGIN}/api/customizer/${path}`, {
    method,
    headers: {
      ...(cookie ? { Cookie: `${SESSION_COOKIE}=${cookie}` } : {}),
      ...(method === "GET" ? {} : { Origin: ORIGIN, "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
}

/** Insert `n` rows for a job straight into D1 (bulk, for download/prune tests). */
export async function seedRows(h: Harness, jobId: string, n: number, o: { review?: string; loadable?: number } = {}): Promise<void> {
  for (let start = 0; start < n; start += 500) {
    const rows = Array.from({ length: Math.min(500, n - start) }, (_, i) => ({ idx: start + i, email: `r${start + i}@x${start + i}.com` }));
    await h.env.DB.prepare(
      `INSERT INTO lg_cz_rows (job_id, seq, idx, company, email, services, loadable, review)
       SELECT ?1, ?2, json_extract(value, '$.idx'), 'Co, "' || json_extract(value, '$.idx') || '"', json_extract(value, '$.email'), 'svc', ?3, ?4
       FROM json_each(?5)`,
    ).bind(jobId, start / 500, o.loadable ?? 1, o.review ?? "pending", JSON.stringify(rows)).run();
  }
}
