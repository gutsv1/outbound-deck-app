// EmailListVerify bulk client for Lead Automation (Phase 2, task 15, AD-8).
//
// WHY THIS FILE EXISTS. Nothing reaches Instantly unless EmailListVerify (ELV)
// answered exactly "ok" for it. ELV bulk is asynchronous (upload a file, poll
// until finished, download the results, up to LA_ELV_WAIT_MINUTES), so the
// engine drives it across minute ticks and persists the list id; this module
// is just the three calls, ported from scripts/leadgate/lg_elv.py (the
// leadgen host's working client, same shared account, GAP-3):
//
//   1. elvUpload    POST /api/verifyApiFile           multipart file_contents
//                   (CSV "email\n..."), quality=standard -> list id (text)
//   2. elvProgress  GET  /api/maillists/<id>/progress -> {status: "finished" |
//                   "error" | anything else = still running}
//   3. elvDownload  GET  /api/maillists/<id>?format=csv&addEmail=true
//                   -> CSV with an "email" (or "ELV Email") and an
//                   "ELV Result" column
//
// Rules:
//   - NEVER THROWS. Every failure is a spec 6.3 code. Only elv_unavailable
//     (network, timeout, 408/429/5xx) is retryable (elvRetryable()).
//   - FAILS CLOSED (R-4). Unset key -> elv_unconfigured, nothing sent. An
//     address missing from the result file, or with an unreadable result, is
//     "error". Only the exact string "ok" verifies (lacore elvVerified):
//     ok_for_all (catch-all), unknown, "OK" ... never do.
//   - OUT OF CREDITS IS ITS OWN CODE. ELV answers 403 NOT_ENOUGH_CREDIT on
//     upload (seen live 2026-09-29), so elv_out_of_credits is terminal and
//     alerts instead of looking like a bad key.
//   - THE KEY NEVER LEAVES IN A URL. It goes in the x-api-key header only, and
//     every detail string is passed through the key strip + lacore
//     redactSecrets (URLs, key=/token=/Bearer values) before it is returned,
//     because details end up in failure_reason, D1 and Slack. No logging here.
// Tests never reach the real host: ELV_API_BASE points at a vitest stub or
// scripts/builtwith-dev-stub.py (ELV half).

import { elvVerified, redactSecrets } from "./lacore";
import {
  ELV_API_BASE_DEFAULT, ELV_FETCH_TIMEOUT_MS, ELV_RESULT_MAX_BYTES, ELV_UPLOAD_MAX_EMAILS, type Env,
} from "./types";

export type ElvErrorCode =
  | "elv_unconfigured" | "elv_auth" | "elv_out_of_credits" | "elv_unavailable" | "elv_bad_response";
export type ElvFail = { ok: false; code: ElvErrorCode; status: number | null; detail: string };
export type ElvUploadResult = { ok: true; list_id: string; emails: string[] } | ElvFail;
export type ElvProgressResult =
  | { ok: true; finished: boolean; status: string; percent: number | null } | ElvFail;
export interface ElvResults {
  /** Every requested address -> ELV result; absent or unreadable = "error". */
  results: Record<string, string>;
  /** Addresses whose result is exactly "ok", sorted. */
  verified: string[];
  /** Result -> number of requested addresses. */
  counts: Record<string, number>;
  /** Requested addresses the file did not contain (counted as "error"). */
  missing: number;
}
export type ElvDownloadResult = ({ ok: true } & ElvResults) | ElvFail;

/** Only elv_unavailable is worth another attempt (engine retry ladder). */
export const elvRetryable = (code: ElvErrorCode): boolean => code === "elv_unavailable";

const EMAIL_RE = /^[^\s@,;"'<>]{1,64}@[^\s@,;"'<>]+\.[^\s@,;"'<>]+$/;
const LIST_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const RESULT_RE = /^[a-z_]{1,40}$/;
const CREDIT_RE = /not[_ ]enough[_ ]credit|insufficient[_ ]credit|out of credit|no credits?\b/i;

const fail = (code: ElvErrorCode, status: number | null, detail: string): ElvFail =>
  ({ ok: false, code, status, detail: detail.slice(0, 200) });

const isSet = (k: string | undefined | null): k is string => typeof k === "string" && k.trim().length > 0;

/** Upstream text and fetch errors can echo the key or the URL: strip the
 *  literal key first, then lacore's URL / credential redaction. */
function clean(env: Env, text: string): string {
  const key = env.ELV_API_KEY?.trim();
  const out = key ? String(text).split(key).join("<redacted>") : String(text);
  return redactSecrets(out).replace(/\s+/g, " ").trim().slice(0, 200);
}

/** Lowercased, trimmed, de-duplicated, sorted; anything that is not one plain
 *  address (or could break the CSV line) is dropped, so it later comes back
 *  as "error" (missing from the file). Pure. */
export function normaliseEmails(emails: readonly unknown[]): string[] {
  const out = new Set<string>();
  for (const e of emails ?? []) {
    const s = typeof e === "string" ? e.trim().toLowerCase() : "";
    if (s.length <= 254 && EMAIL_RE.test(s)) out.add(s);
  }
  return [...out].sort();
}

/** RFC 4180 rows (quoted fields, "" escapes, CRLF or LF). Pure. */
function csvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += ch;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

/** A result file -> {email: result} for the requested addresses, or null
 *  when the file is unreadable (no header with an email and an "ELV Result"
 *  column). A row whose result is not a plain lowercase word becomes "error";
 *  when one address appears twice, a non-ok answer wins. Pure; the fixtures
 *  src/__tests__/fixtures/elv-result-*.csv go through here. */
export function parseResultFile(raw: string, emails: readonly string[]): (ElvResults & { rows: number; credit_rows: number }) | null {
  const rows = csvRows(String(raw ?? "").replace(/^﻿/, ""));
  if (rows.length === 0) return null;
  const head = rows[0].map((h) => h.trim().toLowerCase());
  let ei = head.indexOf("email");
  if (ei < 0) ei = head.indexOf("elv email");
  const ri = head.indexOf("elv result");
  if (ei < 0 || ri < 0) return null;
  const seen = new Map<string, string>();
  let creditRows = 0;
  for (const r of rows.slice(1)) {
    const em = String(r[ei] ?? "").trim().toLowerCase();
    if (!em) continue;
    const v = String(r[ri] ?? "").trim();
    const res = RESULT_RE.test(v) ? v : "error";
    if (res === "error_credit") creditRows++;
    const prev = seen.get(em);
    if (prev === undefined || elvVerified(prev)) seen.set(em, res);
  }
  const results: Record<string, string> = {};
  const counts: Record<string, number> = {};
  const verified: string[] = [];
  let missing = 0;
  for (const e of normaliseEmails(emails)) {
    const got = seen.get(e);
    if (got === undefined) missing++;
    const res = got ?? "error";
    results[e] = res;
    counts[res] = (counts[res] ?? 0) + 1;
    if (elvVerified(res)) verified.push(e);
  }
  return { results, verified, counts, missing, rows: rows.length - 1, credit_rows: creditRows };
}

/** Non-2xx status (+ body) -> code. Out of credits is checked first: ELV
 *  sends it as a 403, which would otherwise read as a refused key. */
function statusCode(status: number, body: string): ElvErrorCode {
  if (status === 402 || CREDIT_RE.test(body)) return "elv_out_of_credits";
  if (status === 401 || status === 403) return "elv_auth";
  if (status === 408 || status === 429 || status >= 500) return "elv_unavailable";
  return "elv_bad_response";
}

function deadline(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(ELV_FETCH_TIMEOUT_MS);
  if (!signal) return timeout;
  const any = (AbortSignal as unknown as { any?: (s: AbortSignal[]) => AbortSignal }).any;
  return typeof any === "function" ? any.call(AbortSignal, [signal, timeout]) : signal;
}

/** The single send path: key in the x-api-key header, never in the URL.
 *  Returns the 2xx body, or the mapped failure. Never throws. */
async function call(
  env: Env, path: string, init: { method: "GET" | "POST"; body?: FormData }, signal?: AbortSignal,
): Promise<{ ok: true; status: number; raw: string } | ElvFail> {
  const base = (env.ELV_API_BASE || ELV_API_BASE_DEFAULT).replace(/\/+$/, "");
  let res: Response;
  try {
    res = await fetch(base + path, {
      method: init.method,
      headers: { "x-api-key": String(env.ELV_API_KEY).trim(), Accept: "application/json, text/csv, text/plain" },
      body: init.body,
      signal: deadline(signal),
    });
  } catch (err) {
    return fail("elv_unavailable", null, `network: ${clean(env, String(err))}`);
  }
  const len = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(len) && len > ELV_RESULT_MAX_BYTES) {
    return fail(res.ok ? "elv_bad_response" : statusCode(res.status, ""), res.status, `too_large: ${len}`);
  }
  let raw: string;
  try {
    raw = await res.text();
  } catch (err) {
    return fail("elv_unavailable", res.status, `read: ${clean(env, String(err))}`);
  }
  if (!res.ok) return fail(statusCode(res.status, raw), res.status, `http_${res.status}: ${clean(env, raw)}`);
  // A 2xx that still says "not enough credit" is the same terminal answer.
  if (CREDIT_RE.test(raw.slice(0, 2000)) && !/elv result/i.test(raw.slice(0, 500))) {
    return fail("elv_out_of_credits", res.status, clean(env, raw));
  }
  if (raw.length > ELV_RESULT_MAX_BYTES) return fail("elv_bad_response", res.status, `too_large: ${raw.length}`);
  return { ok: true, status: res.status, raw };
}

const checkKey = (env: Env): ElvFail | null =>
  isSet(env.ELV_API_KEY) ? null : fail("elv_unconfigured", null, "ELV_API_KEY unset");

/** Call 1: upload the addresses as one bulk list. `tag` names the file
 *  (la_<tag>.csv, e.g. the run id). Returns ELV's list id, which the engine
 *  persists and reuses for progress and download, and the exact addresses
 *  sent (normalised). Single shot, never retried here: a retry after a lost
 *  answer would submit (and pay for) the list twice. */
export async function elvUpload(
  env: Env, emails: readonly string[], tag: string, signal?: AbortSignal,
): Promise<ElvUploadResult> {
  const missingKey = checkKey(env);
  if (missingKey) return missingKey;
  const list = normaliseEmails(emails);
  if (list.length === 0 || list.length > ELV_UPLOAD_MAX_EMAILS) {
    return fail("elv_bad_response", null, `invalid_argument: ${list.length} emails`);
  }
  const name = `la_${String(tag ?? "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40) || "run"}.csv`;
  const form = new FormData();
  form.append("file_contents", new Blob([`email\n${list.join("\n")}\n`], { type: "text/csv" }), name);
  form.append("quality", "standard");
  const r = await call(env, "/api/verifyApiFile", { method: "POST", body: form }, signal);
  if (!r.ok) return r;
  const id = r.raw.trim().replace(/^"(.*)"$/, "$1").trim();
  if (!LIST_ID_RE.test(id)) return fail("elv_bad_response", r.status, `bad_list_id: ${clean(env, r.raw)}`);
  return { ok: true, list_id: id, emails: list };
}

/** Call 2: one progress read. finished=true only for status "finished";
 *  ELV's "error" status is elv_bad_response (the list is dead); anything
 *  else is still running. The 25-minute wall is the engine's (elv_timeout). */
export async function elvProgress(env: Env, listId: string, signal?: AbortSignal): Promise<ElvProgressResult> {
  const missingKey = checkKey(env);
  if (missingKey) return missingKey;
  if (typeof listId !== "string" || !LIST_ID_RE.test(listId)) return fail("elv_bad_response", null, "invalid_argument: list id");
  const r = await call(env, `/api/maillists/${encodeURIComponent(listId)}/progress`, { method: "GET" }, signal);
  if (!r.ok) return r;
  let p: unknown;
  try { p = JSON.parse(r.raw); } catch { p = undefined; }
  if (!p || typeof p !== "object" || Array.isArray(p)) return fail("elv_bad_response", r.status, `progress_not_json: ${clean(env, r.raw)}`);
  const o = p as Record<string, unknown>;
  const status = typeof o.status === "string" ? o.status.trim().toLowerCase().slice(0, 40) : "";
  if (!status) return fail("elv_bad_response", r.status, "progress_no_status");
  if (status === "error") return fail("elv_bad_response", r.status, "list_status_error");
  const pct = Number(o.progress ?? o.percent);
  return { ok: true, finished: status === "finished", status, percent: Number.isFinite(pct) ? pct : null };
}

/** Call 3: download the finished list and map EVERY requested address to a
 *  result ("error" when absent or unreadable). An unreadable file is
 *  elv_bad_response; a file where every row is ELV's "error_credit" is
 *  elv_out_of_credits. `emails` = elvUpload's `emails`. */
export async function elvDownload(
  env: Env, listId: string, emails: readonly string[], signal?: AbortSignal,
): Promise<ElvDownloadResult> {
  const missingKey = checkKey(env);
  if (missingKey) return missingKey;
  if (typeof listId !== "string" || !LIST_ID_RE.test(listId)) return fail("elv_bad_response", null, "invalid_argument: list id");
  const q = "?format=csv&addEmail=true";
  const r = await call(env, `/api/maillists/${encodeURIComponent(listId)}${q}`, { method: "GET" }, signal);
  if (!r.ok) return r;
  const parsed = parseResultFile(r.raw, emails);
  if (!parsed) return fail("elv_bad_response", r.status, `unreadable_file: ${clean(env, r.raw.slice(0, 120))}`);
  if (parsed.rows > 0 && parsed.credit_rows === parsed.rows) {
    return fail("elv_out_of_credits", r.status, "every row error_credit");
  }
  const { results, verified, counts, missing } = parsed;
  return { ok: true, results, verified, counts, missing };
}
