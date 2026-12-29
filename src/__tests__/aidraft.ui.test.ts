// AID-UI-001..007 -- AI reply drafts as the Lead Dashboard actually draws
// them, in public/leaddashboard.js.
//
// WHY THIS FILE EXISTS: the draft is the one place where text written by a
// machine sits next to a Send button. Three things must never drift: the
// badge must say what the server said (a "Draft ready" on a refused draft is
// a lie someone will send), a refused draft must never reach the reply box,
// and a draft must never replace what a person typed. All three are strings
// and textarea values, invisible to the route tests, so they are asserted
// here against the shipped file.
//
// HOW: the node:vm pattern of agents.ui.test.ts through helpers/spa.ts. The
// render helpers are string builders; the composer checks run on the fake
// DOM, built from the real ldComposeHtml().

import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { bootSpa, type Resp } from "./helpers/spa";

const J = (v: unknown) => JSON.stringify(v);
const XSS = "<script>alert(1)</script>";

const summary = (over: Record<string, unknown> = {}) => ({
  id: 4812, status: "ready", attempt: 1, trigger: "auto", updated_at: "2026-11-30T21:24:00.000Z",
  used_at: null, used_edited: null, error: null, ...over,
});

const draft = (over: Record<string, unknown> = {}) => ({
  ...summary(), max_attempts: 5, subject: "Re: Quick question", text: "Hi Maya,\n\nThanks for the quick reply.",
  kb_used: [{ id: 12, title: "Westpeak pricing", category: "pricing", exists: true }],
  guard_state: "allowed", guard_action: null, guard_instruction: null, error_text: null,
  created_at: "2026-11-30T21:22:00.000Z", can_redraft: true, redraft_blocked: null, redraft_retry_in_s: 0, ...over,
});
const answer = (d: unknown, over: Record<string, unknown> = {}) => ({ ok: true, row_id: 7, draft: d, can_draft: false, draft_blocked: null, ...over });

const LIST = {
  kpis: {}, total: 1, offset: 0, limit: 200, types: [], states: ["open"], workspaces: ["westpeak"],
  rows: [{ id: 7, workspace: "westpeak", lead_email: "maya@northfield.test", state: "open", tag: "positive",
    response_type: "pricing_inquiry", received_at: "2026-11-30T21:22:00.000Z", ai_draft: summary({ status: "drafting" }) }],
};

async function boot(url = "/lead-dashboard", draftBody: unknown = answer(null)) {
  const s = await bootSpa(url, ["leaddashboard.js"], (c): Resp => {
    if (c.url.startsWith("/api/leaddashboard/draft?")) return { status: 200, body: draftBody };
    if (c.url.startsWith("/api/leaddashboard?") || c.url === "/api/leaddashboard") return { status: 200, body: LIST };
    return { status: 200, body: { ok: true } };
  });
  return s;
}

/** The real composer markup for row 7 plus its AI Draft cell, on the fake DOM. */
function mount(s: Awaited<ReturnType<typeof boot>>, ai: unknown) {
  s.run(`ldUi.data = ${J({ ...LIST, rows: [{ ...LIST.rows[0], ai_draft: ai }] })}; LD_SELECTED = 7`);
  s.dom.app.innerHTML = '<table><tr><td class="ld-draftcell" id="ld-draft-7"></td></tr></table><div class="ld-conv" data-row-id="7">' +
    String(s.run('ldComposeHtml({ row_id: 7, lead: "maya@northfield.test", messages: [] })')) + "</div>";
  return { body: s.dom.one("#ld-compose-body")!, subject: s.dom.one("#ld-compose-subject")!, slot: s.dom.one("#ad-slot")!, cell: s.dom.one("#ld-draft-7")! };
}
const apply = (s: Awaited<ReturnType<typeof boot>>, a: unknown) =>
  s.run(`LD_DRAFT[7] = ${J(a)}; ldDraftApply(document.querySelector(".ld-conv"), 7)`);

describe("AI reply drafts on the Lead Dashboard", () => {
  it("AID-UI-001: the AI Draft cell renders the label of each state: queued, drafting, ready, refused, failed, used, used-edited, none", async () => {
    const s = await boot();
    const cell = (r: unknown) => String(s.run(`ldDraftCell(${J(r)})`));
    const label = (r: unknown) => cell(r).replace(/<[^>]+>/g, "");
    expect(label({ ai_draft: summary({ status: "queued" }) })).toBe("Queued");
    expect(label({ ai_draft: summary({ status: "drafting" }) })).toBe("Drafting…");
    expect(label({ ai_draft: summary() })).toBe("✦ Draft ready");
    expect(label({ ai_draft: summary({ status: "refused" }) })).toBe("Refused by guard");
    expect(label({ ai_draft: summary({ status: "failed", error: "timeout" }) })).toBe("Draft failed");
    expect(label({ ai_draft: summary({ used_at: "2026-11-30T21:40:00.000Z", used_edited: false }) })).toBe("Draft sent");
    expect(label({ ai_draft: summary({ used_at: "2026-11-30T21:40:00.000Z", used_edited: true }) })).toBe("Draft sent · edited");
    expect(label({ ai_draft: null, ai_draft_skip: "negative" })).toBe("—");
    expect(label({ ai_draft: summary({ status: "cancelled" }) })).toBe("—");
    // colours as in mockup C: ready blue, working amber, problem red, sent grey
    expect(cell({ ai_draft: summary() })).toContain('class="ad-pill ad-ready"');
    expect(cell({ ai_draft: summary({ status: "queued" }) })).toContain('class="ad-pill ad-work"');
    expect(cell({ ai_draft: summary({ status: "drafting" }) })).toContain('class="ad-pill ad-work"');
    expect(cell({ ai_draft: summary({ status: "refused" }) })).toContain('class="ad-pill ad-bad"');
    expect(cell({ ai_draft: summary({ status: "failed" }) })).toContain('class="ad-pill ad-bad"');
    expect(cell({ ai_draft: summary({ used_at: "2026-11-30T21:40:00.000Z" }) })).toContain('class="ad-pill ad-sent"');
    // the dash explains itself, from the server's skip reason
    expect(cell({ ai_draft: null, ai_draft_skip: "off" })).toMatch(/title="[^"]*switched off/);
    expect(cell({ ai_draft: null, ai_draft_skip: "type_not_enabled" })).toMatch(/title="[^"]*response type/);
  });

  it("AID-UI-002: the header has 'AI Draft' between 'Waiting' and 'Message', and #ld-draft has five options with the selected one following ldUi.draft", async () => {
    const s = await boot();
    const table = String(s.run(`ldTableHtml(${J(LIST.rows)})`));
    const heads = [...table.matchAll(/<th[^>]*>([^<]*)<\/th>/g)].map((m) => m[1].trim());
    const i = heads.indexOf("AI Draft");
    expect(heads[i - 1]).toBe("Waiting");
    expect(heads[i + 1]).toBe("Message");
    expect(table).toContain('<col class="ld-c-wait"><col class="ld-c-draft"><col class="ld-c-msg">');
    expect(table).toMatch(/<td class="ld-draftcell" id="ld-draft-7">.*Drafting….*<\/td><td class="ld-msgcell">/);
    expect((table.match(/<col /g) || []).length).toBe((table.match(/<th[ >]/g) || []).length);

    const filters = () => String(s.run("ldFiltersHtml()"));
    const sel = (html: string) => /<select id="ld-draft"[^>]*>(.*?)<\/select>/.exec(html)![1];
    const opts = [...sel(filters()).matchAll(/<option value="([^"]*)"( selected)?>([^<]*)<\/option>/g)].map((m) => [m[1], m[3], !!m[2]]);
    expect(opts).toEqual([["", "All AI drafts", true], ["ready", "Draft ready", false], ["working", "Drafting", false],
      ["problem", "Failed or refused", false], ["none", "No draft", false]]);
    expect(filters().indexOf('id="ld-draft"')).toBeGreaterThan(filters().indexOf('id="ld-state"'));
    expect(filters().indexOf('id="ld-draft"')).toBeLessThan(filters().indexOf('class="ld-range"'));
    s.run('ldUi.draft = "problem"');
    expect(sel(filters())).toContain('<option value="problem" selected>Failed or refused</option>');
    expect((sel(filters()).match(/ selected/g) || []).length).toBe(1);
  });

  it("AID-UI-003: ?draft=ready is read into ldUi.draft, sent to GET /api/leaddashboard, and written back by ldNavigate() beside the other filters", async () => {
    const s = await boot("/lead-dashboard?draft=ready&workspace=westpeak");
    expect(s.run("ldUi.draft")).toBe("ready");
    const list = s.gets("/api/leaddashboard?");
    expect(list.length).toBe(1);
    const sent = new URLSearchParams(list[0].url.split("?")[1]);
    expect(sent.get("draft")).toBe("ready");
    expect(sent.get("workspace")).toBe("westpeak");

    s.run('ldUi.draft = "problem"; ldUi.state = "open"; ldNavigate()');
    await s.clock.flush();
    const back = new URLSearchParams(s.location.search);
    expect(back.get("draft")).toBe("problem");
    expect(back.get("state")).toBe("open");
    expect(back.get("workspace")).toBe("westpeak");

    // no filter: the param is absent from both the URL and the request
    s.run('ldUi.draft = ""; ldNavigate()');
    await s.clock.flush();
    expect(new URLSearchParams(s.location.search).has("draft")).toBe(false);
    expect(s.gets("/api/leaddashboard?").pop()!.url).not.toContain("draft=");
  });

  it("AID-UI-004: draft text, knowledge base titles, guard instruction and error text containing <script> are rendered escaped", async () => {
    const s = await boot();
    const bar = (d: unknown, mode = "") => String(s.run(`ldDraftBarHtml(${J(answer(d))}, ${J(mode)})`));
    const kb = [{ id: 12, title: `Pricing ${XSS}`, category: `pricing${XSS}`, exists: true }, { id: 13, title: `Gone ${XSS}`, category: "faq", exists: false }];
    const all = [
      bar(draft({ text: `Hi ${XSS}`, kb_used: kb }), "held"),
      bar(draft({ text: `Hi ${XSS}`, kb_used: kb }), "offer"),
      bar(draft({ status: "refused", text: `Hi ${XSS}`, guard_instruction: `Do NOT send this draft. ${XSS}`, kb_used: kb })),
      bar(draft({ status: "failed", text: null, error: "timeout", error_text: `No draft ${XSS}`, kb_used: [] })),
    ];
    for (const html of all) {
      expect(html).not.toContain("<script");
      expect(html).not.toContain("</script");
    }
    expect(all[0]).toContain("Pricing &lt;script&gt;alert(1)&lt;/script&gt;");
    expect(all[2]).toContain('<div class="ad-refused-text">Hi &lt;script&gt;alert(1)&lt;/script&gt;</div>');
    expect(all[2]).toContain("<b>Why:</b> &lt;script&gt;alert(1)&lt;/script&gt;");
    expect(all[3]).toContain("<b>Why:</b> No draft &lt;script&gt;alert(1)&lt;/script&gt; Nothing was sent to the lead. You can write the reply yourself below.");
    // a deleted entry is a plain chip; a live one links to its editor
    expect(all[0]).toMatch(/<a class="ad-chip" href="\/ai-responder\?entry=12"/);
    expect(all[0]).toMatch(/<span class="ad-chip ad-chip-gone"[^>]*><i>FAQ<\/i>Gone /);
    // the bars of mockups D, E and F, word for word
    expect(all[0]).toContain("✦ AI draft</b>");
    expect(all[0]).toContain("written 21:24 UTC by JetHatch · passed the reply guard · attempt 1");
    expect(all[0]).toContain('data-ad="redraft">↻ Redraft</button>');
    expect(all[0]).toContain('data-ad="clear">Clear draft</button>');
    expect(all[2]).toContain("AI draft refused by the reply guard</b>");
    expect(all[2]).toContain("Refused draft (not placed in the reply box)");
    expect(all[3]).toContain("AI draft failed</b>");
    expect(all[3]).toContain("21:24 UTC · attempt 1 of 5");
    expect(all[3]).toContain('data-ad="redraft">↻ Try again</button>');
    expect(String(s.run(`ldDraftBarHtml(${J(answer(null, { can_draft: true }))}, "")`))).toContain('data-ad="redraft">Draft with AI</button>');
    expect(String(s.run(`ldDraftBarHtml(${J(answer(null))}, "")`))).toBe("");
  });

  it("AID-UI-005: a refused draft never pre-fills: the textarea stays empty and the refused text appears only in the reference block", async () => {
    const s = await boot();
    const refused = draft({ status: "refused", text: "Tomorrow at 7:00 AM works.", guard_state: "refused", guard_instruction: "Offer real open slots instead." });
    const el = mount(s, summary({ status: "refused" }));
    apply(s, answer(refused));
    expect(el.body.value).toBe("");
    expect(el.subject.value).toBe("");
    expect(el.slot.innerHTML).toContain('<div class="ad-refused-text">Tomorrow at 7:00 AM works.</div>');
    expect(el.slot.innerHTML).toContain("<b>Why:</b> Offer real open slots instead.");
    expect((el.body as unknown as { placeholder: string }).placeholder)
      .toBe("Write your reply yourself, or click Redraft: the guard’s reason is passed to the agent.");
    expect(s.run("ldDraftHeldId(7)")).toBe(null);
    // the same holds for a failed attempt, and the box stays usable
    apply(s, answer(draft({ status: "failed", text: null, error: "timeout", error_text: "The agent did not answer in time." })));
    expect(el.body.value).toBe("");
    expect(s.run("ldDraftHeldId(7)")).toBe(null);
    // a ready draft on a row that is already answered is offered, not placed
    s.run('ldUi.data.rows[0].state = "answered"');
    apply(s, answer(draft()));
    expect(el.body.value).toBe("");
    expect(el.slot.innerHTML).toContain('data-ad="use">Use draft</button>');
  });

  it("AID-UI-006: typed text is protected: with a non-empty composer a poll result of ready leaves the textarea alone and shows the 'Use draft' prompt", async () => {
    const s = await boot("/lead-dashboard", answer(draft()));
    const el = mount(s, summary({ status: "drafting" }));
    apply(s, answer(draft({ status: "drafting", text: null, subject: null, kb_used: [] })));
    expect(el.slot.innerHTML).toContain("AI draft · Drafting…");
    el.body.value = "my own words";
    const before = s.gets("/api/leaddashboard/draft?").length;

    s.run(`ldDraftPollApply(${J({ "7": summary() })})`);
    await s.clock.flush();
    expect(s.gets("/api/leaddashboard/draft?").length).toBe(before + 1); // the open row re-reads its draft
    expect(el.body.value).toBe("my own words");
    expect(el.slot.innerHTML).toContain("A draft is ready</b>");
    expect(el.slot.innerHTML).toContain('data-ad="use">Use draft</button>');
    expect(el.cell.innerHTML).toContain("✦ Draft ready"); // only the cell was repainted
    expect(s.run("ldDraftHeldId(7)")).toBe(null);          // a reply typed by hand carries no draft_id

    // an unchanged poll answer repaints nothing and reads nothing
    el.cell.innerHTML = "untouched";
    s.run(`ldDraftPollApply(${J({ "7": summary() })})`);
    await s.clock.flush();
    expect(el.cell.innerHTML).toBe("untouched");
    expect(s.gets("/api/leaddashboard/draft?").length).toBe(before + 1);

    // the counter-case: an empty box is filled, and the reply then carries the draft
    const s2 = await boot("/lead-dashboard", answer(draft()));
    const el2 = mount(s2, summary({ status: "drafting" }));
    s2.run(`ldDraftPollApply(${J({ "7": summary() })})`);
    await s2.clock.flush();
    expect(el2.body.value).toBe("Hi Maya,\n\nThanks for the quick reply.");
    expect(el2.subject.value).toBe("Re: Quick question");
    expect(el2.slot.innerHTML).toContain('data-ad="clear">Clear draft</button>');
    expect(s2.run("ldDraftHeldId(7)")).toBe(4812);
    el2.body.value = "Hi Maya, edited by a person.";
    s2.run(`ldDraftApply(document.querySelector(".ld-conv"), 7)`);
    expect(el2.body.value).toBe("Hi Maya, edited by a person.");
    expect(s2.run("ldDraftHeldId(7)")).toBe(4812); // still the same draft after edits
  });

  it("AID-UI-007: a placed draft is read from its first line in a taller box; title and reason of a refused or failed bar come before the part that scrolls; badges are never cut", async () => {
    const s = await boot();
    const el = mount(s, summary());
    const conv = s.dom.one(".ld-conv")!;
    const box = el.body as unknown as { scrollTop: number };
    box.scrollTop = 140; // where a caret at the end would have left it
    apply(s, answer(draft()));
    expect(el.body.value).toBe("Hi Maya,\n\nThanks for the quick reply.");
    expect(box.scrollTop).toBe(0);
    expect(conv.classList.contains("ad-held")).toBe(true); // app.css sizes the box for reading on .ad-held only

    // Clear draft, a refused draft and "no draft" all hand the box back to master's sizing
    s.run("ldDraftClear(7)");
    expect(conv.classList.contains("ad-held")).toBe(false);
    s.run("delete LD_DRAFT_BOX[7]");
    apply(s, answer(draft()));
    expect(conv.classList.contains("ad-held")).toBe(true);
    apply(s, answer(draft({ status: "refused", text: "Tomorrow at 7:00 AM works.", guard_instruction: "Offer real open slots instead." })));
    expect(conv.classList.contains("ad-held")).toBe(false);

    // refused / failed: head = title, button, reason; the struck-through text and the chips follow in .ad-bar-more
    const html = el.slot.innerHTML;
    const head = html.indexOf('<div class="ad-bar-head">'), more = html.indexOf('<div class="ad-bar-more">');
    expect(head).toBeGreaterThan(-1);
    expect(more).toBeGreaterThan(head);
    for (const first of ["AI draft refused by the reply guard</b>", 'data-ad="redraft"', "<b>Why:</b> Offer real open slots instead."]) {
      expect(html.indexOf(first)).toBeGreaterThan(head);
      expect(html.indexOf(first)).toBeLessThan(more);
    }
    expect(html.indexOf('<div class="ad-refused-text">')).toBeGreaterThan(more);
    expect(html.indexOf("Knowledge base used")).toBeGreaterThan(more);
    const failed = String(s.run(`ldDraftBarHtml(${J(answer(draft({ status: "failed", text: null, error_text: "No answer in time.", kb_used: [] })))}, "")`));
    expect(failed).toContain('<div class="ad-bar-head">');
    expect(failed).not.toContain("ad-bar-more"); // nothing to scroll: title and reason are the whole bar

    // the stylesheet half: only the refused text scrolls, the badge wraps instead of ending in an ellipsis,
    // and the split table drops the <col>s of the cells it hides (else AI Draft gets the Waiting width)
    const css = fs.readFileSync(new URL("../../public/app.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const rule = (sel: string) => (css.split("\n").find((l) => l.startsWith(sel + " {")) || "");
    expect(rule(".ad-refused-text")).toMatch(/max-height: \d+px; overflow-y: auto/);
    expect(rule(".ad-pill")).not.toMatch(/ellipsis|nowrap|overflow: hidden/);
    expect(css).toMatch(/\.ld-main\.split \.ld-table col\.ld-c-wait \{ display: none; \}/);
    expect(css).toMatch(/\.ld-conv\.ad-held \.ld-compose-body \{ max-height: \d+px; \}/);
  });
});
