// Helpers for the AI reply drafts E2E specs (plan 2.11).
//
// The suite runs WITHOUT the stub agent: a spec plays each outside party
// itself, so every step is explicit and nothing depends on a timer.
//   postReply()      Instantly's webhook listener: bearer POST /api/ingest/reply-sla
//   agentCallback()  the JetHatch agent: bearer POST /api/ingest/ai-draft
//   cards() / jhKnob() / resetJh()   scripts/jethatch-dev-stub.py (E2E_JH_STUB_URL)
//   reseedAiDrafts() scripts/seed-aidrafts.mjs again, at the current time
//   draftsFor()      the sdr_ai_drafts rows of one reply, through d1()
// Time moves only by back-dating rows through d1() (d1.mjs), never a Worker
// hook. The two bearer values are the fake ones run.sh writes, and they differ.
//
// Every spec that changes shared state ends with
// reseedAiDrafts() + resetJh() + resetStub() (plan risk R9).

import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { d1 } from "./d1.mjs";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const BASE = () => process.env.E2E_BASE_URL || "http://127.0.0.1:8787";
const JH = () => process.env.E2E_JH_STUB_URL || "http://127.0.0.1:8798";
export const INGEST_TOKEN = "e2e-ingest-token";
export const AIDRAFT_TOKEN = "e2e-aidraft-token";

/** A session-less bearer POST (fresh context, no cookies). -> {status, body}. */
async function bearerPost(playwright, path, token, data) {
  const ctx = await playwright.request.newContext({ baseURL: BASE() });
  try {
    const res = await ctx.post(path, { headers: { authorization: `Bearer ${token}` }, data });
    return { status: res.status(), body: await res.json().catch(() => null) };
  } finally {
    await ctx.dispose();
  }
}

/** A lead's reply as the listener reports it. Use a lead on the `.example`
 *  TLD: that is what reseedAiDrafts() cleans up. `received_at` defaults to now. */
export function postReply(playwright, reply) {
  return bearerPost(playwright, "/api/ingest/reply-sla", INGEST_TOKEN,
    { workspace: "westpeak", received_at: new Date().toISOString(), ...reply });
}

/** The agent's answer: {draft_id, draft_token, status: "drafted"|"failed", body_text?, kb_used?, error?, notes?}. */
export const agentCallback = (playwright, body) => bearerPost(playwright, "/api/ingest/ai-draft", AIDRAFT_TOKEN, body);

/** The per-draft token of a row (src/aidraft.ts draftTokenFor), for a seeded
 *  row whose card the stub never saw. */
export function draftToken(deadlineId, createdAt) {
  return createHmac("sha256", AIDRAFT_TOKEN).update(`aidraft-v1|${deadlineId}|${createdAt}`).digest("base64url");
}

/** {draft_id, draft_token} as written on a card description. */
export function cardBrief(description) {
  const line = (k) => (String(description).match(new RegExp(`^${k}:[ \\t]*(\\S+)[ \\t]*$`, "m")) || [])[1] ?? null;
  return { draft_id: Number(line("draft_id")), draft_token: line("draft_token") };
}

async function jh(path, init) {
  const res = await fetch(JH() + path, init);
  if (!res.ok) throw new Error(`jethatch stub ${path}: HTTP ${res.status}`);
  return res.json();
}

/** Every card the Worker created: [{card, request, auto}]. */
export const cards = async () => (await jh("/_cards")).data;

/** /_knobs?<params>, e.g. jhKnob({ fail_cards: "503" }) (sticky until "ok"). */
export const jhKnob = (params) => jh("/_knobs?" + new URLSearchParams(params).toString());

/** Forget the cards, the knobs and the recorded session posts. */
export async function resetJh() {
  await jhKnob({ reset: "1" });
  await jh("/_reset", { method: "POST" });
}

/** Seed again at the current time. Flags: "--empty" (first run), "--on"
 *  (master switch on). Only fixture rows are replaced; sessions survive. */
export function reseedAiDrafts(flags = []) {
  const state = process.env.E2E_STATE;
  if (!state) throw new Error("E2E_STATE is not set (run through e2e/playwright/run.sh)");
  const out = dirname(state);
  const opts = { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] };
  execFileSync(process.execPath, [resolve(ROOT, "scripts/seed-aidrafts.mjs"), `--out=${out}`, ...flags], opts);
  execFileSync(process.execPath, [resolve(ROOT, "node_modules/wrangler/bin/wrangler.js"), "d1", "execute", "outbound-deck",
    "--local", "--persist-to", state, "--file", resolve(out, "seed-aidrafts.sql")], opts);
}

/** The draft attempts of one reply row, oldest first. */
export function draftsFor(deadlineId) {
  return d1(`SELECT id, attempt, "trigger" AS trigger_kind, status, error, guard_state, card_id, card_number, draft_text,
    used_at, used_edited, create_attempts, created_at, updated_at FROM sdr_ai_drafts
    WHERE deadline_id = ${Number(deadlineId) || 0} ORDER BY attempt`);
}
