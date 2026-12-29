// AID-U-001..018 (2026-12-01): the pure draft rules in src/aidraftcore.ts.
// Pure: no Miniflare, no D1, no fetch. Spec 12.1.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  awaitingReply, buildCallbackUrl, buildCardDescription, buildCardTitle, campaignMatches, draftView, errorText,
  parseAiSettings, qualifiesForDraft, selectKbEntries, shapeThread,
  CARD_HEADER, CARD_REPLY_MARK, CARD_SECTION_CONTEXT, CARD_SECTION_KB, CARD_SECTION_PRIOR,
  CARD_SECTION_TASK, CARD_SECTION_THREAD, DRAFT_TYPE_OPTIONS, EXCLUDED_WORKSPACES, KB_CATEGORIES,
  KB_SCOPES, NEVER_DRAFT_TYPES,
  type AiSettings, type CardBrief, type DraftCandidate, type KbEntry, type ThreadMessage,
} from "../aidraftcore";
import { AIDRAFT_DAILY_CAP_DEFAULT, AIDRAFT_KB_MAX_CHARS } from "../types";

const DEFAULT_TYPES = ["demo_request", "meeting_request", "interested", "info_request", "pricing_inquiry"];
const DEFAULT_WORKSPACES = ["westpeak", "inlume", "pelicaniq"];

const ON: AiSettings = {
  enabled: true, types: [...DEFAULT_TYPES], workspaces: [...DEFAULT_WORKSPACES], campaigns: [], daily_cap: 200,
};
const row = (over: Partial<DraftCandidate> = {}): DraftCandidate => ({
  workspace: "westpeak", state: "open", response_type: "pricing_inquiry", tag: "positive",
  preview: "How much does it cost per month?", ...over,
});
const kb = (id: number, category: string, over: Partial<KbEntry> = {}): KbEntry => ({
  id, title: `Entry ${id}`, category, scope: "all", content: `content of ${id}`, active: 1,
  deleted_at: null, updated_at: "2026-11-30T10:00:00.000Z", ...over,
});
const msg = (n: number, direction: "in" | "out", body = `body ${n}`): ThreadMessage => ({
  id: `m${n}`, direction, at: `2026-11-${String(n).padStart(2, "0")}T12:00:00.000Z`,
  from: direction === "in" ? "maya.torres@northfieldbakery.com" : "adam@trywestpeak.example",
  subject: `Subject ${n}`, body,
});
const brief = (over: Partial<CardBrief> = {}): CardBrief => ({
  draft_id: 4812, draft_token: "tok_fake_per_draft_0001", app_base_url: "https://outbound-deck.example.test",
  workspace: "westpeak", response_type: "pricing_inquiry", lead_email: "maya.torres@northfieldbakery.com",
  mailbox: "adam@trywestpeak.example", campaign_name: "WP - Local Food & Bakery - Nov",
  thread: shapeThread([msg(1, "out"), msg(2, "in")], "stored preview"),
  kb: [kb(3, "tone"), kb(12, "pricing")], ...over,
});

describe("aidraftcore: qualification", () => {
  it("AID-U-001 qualifiesForDraft happy path: warm open westpeak pricing_inquiry with the switch on", () => {
    expect(qualifiesForDraft(row(), ON, "auto")).toEqual({ ok: true, type: "pricing_inquiry" });
  });

  it("AID-U-002 master switch: only the literal `on` enables; off, ON, true, 1, empty and missing are off", () => {
    for (const value of ["off", "ON", "On", "true", "1", "", " on", "on ", null]) {
      const s = parseAiSettings([{ key: "ai_responder.enabled", value }]);
      expect(s.enabled, String(value)).toBe(false);
      expect(qualifiesForDraft(row(), s, "auto")).toEqual({ ok: false, reason: "off" });
      expect(qualifiesForDraft(row(), s, "redraft")).toEqual({ ok: false, reason: "off" });
    }
    for (const rows of [[], null, undefined]) {
      expect(parseAiSettings(rows).enabled).toBe(false);
      expect(qualifiesForDraft(row(), parseAiSettings(rows), "auto")).toEqual({ ok: false, reason: "off" });
    }
    const on = parseAiSettings([{ key: "ai_responder.enabled", value: "on" }]);
    expect(on.enabled).toBe(true);
    expect(qualifiesForDraft(row(), on, "auto").ok).toBe(true);
  });

  it("AID-U-003 never-draft types are refused even when the key is injected into the settings types", () => {
    expect([...NEVER_DRAFT_TYPES].sort()).toEqual([
      "auto_reply", "automated_response", "counter_offer", "dnc", "marketing_email", "not_interested", "ooo", "other_non_lead",
    ]);
    const injected = parseAiSettings([
      { key: "ai_responder.enabled", value: "on" },
      { key: "ai_responder.types", value: JSON.stringify([...DEFAULT_TYPES, ...NEVER_DRAFT_TYPES]) },
    ]);
    for (const type of NEVER_DRAFT_TYPES) {
      expect(injected.types).toContain(type);
      for (const trigger of ["auto", "redraft"] as const) {
        expect(qualifiesForDraft(row({ response_type: type, tag: "neutral" }), injected, trigger), `${type} ${trigger}`)
          .toEqual({ ok: false, reason: "negative_or_non_human" });
      }
    }
  });

  it("AID-U-004 negative tag wins: type interested with tag negative is not qualified", () => {
    const r = row({ response_type: "interested", tag: "negative" });
    expect(qualifiesForDraft(r, ON, "auto")).toEqual({ ok: false, reason: "negative_or_non_human" });
    expect(qualifiesForDraft(r, ON, "redraft")).toEqual({ ok: false, reason: "negative_or_non_human" });
    expect(qualifiesForDraft(row({ response_type: "interested", tag: "positive" }), ON, "auto").ok).toBe(true);
  });

  it("AID-U-005 excluded workspaces are refused for the automatic and the manual trigger", () => {
    expect([...EXCLUDED_WORKSPACES].sort()).toEqual(["bryt", "salescanyon", "salescanyon_ws2"]);
    const ticked: AiSettings = { ...ON, workspaces: [...DEFAULT_WORKSPACES, ...EXCLUDED_WORKSPACES] };
    for (const workspace of [...EXCLUDED_WORKSPACES, "BRYT", ""]) {
      for (const trigger of ["auto", "redraft"] as const) {
        expect(qualifiesForDraft(row({ workspace }), ticked, trigger), `${workspace} ${trigger}`)
          .toEqual({ ok: false, reason: "workspace_excluded" });
      }
    }
  });

  it("AID-U-006 type and workspace ticks: unticked type -> type_not_enabled, unticked workspace -> workspace_not_enabled", () => {
    expect(qualifiesForDraft(row({ response_type: "follow_up", tag: "neutral" }), ON, "auto"))
      .toEqual({ ok: false, reason: "type_not_enabled" });
    expect(qualifiesForDraft(row(), { ...ON, workspaces: ["inlume"] }, "auto"))
      .toEqual({ ok: false, reason: "workspace_not_enabled" });
    expect(qualifiesForDraft(row(), { ...ON, types: [] }, "auto")).toEqual({ ok: false, reason: "type_not_enabled" });
    expect(qualifiesForDraft(row({ workspace: "inlume" }), { ...ON, workspaces: ["inlume"] }, "auto").ok).toBe(true);
  });

  it("AID-U-007 skipped rows are not qualified for the automatic trigger", () => {
    expect(qualifiesForDraft(row({ state: "skipped" }), ON, "auto")).toEqual({ ok: false, reason: "not_warm" });
    for (const state of ["answered", "overdue"]) {
      expect(qualifiesForDraft(row({ state }), ON, "auto")).toEqual({ ok: false, reason: "not_warm" });
    }
    // A skipped row nobody typed holds the verdict, not the reply, in preview.
    const untyped = row({ state: "skipped", response_type: null, tag: null, preview: "skipped:auto_or_no_or_bulk" });
    expect(qualifiesForDraft(untyped, ON, "auto")).toEqual({ ok: false, reason: "negative_or_non_human" });
    expect(qualifiesForDraft(untyped, ON, "redraft")).toEqual({ ok: false, reason: "negative_or_non_human" });
  });

  it("AID-U-008 type resolution: stored response_type wins, else classifyResponse(body).type; nonHuman is refused", () => {
    // Stored type wins over what the text would classify as.
    const stored = row({ response_type: "interested", tag: null, preview: "How much does it cost per month?" });
    expect(qualifiesForDraft(stored, ON, "auto")).toEqual({ ok: true, type: "interested" });
    // No stored type: the text decides.
    const fromPreview = row({ response_type: null, tag: null, preview: "How much does it cost per month?" });
    expect(qualifiesForDraft(fromPreview, ON, "auto")).toEqual({ ok: true, type: "pricing_inquiry" });
    // The full body is preferred over the preview when the caller has it.
    const fromBody = row({ response_type: null, tag: null, preview: "", body: "Can we schedule a demo next week?" });
    expect(qualifiesForDraft(fromBody, ON, "auto")).toEqual({ ok: true, type: "demo_request" });
    // Non-human text is refused for both triggers.
    const auto = row({ response_type: null, tag: null, preview: "This is an automated message. Please do not reply to this email." });
    expect(qualifiesForDraft(auto, ON, "auto")).toEqual({ ok: false, reason: "negative_or_non_human" });
    expect(qualifiesForDraft(auto, ON, "redraft")).toEqual({ ok: false, reason: "negative_or_non_human" });
    // A classified do-not-contact is refused as well.
    const dnc = row({ response_type: null, tag: null, preview: "Unsubscribe me. Do not contact me again." });
    expect(qualifiesForDraft(dnc, ON, "redraft")).toEqual({ ok: false, reason: "negative_or_non_human" });
  });

  it("AID-U-009 manual trigger: unticked type, unticked workspace and non-open rows are allowed for redraft; never-draft types are not", () => {
    const narrow: AiSettings = { ...ON, types: [], workspaces: [] };
    expect(qualifiesForDraft(row({ response_type: "follow_up", tag: "neutral" }), narrow, "redraft"))
      .toEqual({ ok: true, type: "follow_up" });
    expect(qualifiesForDraft(row({ workspace: "pelicaniq", state: "answered" }), narrow, "redraft").ok).toBe(true);
    expect(qualifiesForDraft(row({ response_type: "dnc" }), narrow, "redraft"))
      .toEqual({ ok: false, reason: "negative_or_non_human" });
    expect(qualifiesForDraft(row(), { ...narrow, enabled: false }, "redraft")).toEqual({ ok: false, reason: "off" });
  });
});

describe("aidraftcore: knowledge base selection", () => {
  it("AID-U-010 selectKbEntries scope: active, non-deleted, scope all or the row's workspace, never another workspace's", () => {
    const entries = [
      kb(1, "pricing", { scope: "all" }),
      kb(2, "pricing", { scope: "westpeak" }),
      kb(3, "pricing", { scope: "inlume" }),
      kb(4, "pricing", { scope: "westpeak", active: 0 }),
      kb(5, "pricing", { scope: "westpeak", deleted_at: "2026-11-30T12:00:00.000Z" }),
      kb(6, "pricing", { scope: "pelicaniq" }),
    ];
    expect(selectKbEntries(entries, "westpeak").map((e) => e.id).sort()).toEqual([1, 2]);
    expect(selectKbEntries(entries, "inlume").map((e) => e.id).sort()).toEqual([1, 3]);
    expect(selectKbEntries(entries, "bryt").map((e) => e.id)).toEqual([1]);
    expect(selectKbEntries([entries[2], entries[3], entries[4]], "westpeak")).toEqual([]);
    expect(selectKbEntries(null, "westpeak")).toEqual([]);
  });

  it("AID-U-011 selectKbEntries order and cap: tone and do_not_say first, total <= AIDRAFT_KB_MAX_CHARS, an overflowing entry is omitted whole", () => {
    const ordered = selectKbEntries([
      kb(1, "faq"), kb(2, "objections"), kb(3, "offer"), kb(4, "pricing"), kb(5, "do_not_say"), kb(6, "tone"),
      kb(7, "pricing", { updated_at: "2026-12-01T09:00:00.000Z" }),
    ], "westpeak");
    expect(ordered.map((e) => e.category)).toEqual(["tone", "do_not_say", "pricing", "pricing", "offer", "objections", "faq"]);
    expect(ordered.map((e) => e.id)).toEqual([6, 5, 7, 4, 3, 2, 1]); // newest first inside pricing

    const big = "x".repeat(4000);
    const many = [
      ...Array.from({ length: 8 }, (_, i) => kb(100 + i, "faq", { content: big })),
      kb(1, "tone", { content: big }),
      kb(2, "do_not_say", { content: big }),
    ];
    const picked = selectKbEntries(many, "westpeak");
    const total = picked.reduce((n, e) => n + e.content.length, 0);
    expect(total).toBeLessThanOrEqual(AIDRAFT_KB_MAX_CHARS);
    expect(picked).toHaveLength(6); // 6 x 4,000 = 24,000
    expect(picked.slice(0, 2).map((e) => e.id)).toEqual([1, 2]);
    for (const e of picked) expect(e.content).toBe(big); // whole, never cut

    const tight = selectKbEntries([kb(1, "tone", { content: "a".repeat(60) }), kb(2, "pricing", { content: "b".repeat(60) })], "westpeak", 100);
    expect(tight.map((e) => e.id)).toEqual([1]);
    expect(tight[0].content).toHaveLength(60);
  });
});

describe("aidraftcore: the card", () => {
  it("AID-U-012 buildCardTitle equals `Reply draft · <email> · LR-<id> a<n>` and stays <= 1,000 chars with a 300-char email", () => {
    expect(buildCardTitle("maya.torres@northfieldbakery.com", 9141, 1))
      .toBe("Reply draft · maya.torres@northfieldbakery.com · LR-9141 a1");
    const long = `${"a".repeat(288)}@example.com`;
    expect(long).toHaveLength(300);
    const title = buildCardTitle(long, 9141, 3);
    expect(title).toBe(`Reply draft · ${long} · LR-9141 a3`);
    expect(title.length).toBeLessThanOrEqual(1000);
    const huge = buildCardTitle("b".repeat(5000), 9141, 5);
    expect(huge).toHaveLength(1000);
    expect(huge.endsWith(" · LR-9141 a5")).toBe(true);
  });

  it("AID-U-013 buildCardDescription carries draft_id, draft_token, the callback URL from APP_BASE_URL, every entry id in brackets and the inbound marked as the reply to answer", () => {
    const text = buildCardDescription(brief());
    const lines = text.split("\n");
    expect(lines[0]).toBe(CARD_HEADER);
    expect(lines).toContain("draft_id: 4812");
    expect(lines).toContain("draft_token: tok_fake_per_draft_0001");
    expect(buildCallbackUrl("https://outbound-deck.example.test/")).toBe("https://outbound-deck.example.test/api/ingest/ai-draft");
    expect(lines).toContain("callback: POST https://outbound-deck.example.test/api/ingest/ai-draft");
    for (const header of [CARD_SECTION_TASK, CARD_SECTION_CONTEXT]) expect(lines).toContain(header);
    const at = (prefix: string) => lines.findIndex((l) => l.startsWith(prefix));
    expect(at(`${CARD_SECTION_THREAD} (`)).toBeGreaterThan(at(CARD_SECTION_CONTEXT));
    expect(at(`${CARD_SECTION_KB} (`)).toBeGreaterThan(at(`${CARD_SECTION_THREAD} (`));
    expect(lines).toContain("[3] TONE · Entry 3");
    expect(lines).toContain("[12] PRICING · Entry 12");
    expect(lines).toContain("workspace: westpeak");
    expect(lines).toContain("response_type: pricing_inquiry");
    expect(lines).toContain("campaign: WP - Local Food & Bakery - Nov");
    const marked = lines.filter((l) => l.includes(CARD_REPLY_MARK));
    expect(marked).toHaveLength(1);
    expect(marked[0].startsWith("[2] IN  2026-11-02T12:00Z maya.torres@northfieldbakery.com")).toBe(true);
    expect(lines.find((l) => l.startsWith("[1] OUT"))).not.toContain(CARD_REPLY_MARK);
  });

  it("AID-U-014 no secret on the card: never the value of AIDRAFT_INGEST_TOKEN, OUTBOUND_DECK_INGEST_TOKEN or JETHATCH_API_KEY", () => {
    const env = {
      APP_BASE_URL: "https://outbound-deck.example.test",
      AIDRAFT_INGEST_TOKEN: "fake-aidraft-bearer-7f1c",
      OUTBOUND_DECK_INGEST_TOKEN: "fake-outbound-deck-bearer-22ab",
      JETHATCH_API_KEY: "fake-jh-key-91de",
    };
    for (const thread of [shapeThread([msg(1, "out"), msg(2, "in")], "p"), shapeThread(null, "stored preview")]) {
      const text = buildCardDescription(brief({ app_base_url: env.APP_BASE_URL, thread, prior_feedback: "Do not quote a price." }));
      expect(text).not.toContain(env.AIDRAFT_INGEST_TOKEN);
      expect(text).not.toContain(env.OUTBOUND_DECK_INGEST_TOKEN);
      expect(text).not.toContain(env.JETHATCH_API_KEY);
      // The one Authorization line names the secret, it does not print it.
      const bearer = text.split("\n").filter((l) => /bearer/i.test(l));
      expect(bearer).toEqual(["          Authorization: Bearer <the AIDRAFT_INGEST_TOKEN secret on this agent>"]);
      expect(text).toContain("draft_token: tok_fake_per_draft_0001");
    }
  });

  it("AID-U-015 thread shaping: more than 10 messages -> last 10; a 9,000-char message is cut to 4,000; thread_partial renders the preview and the flag", () => {
    const fourteen = Array.from({ length: 14 }, (_, i) => msg(i + 1, i % 2 ? "in" : "out"));
    const shaped = shapeThread([...fourteen].reverse(), "stored preview");
    expect(shaped.partial).toBe(false);
    expect(shaped.messages.map((m) => m.id)).toEqual(["m5", "m6", "m7", "m8", "m9", "m10", "m11", "m12", "m13", "m14"]);

    const cut = shapeThread([msg(1, "in", "z".repeat(9000))], null);
    expect(cut.messages[0].body).toHaveLength(4000);

    const full = buildCardDescription(brief({ thread: shaped }));
    expect(full).toContain("thread_partial: false");
    expect(full.split("\n").filter((l) => /^\[\d+\] (IN |OUT) /.test(l))).toHaveLength(10);
    expect(full.split("\n").find((l) => l.includes(CARD_REPLY_MARK))?.startsWith("[10] IN ")).toBe(true);
    // The row's own email id picks the message to answer over "newest inbound".
    const byId = buildCardDescription(brief({ thread: shaped, reply_email_id: "m12" }));
    expect(byId.split("\n").find((l) => l.includes(CARD_REPLY_MARK))?.startsWith("[8] IN ")).toBe(true);

    for (const messages of [null, []]) {
      const partial = shapeThread(messages, "Sounds good, what is the price?");
      expect(partial).toEqual({ partial: true, messages: [], preview: "Sounds good, what is the price?" });
      const lines = buildCardDescription(brief({ thread: partial, received_at: "2026-11-30T21:22:05.000Z" })).split("\n");
      expect(lines).toContain("thread_partial: true");
      const i = lines.findIndex((l) => l.includes(CARD_REPLY_MARK));
      expect(lines[i]).toBe(`[1] IN 2026-11-30T21:22Z maya.torres@northfieldbakery.com — ${CARD_REPLY_MARK}`);
      expect(lines[i + 1]).toBe("Sounds good, what is the price?");
    }
  });

  it("AID-U-016 prior feedback section is present only when prior_feedback is set", () => {
    for (const none of [undefined, null, "", "   "]) {
      expect(buildCardDescription(brief({ prior_feedback: none }))).not.toContain(CARD_SECTION_PRIOR);
    }
    const lines = buildCardDescription(brief({ prior_feedback: "Do not quote a price.\nOffer a call instead." })).split("\n");
    const i = lines.indexOf(CARD_SECTION_PRIOR);
    expect(i).toBeGreaterThan(lines.indexOf(CARD_SECTION_CONTEXT));
    expect(lines[i + 1]).toBe("Do not quote a price. Offer a call instead.");
    expect(i).toBeLessThan(lines.findIndex((l) => l.startsWith(`${CARD_SECTION_THREAD} (`)));
  });
});

describe("aidraftcore: settings and campaign filter", () => {
  it("AID-U-017 settings parsing: malformed JSON in types / workspaces / campaigns and a non-numeric daily_cap fall back to the documented defaults", () => {
    const defaults = { enabled: false, types: DEFAULT_TYPES, workspaces: DEFAULT_WORKSPACES, campaigns: [], daily_cap: 200 };
    expect(AIDRAFT_DAILY_CAP_DEFAULT).toBe(200);
    expect(parseAiSettings([])).toEqual(defaults);
    for (const bad of ["{not json", "", "null", "\"westpeak\"", "{\"a\":1}", "[1,2]", "[\"ok\", 3]"]) {
      const s = parseAiSettings([
        { key: "ai_responder.enabled", value: "on" },
        { key: "ai_responder.types", value: bad },
        { key: "ai_responder.workspaces", value: bad },
        { key: "ai_responder.campaigns", value: bad },
        { key: "ai_responder.daily_cap", value: "lots" },
      ]);
      expect(s, bad).toEqual({ ...defaults, enabled: true });
    }
    for (const cap of ["", "abc", "12.5", "-3", "0", "1e3", "999999", null]) {
      expect(parseAiSettings([{ key: "ai_responder.daily_cap", value: cap }]).daily_cap, String(cap)).toBe(200);
    }
    const good = parseAiSettings([
      { key: "ai_responder.enabled", value: "on" },
      { key: "ai_responder.types", value: "[\"Follow_Up\", \"interested\", \"interested\"]" },
      { key: "ai_responder.workspaces", value: "[]" },
      { key: "ai_responder.campaigns", value: "[\" Bakery \", \"WP - \"]" },
      { key: "ai_responder.daily_cap", value: "50" },
      { key: "mailbox_health.mode", value: "active" },
    ]);
    expect(good).toEqual({ enabled: true, types: ["follow_up", "interested"], workspaces: [], campaigns: ["Bakery", "WP -"], daily_cap: 50 });
    // Defaults are copies: a caller that edits its settings cannot change them.
    parseAiSettings([]).types.push("dnc");
    expect(parseAiSettings([]).types).toEqual(DEFAULT_TYPES);
  });

  it("AID-U-018 campaign match: case-insensitive substring; empty list matches everything; null campaign with a non-empty list does not match", () => {
    expect(campaignMatches("WP - Local Food & Bakery - Nov", ["bakery"])).toBe(true);
    expect(campaignMatches("wp - local food", ["PLUMBING", "Local FOOD"])).toBe(true);
    expect(campaignMatches("WP - Local Food", ["plumbing"])).toBe(false);
    for (const name of ["anything", "", null, undefined]) {
      expect(campaignMatches(name, [])).toBe(true);
      expect(campaignMatches(name, null)).toBe(true);
      expect(campaignMatches(name, ["", "  "])).toBe(true); // blank fragments are no filter
    }
    for (const name of [null, undefined, "", "  "]) expect(campaignMatches(name, ["bakery"])).toBe(false);
  });
});

describe("aidraftcore: options and UI shapes", () => {
  it("DRAFT_TYPE_OPTIONS carries the Lead Dashboard's type keys and labels, locked exactly on the never-draft types", () => {
    const src = readFileSync(new URL("../leaddashboard.ts", import.meta.url), "utf8");
    const block = src.slice(src.indexOf("const LD_TYPES"), src.indexOf("];", src.indexOf("const LD_TYPES")));
    const pairs = [...block.matchAll(/\["([a-z_]+)",\s*"([^"]+)"\]/g)].map((m) => [m[1], m[2]]);
    expect(pairs.length).toBeGreaterThanOrEqual(17);
    expect(DRAFT_TYPE_OPTIONS.map((o) => [o.key, o.label])).toEqual(pairs);
    expect(DRAFT_TYPE_OPTIONS.filter((o) => o.locked).map((o) => o.key).sort()).toEqual([...NEVER_DRAFT_TYPES].sort());
    expect(KB_CATEGORIES.map((c) => c.key)).toEqual(["pricing", "offer", "objections", "tone", "do_not_say", "faq"]);
    expect(KB_SCOPES.map((c) => c.key)).toEqual(["all", "westpeak", "inlume", "pelicaniq"]);
    for (const o of [...KB_CATEGORIES, ...KB_SCOPES]) expect(o.label.length).toBeGreaterThan(0);
  });

  it("draftView maps the newest attempt to the ai_draft summary of spec 4.2 and never carries the text", () => {
    const stored = {
      id: 4812, status: "ready", attempt: 1, trigger: "auto", updated_at: "2026-11-30T21:24:10.000Z",
      used_at: null, used_edited: null, error: null, draft_text: "Hi Maya", token_hash: "abc",
    };
    expect(draftView(stored)).toEqual({
      id: 4812, status: "ready", attempt: 1, trigger: "auto", updated_at: "2026-11-30T21:24:10.000Z",
      used_at: null, used_edited: null, error: null,
    });
    expect(draftView({ ...stored, used_at: "2026-11-30T22:00:00.000Z", used_edited: 1 })?.used_edited).toBe(true);
    expect(draftView({ ...stored, used_at: "2026-11-30T22:00:00.000Z", used_edited: 0 })?.used_edited).toBe(false);
    expect(draftView({ ...stored, status: "failed", error: "timed_out" })?.error).toBe("timed_out");
    expect(draftView({ ...stored, status: "cancelled", error: "switch_off" })).toBeNull();
    expect(draftView(null)).toBeNull();
  });

  it("errorText returns the sentences of spec 7.3; an unknown code is the generic sentence plus the agent's note", () => {
    expect(errorText("timed_out")).toBe("The JetHatch agent did not return a draft within 15 minutes.");
    expect(errorText("jethatch_key_rejected")).toBe("JetHatch rejected Outbound Deck's API key. An engineer needs to check it.");
    expect(errorText("jethatch_board_not_found")).toBe("The JetHatch board for drafts was not found. An engineer needs to check the setup.");
    expect(errorText("jethatch_card_invalid")).toBe("JetHatch did not accept the draft request.");
    expect(errorText("jethatch_unavailable")).toBe("JetHatch could not be reached. Try again in a few minutes.");
    expect(errorText("kb_empty")).toBe("There is no active knowledge base entry for this workspace. Add one in AI Responder.");
    expect(errorText("kb_insufficient", "No entry covers Klaviyo.")).toBe("The knowledge base does not cover what this prospect asked.");
    expect(errorText("campaign_unknown")).toBe("The campaign for this reply could not be read, so the campaign filter could not be applied.");
    expect(errorText("draft_invalid")).toBe("The agent returned an empty or unusable draft.");
    expect(errorText("agent_confused", "Could not find the thread.")).toBe("The agent could not write a draft. Could not find the thread.");
    expect(errorText("agent_confused")).toBe("The agent could not write a draft.");
    expect(errorText("toString", null)).toBe("The agent could not write a draft.");
    expect(errorText(null, "  ")).toBe("The agent could not write a draft.");
  });

  it("buildCardDescription drops the oldest thread messages, never the knowledge base or the reply, to stay near 60,000 chars", () => {
    const thread = shapeThread(Array.from({ length: 10 }, (_, i) => msg(i + 1, i === 9 ? "in" : "out", "t".repeat(4000))), null);
    const entries = Array.from({ length: 6 }, (_, i) => kb(i + 1, "faq", { content: "k".repeat(4000) }));
    const text = buildCardDescription(brief({ thread, kb: entries }));
    expect(text.length).toBeLessThanOrEqual(60000);
    for (const e of entries) expect(text).toContain(`[${e.id}] FAQ · Entry ${e.id}`);
    expect(text).toContain(CARD_REPLY_MARK);
    expect(text.split("\n").filter((l) => /^\[\d+\] (IN |OUT) /.test(l)).length).toBeLessThan(10);
  });

  // TASK-004-017 (QA E2E-LD-SMOKE-001 / E2E-CFG-005 findings a, b): a draft that
  // is still `ready` on a row nobody is waiting on any more is not actionable.
  it("awaitingReply is false once the row is answered, retagged or out of scope, and true while it is open", () => {
    const open = { workspace: "westpeak", state: "open", response_type: "interested", tag: null };
    expect(awaitingReply(open)).toBe(true);
    expect(awaitingReply({ ...open, state: "answered" })).toBe(false);
    // answered_at set but state not yet moved: still not awaiting (the send
    // updates the row in place and the state write can land a moment later).
    expect(awaitingReply({ ...open, answered_at: "2026-12-01T08:00:00.000Z" })).toBe(false);
    expect(awaitingReply({ ...open, tag: "negative" })).toBe(false);
    expect(awaitingReply({ ...open, response_type: "dnc" })).toBe(false);
    expect(awaitingReply({ ...open, workspace: "salescanyon" })).toBe(false);
    expect(awaitingReply({ ...open, workspace: "" })).toBe(false);
    expect(awaitingReply(null)).toBe(false);
  });

  it("draftView stamps stale only on an unused ready draft whose row is not awaiting", () => {
    const ready = { id: 1, status: "ready", attempt: 1, trigger: "auto", updated_at: "2026-12-01T08:00:00.000Z", used_at: null, used_edited: null, error: null };
    expect(draftView(ready, false)?.stale).toBe(true);
    expect(draftView(ready, true)?.stale).toBeUndefined();
    // Unknown (the caller did not say) is not stale: never hide a live draft.
    expect(draftView(ready)?.stale).toBeUndefined();
    // Used, refused, failed and queued drafts are never stale.
    expect(draftView({ ...ready, used_at: "2026-12-01T09:00:00.000Z" }, false)?.stale).toBeUndefined();
    for (const status of ["refused", "failed", "queued", "drafting", "cancelled"]) {
      expect(draftView({ ...ready, status }, false)?.stale).toBeUndefined();
    }
  });
});
