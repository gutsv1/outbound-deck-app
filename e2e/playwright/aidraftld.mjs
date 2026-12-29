// Lead Dashboard page helpers for the AI reply drafts E2E specs
// (TASK-004-012: aidrafts.drafts.spec.ts and aidrafts.states.spec.ts).
//
// The selectors of public/leaddashboard.js live here once, so a markup
// change is fixed in one place. The outside parties are still played through
// aidraft.mjs: these helpers only pick WHICH card or seeded row to answer.

import { expect } from "@playwright/test";
import { agentCallback, cardBrief, cards, draftToken, draftsFor, postReply } from "./aidraft.mjs";
import { posted } from "./stub.mjs";

// Texts the reply guard is known to allow (handoff, TASK-004-007 / 008).
export const TEXT_OK = "Hi,\n\nThanks for the reply. Happy to answer any questions here.\n\nBest,\nSam";
export const TEXT_EDITED = TEXT_OK.replace("Happy to answer", "Glad to answer");
export const MAILBOX = { westpeak: "dan.price@westpeakgrowth.example", pelicaniq: "tom.byrne@plqoutreach.example" };
// Reply ids of scripts/aidseed/leads.mjs, by draft state.
export const SEEDED = { ready: 900001, drafting: 900002, queued: 900003, refused: 900004, failed: 900005, timedOut: 900006, none: 900009 };
// The first two entries a westpeak card carries (scripts/aidseed/kb.mjs).
export const KB_USED = [{ id: 900001, title: "Starter plan pricing" }, { id: 900002, title: "What the free trial includes" }];

export const cell = (page, id) => page.locator(`#ld-draft-${id}`);
export const rowOf = (page, id) => page.locator("tr.ld-row", { has: page.locator(`#ld-draft-${id}`) });
export const box = (page) => page.locator("#ld-compose-body");
export const bar = (page) => page.locator("#ad-slot .ad-bar");
export const sendBtn = (page) => page.locator("#ld-compose-send");
export const toast = (page) => page.locator("#ld-toast");

export async function openList(page, query = "") {
  await page.goto("/lead-dashboard" + query);
  await expect(page.locator("#ld-draft")).toBeVisible();
}

/** Open the conversation of one row, open its reply box (closed until the
 *  Reply button is clicked) and wait for the composer. */
export async function openRow(page, id) {
  await rowOf(page, id).locator(".ld-toggle").click();
  await page.locator(`.ld-conv[data-row-id="${id}"] .ld-open-reply`).click();
  await expect(page.locator(`.ld-conv[data-row-id="${id}"] #ld-compose-send`)).toBeVisible();
}

/** Wait until the page has picked the sending mailbox (it checks it first). */
export const senderReady = (page) => expect(page.locator("#ld-compose-from")).not.toHaveValue("");

let seq = 0;
/** A lead's reply on a fresh `.example` address (reseedAiDrafts() removes it).
 *  -> { lead, id, res }. `text` defaults to a pricing question that qualifies. */
export async function newReply(playwright, { workspace = "westpeak", text } = {}) {
  const tag = `${Date.now()}-${++seq}`;
  const lead = `aid-${tag}@e2e-drafts.example`;
  const res = await postReply(playwright, {
    workspace, lead_email: lead, email_id: `aid-${tag}`, subject: "Re: A quick idea", eaccount: MAILBOX[workspace],
    body_text: text ?? "Thanks for reaching out. What does it cost per month? Happy to see a demo this week.",
  });
  return { lead, id: res.body?.id, res };
}

/** The cards the stub recorded for one lead, oldest first. */
export const cardsFor = async (lead) => (await cards()).filter((c) => String(c.request?.title ?? "").includes(lead));

/** The agent answers the NEWEST card of `lead` (a ready draft by default). */
export async function answerCard(playwright, lead, body = {}) {
  const mine = await cardsFor(lead);
  if (!mine.length) throw new Error(`no card for ${lead}`);
  return agentCallback(playwright, { ...cardBrief(mine[mine.length - 1].request.description), status: "drafted", body_text: TEXT_OK, ...body });
}

/** The agent answers a SEEDED drafting row: its card never reached the stub,
 *  so the token is rebuilt from the row (draftToken). */
export function answerSeeded(playwright, id, body = {}) {
  const d = draftsFor(id).pop();
  if (!d) throw new Error(`no draft row for reply ${id}`);
  return agentCallback(playwright, { draft_id: d.id, draft_token: draftToken(id, d.created_at), status: "drafted", body_text: TEXT_OK, ...body });
}

/** Every reply the Worker sent through the Instantly stub: [{ws, eaccount, subject, text}]. */
export async function sends() {
  return (await posted()).replies.map((r) => {
    const b = JSON.parse(r.body);
    return { ws: r.ws, eaccount: b.eaccount, subject: b.subject, text: b.body?.text ?? "" };
  });
}
