// The base knowledge base loaded into production on 2026-12-02 must never
// hand the drafting agent a sentence the reply guard refuses.
//
// A guard RUN needs a harness with stubbed upstreams (AID-U-066 does that for
// the seed and demo sets). This file is the cheap half of the same check and
// needs no harness: the patterns the guard refuses outright are matched
// against every entry. A tone or do_not_say entry is an instruction to the
// agent rather than text to quote, but it is checked too — an agent that
// copies an instruction into a reply would be refused.
//
// Kept in sync with the rows live in production (ids 2-11). If an entry is
// edited in AI Responder, edit it here in the same change: this is what makes
// the edit reviewable.

import { describe, expect, it } from "vitest";
import { CONTRACT_TERMS_RE, OLD_PRICE_RE } from "../replyguard";

interface Entry { id: number; title: string; category: string; scope: string; content: string }

const KB: Entry[] = [
  { id: 2, title: "Voice and style", category: "tone", scope: "all",
    content: "Write like a helpful colleague, not a marketer. Short sentences, plain words, no hype. No emojis, no markdown, no bullet lists unless the reply needs one. Sign off with the sender's first name. Every reply has one clear next step." },
  { id: 3, title: "Never do this", category: "do_not_say", scope: "all",
    content: "Never promise a calendar invite, a meeting time or a call 'will be booked'. Never paste a booking link: offer two or three specific times instead, inside business hours (Mon-Fri 8 AM-5 PM PT in the lead's timezone). Never invent a price, a discount, a guarantee, a deadline or a feature: quote only what the pricing and offer entries here say. Never mention a setup fee. Never name a competitor." },
  { id: 4, title: "Booking a call", category: "faq", scope: "all",
    content: "If the prospect wants to talk or see the product, offer two or three specific times to talk, inside Mon-Fri 8 AM-5 PM PT written in their timezone, and ask which suits them. If they suggest a time outside those hours, offer the nearest two inside them." },
  { id: 5, title: "Common objections", category: "objections", scope: "all",
    content: "Already using another tool: acknowledge it, say many clients switched and it took little effort, and offer to show the difference on their own use case. No time right now: offer a short summary they can read later and ask when to follow up. Not the right person: ask who looks after this and offer to send them a short summary. Too expensive: ask what they would need it to do, and say pricing depends on scope." },
  { id: 6, title: "Westpeak: what it is", category: "offer", scope: "westpeak",
    content: "Westpeak is a marketing platform for small and mid-size businesses: landing pages, popups and forms to capture leads, email marketing and automation to follow up, and a done-for-you option where the team builds and runs the campaigns. It works with the website the business already has; no rebuild is needed." },
  { id: 7, title: "Westpeak: pricing", category: "pricing", scope: "westpeak",
    content: "Pricing depends on what the business needs. Plans start at $299 a month. If the prospect wants exact numbers, say a quote is put together for their scope and offer to arrange it. Never mention a setup fee." },
  { id: 8, title: "PelicanIQ: what it is", category: "offer", scope: "pelicaniq",
    content: "PelicanIQ is an outbound sales engagement platform for small sales teams: multi-step email sequences, personalisation at scale, deliverability tools, and reply and inbox handling in one place." },
  { id: 9, title: "PelicanIQ: pricing", category: "pricing", scope: "pelicaniq",
    content: "Our standard rate is $750 a month. Exact pricing depends on scope; if the prospect wants numbers, say a quote is put together for their setup and offer to arrange it." },
  { id: 10, title: "Inlume: what it is", category: "offer", scope: "inlume",
    content: "Inlume is a done-for-you marketing service for local businesses. Do not state product specifics from memory: describe the outcome (more leads, follow-up handled) and ask what the business is trying to achieve, then say a person will walk them through how it would work for them." },
  { id: 11, title: "Inlume: pricing", category: "pricing", scope: "inlume",
    content: "Our standard rate is $750 a month. Exact pricing depends on scope; if the prospect wants numbers, say a quote is put together for their setup and offer to arrange it." },
];

/** Every workspace the AI Responder page offers must be covered. */
const WORKSPACES = ["westpeak", "pelicaniq", "inlume"];

describe("production knowledge base (loaded 2026-12-02)", () => {
  it("no entry contains a contract term the guard refuses", () => {
    for (const e of KB) {
      expect(CONTRACT_TERMS_RE.test(e.content), `${e.title}: ${CONTRACT_TERMS_RE.exec(e.content)?.[0]}`).toBe(false);
    }
  });

  it("no entry quotes the retired price the guard rewrites", () => {
    for (const e of KB) {
      expect(OLD_PRICE_RE.test(e.content), `${e.title}: ${OLD_PRICE_RE.exec(e.content)?.[0]}`).toBe(false);
    }
  });

  it("no entry carries a booking link or an invite promise", () => {
    for (const e of KB) {
      expect(e.content, e.title).not.toMatch(/https?:\/\//);
      expect(e.content, e.title).not.toMatch(/will (?:send|share) you a (?:calendar )?invite/i);
      expect(e.content, e.title).not.toMatch(/\bcalendly\b/i);
    }
  });

  it("every workspace has an offer entry and a price entry, and the shared rules are there", () => {
    for (const ws of WORKSPACES) {
      const mine = KB.filter((e) => e.scope === ws);
      expect(mine.map((e) => e.category).sort()).toEqual(["offer", "pricing"]);
    }
    const shared = KB.filter((e) => e.scope === "all").map((e) => e.category).sort();
    expect(shared).toEqual(["do_not_say", "faq", "objections", "tone"]);
  });
});
