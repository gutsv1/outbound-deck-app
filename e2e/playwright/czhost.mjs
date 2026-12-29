// Simulated leadgen host for the Customizer pull protocol (CZH-E2E-001).
// Bearer calls against wrangler dev with LEADGEN_INGEST_TOKEN=e2e-token
// (run.sh env-file), plus a local-R2 reader for the persisted dev bucket,
// a generic czhost() caller and a BuiltWith CSV generator for uploads (CZR-E2E).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const WRANGLER = resolve(ROOT, "node_modules/wrangler/bin/wrangler.js");
const BASE = process.env.E2E_BASE_URL || "http://127.0.0.1:8787";
export const HOST_TOKEN = process.env.E2E_LEADGEN_TOKEN || "e2e-token";
const P = "/api/ingest/customizer";

async function call(method, path, { json, body, headers = {} } = {}) {
  const res = await fetch(`${BASE}${P}${path}`, {
    method,
    headers: { authorization: `Bearer ${HOST_TOKEN}`, ...(json !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    body: json !== undefined ? JSON.stringify(json) : body,
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* csv body */ }
  return { status: res.status, data, text, bytes: Buffer.from(text, "utf8") };
}

export const claim = (host = "e2e-host", running = 0) => call("POST", "/claim", { json: { host, running } });
export async function input(id) {
  const res = await fetch(`${BASE}${P}/jobs/${id}/input`, { headers: { authorization: `Bearer ${HOST_TOKEN}` } });
  return { status: res.status, type: res.headers.get("content-type"), bytes: Buffer.from(await res.arrayBuffer()) };
}
export const progress = (id, stage, done, total) => call("POST", `/jobs/${id}/progress`, { json: { stage, done, total } });
export const rows = (id, seq, list) => call("POST", `/jobs/${id}/rows`, { json: { seq, rows: list } });
export const result = (id, csv) => call("PUT", `/jobs/${id}/result`, { body: csv, headers: { "content-type": "text/csv" } });
export const complete = (id, payload) => call("POST", `/jobs/${id}/complete`, { json: payload });

/** An object from the local dev bucket (same persisted state as wrangler dev), or null. */
export function r2Get(key, bucket = "outbound-deck-media") {
  const state = process.env.E2E_STATE;
  if (!state) throw new Error("E2E_STATE is not set (run through e2e/playwright/run.sh)");
  try {
    return execFileSync(process.execPath, [WRANGLER, "r2", "object", "get", `${bucket}/${key}`, "--local",
      "--persist-to", state, "--pipe"], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
  } catch {
    return null;
  }
}

export const CZ_TOKEN = HOST_TOKEN;
const HEADER = readFileSync(new URL("../../src/__tests__/fixtures/customizer/bw-header.csv", import.meta.url), "utf8")
  .replace(/^\ufeff/, "").trim();
const COLS = HEADER.split(",");

/** A BuiltWith export with `n` rows (Domain + Emails + Company Name filled). */
export function bwCsv(n) {
  const cell = (c, i) => (c === "Domain" ? `shop${i}.com` : c === "Emails" ? `a${i}@shop${i}.com` : c === "Company Name" ? `Shop ${i}` : "");
  return [HEADER, ...Array.from({ length: n }, (_, i) => COLS.map((c) => cell(c, i)).join(","))].join("\r\n") + "\r\n";
}

/** One host call; resolves to {status, body}. */
export async function czhost(method, path, body) {
  const res = await fetch(`${BASE}${P}/${path}`, {
    method,
    headers: { Authorization: `Bearer ${HOST_TOKEN}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

/** One host NormalizedRow, loadable unless overridden (examples follow plan A14). */
export function czRow(idx, o = {}) {
  return {
    idx, company: `Shop ${idx}`, website: `shop${idx}.com`, email: `a${idx}@shop${idx}.com`, first_name: "Jane",
    services: "engraved jewelry", examples: "We recently worked with Acme Rings and Bolt Jewelry", elv_result: "ok", dnc: false, raw: {}, ...o,
  };
}

/** Upload (as the signed-in page) -> claim -> rows -> complete. Resolves to the ready job id. */
export async function czReadyJob(page, rows, filename = "bw_review.csv") {
  const up = await page.request.post(`/api/customizer/jobs?profile=plq&filename=${encodeURIComponent(filename)}`, {
    headers: { "Content-Type": "text/csv", Origin: BASE }, data: bwCsv(rows.length),
  });
  if (up.status() !== 201) throw new Error(`upload ${up.status()}`);
  const { job } = (await czhost("POST", "claim", { host: "e2e", running: 0 })).body;
  let seq = 0;
  for (let i = 0; i < rows.length; i += 500, seq++) await czhost("POST", `jobs/${job.id}/rows`, { seq, rows: rows.slice(i, i + 500) });
  const done = await czhost("POST", `jobs/${job.id}/complete`, { ok: true, rows: rows.length, chunks: seq });
  if (done.body.state !== "ready") throw new Error(`complete ${JSON.stringify(done.body)}`);
  return job.id;
}
