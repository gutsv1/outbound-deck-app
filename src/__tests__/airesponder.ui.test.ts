// AID-UI-007..010 -- the AI Responder page as it is actually drawn, in
// public/airesponder.js (plus its rail item and route in public/app.js).
//
// WHY THIS FILE EXISTS: the page is where an admin decides what the AI may
// write and whether it writes at all. Three things on it must never drift
// from the server: which reply types are locked off (a locked type that
// looks tickable is a promise the server will not keep), who turned the
// switch on and when, and the 4,000 character limit of one entry. They are
// strings and attributes, invisible to the route tests, so they are asserted
// here against the shipped files.
//
// HOW: the node:vm pattern of agents.ui.test.ts through helpers/spa.ts. The
// real app.js helpers (esc, rail, route) run; render functions are string
// builders, so no jsdom.

import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { bootSpa, type Call, type Resp } from "./helpers/spa";

const pub = (f: string) => fs.readFileSync(new URL(`../../public/${f}`, import.meta.url), "utf8");

const OPTIONS = {
  types: [
    { key: "demo_request", label: "Demo Request", locked: false },
    { key: "interested", label: "Interested", locked: false },
    { key: "referral", label: "Referral", locked: false },
    { key: "not_interested", label: "Not Interested", locked: true },
    { key: "auto_reply", label: "Auto Reply", locked: true },
  ],
  workspaces: [{ key: "westpeak", label: "Westpeak" }, { key: "inlume", label: "Inlume" }],
  categories: [{ key: "pricing", label: "Pricing" }, { key: "do_not_say", label: "Do not say" }],
};

const entry = (id: number, over: Record<string, unknown> = {}) => ({
  id, title: `Entry ${id}`, category: "pricing", scope: "westpeak", content: "x".repeat(765), active: true,
  used_7d: 31, updated_at: "2026-11-30T18:12:00.000Z", updated_by: "jasper@westpeak.example", ...over,
});

function view(over: Record<string, unknown> = {}) {
  return {
    ok: true,
    settings: {
      enabled: true, enabled_by: "jasper@westpeak.example", enabled_at: "2026-11-30T21:05:00.000Z",
      types: ["demo_request", "interested"], workspaces: ["westpeak"], campaigns: [], daily_cap: 200,
    },
    options: OPTIONS,
    connection: { configured: true, missing: [], board_id_set: true, agent_id_set: true, last_card_at: null, last_error: null },
    today: { cards: 14, ready: 11, drafting: 1, refused: 1, failed: 1, cap: 200 },
    kb: [entry(12), entry(13, { title: "Black Friday (ended)", active: false, used_7d: 0 })],
    ...over,
  };
}

const OFF = {
  settings: { enabled: false, enabled_by: null, enabled_at: null, types: ["demo_request"], workspaces: ["westpeak"], campaigns: [], daily_cap: 200 },
  connection: {
    configured: false, missing: ["JETHATCH_API_KEY", "AIDRAFT_BOARD_ID", "AIDRAFT_AGENT_ID"],
    board_id_set: false, agent_id_set: false, last_card_at: null, last_error: null,
  },
  today: { cards: 0, ready: 0, drafting: 0, refused: 0, failed: 0, cap: 200 },
  kb: [],
};

async function boot(url: string, body: unknown, put?: (c: Call) => Resp) {
  return bootSpa(url, ["airesponder.js"], (c) =>
    c.method === "GET" ? { status: 200, body } : put ? put(c) : { status: 200, body });
}
const J = (v: unknown) => JSON.stringify(v);

describe("AI Responder page", () => {
  it("AID-UI-007: the rail shows AI Responder after Integrations for an admin and omits it when state.perms.ai_responder === 'none'", async () => {
    const s = await boot("/ai-responder", view());
    const rail = String(s.run('rail("ai-responder")'));
    expect(rail).toMatch(/href="\/ai-responder"\s+data-nav="ai-responder" aria-current="page"/);
    expect(rail).toContain("AI Responder");
    expect(rail.indexOf('data-nav="ai-responder"')).toBeGreaterThan(rail.indexOf('data-nav="integrations"'));
    expect(rail.indexOf('data-nav="ai-responder"')).toBeLessThan(rail.indexOf('data-nav="people"'));
    s.run('state.appRole = "admin"; state.perms = { ai_responder: "none", mailboxes: "action" }');
    expect(String(s.run('rail("")'))).not.toContain('data-nav="ai-responder"');
    expect(String(s.run('rail("")'))).toContain('data-nav="integrations"');
    // TASK-004-017 (finding l): the group follows the PAGE PERMISSION, not the
    // legacy `role` column. An account whose role is 'member' but which is an
    // Admin by app_role is refused nothing by the server, so it must see the
    // item — otherwise Jasper cannot reach the page the video is about.
    s.run('state.me.role = "member"; state.appRole = "admin"; state.perms = { users: "action", invites: "action", ai_responder: "action", mailboxes: "action" }');
    const byPerm = String(s.run('rail("")'));
    expect(byPerm).toContain('data-nav="ai-responder"');
    expect(byPerm).toContain('data-nav="users"');
    // A real member loses it, as before.
    s.run('state.me.role = "member"; state.appRole = "member"; state.perms = { users: "none", invites: "none", ai_responder: "none", mailboxes: "view" }');
    const member = String(s.run('rail("")'));
    expect(member).not.toContain('data-nav="ai-responder"');
    expect(member).not.toContain('data-nav="users"');
  });

  it("AID-UI-007: /ai-responder routes to viewAiResponder and loads GET /api/airesponder; a non-admin gets viewForbidden", async () => {
    const s = await boot("/ai-responder", view());
    expect(s.run("state.mounted")).toBe("ai-responder");
    expect(s.gets("/api/airesponder").length).toBe(1);
    expect(s.dom.one("#ar-master")).not.toBeNull();
    expect(pub("app.js")).toMatch(/screensMissing\(\)[\s\S]{0,700}typeof viewAiResponder/);

    for (const setup of [
      'state.appRole = "manager"; state.perms = { ai_responder: "action" }',
      'state.appRole = "member"; state.perms = {}',
      'state.appRole = "admin"; state.perms = { ai_responder: "none" }',
    ]) {
      s.run(setup + "; route()");
      expect(s.run("state.mounted")).toBe("forbidden");
      expect(s.dom.app.innerHTML).toContain("You don’t have access to AI Responder");
      expect(s.dom.one("#ar-master")).toBeNull();
    }
    s.run('state.appRole = "super_admin"; state.perms = {}; route()');
    expect(s.run("state.mounted")).toBe("ai-responder");
  });

  it("AID-UI-008: locked types render disabled and unticked, whatever the settings say; other types follow the settings", async () => {
    const s = await boot("/ai-responder", view());
    const d = view();
    (d.settings.types as string[]).push("not_interested");
    const html = String(s.run(`arSettingsHtml(${J(d)}, arFormFrom(${J(d.settings)}))`));
    const box = (key: string) => new RegExp(`<label class="([^"]*)"><input type="checkbox" data-ar-type="${key}"([^>]*)>`).exec(html)!;
    for (const key of ["not_interested", "auto_reply"]) {
      expect(box(key)[1]).toContain("is-locked");
      expect(box(key)[2]).toContain(" disabled");
      expect(box(key)[2]).not.toContain("checked");
    }
    expect(box("demo_request")[2]).toBe(" checked");
    expect(box("referral")[2]).toBe("");
    expect(html).toContain("Greyed types are never drafted: negative replies, do-not-contact and automatic replies. This cannot be changed here.");
    // The saved list never carries a locked key either.
    expect(s.run(`arSettingsChanges(${J(view())}, { types: ["demo_request", "auto_reply"], workspaces: ["westpeak"], campaigns: "", daily_cap: "200" })`))
      .toEqual({ types: ["demo_request"] });
  });

  it("AID-UI-008: switch state, who and when come from the API (ON, and OFF while not connected); no key is shown", async () => {
    const s = await boot("/ai-responder", view());
    const on = String(s.run(`arMasterHtml(${J(view())})`));
    expect(on).toMatch(/id="ar-enabled" role="switch" aria-checked="true"/);
    expect(on).toContain("AI reply drafts are ON");
    expect(on).toContain("Every new qualifying reply gets one draft. Nothing is ever sent automatically.");
    expect(on).toContain("Turned on 30 Nov 21:05 UTC by jasper@westpeak.example");
    expect(on).toContain("Today: <b>14</b> drafts · 11 ready · 1 drafting · 1 refused · 1 failed");
    expect(String(s.run(`arConnectionHtml(${J(view())})`))).toContain("Daily limit <b>14 / 200</b> used");

    const evil = view();
    evil.settings.enabled_by = '<img src=x onerror="1">';
    expect(String(s.run(`arMasterHtml(${J(evil)})`))).toContain("by &lt;img src=x onerror=&quot;1&quot;&gt;");

    const off = view(OFF);
    const m = String(s.run(`arMasterHtml(${J(off)})`));
    expect(m).toMatch(/id="ar-enabled" role="switch" aria-checked="false"[^>]* disabled/);
    expect(m).toContain("AI reply drafts are OFF");
    expect(m).toContain("Finish the JetHatch connection below before this can be turned on.");
    expect(m).toContain("Off since deploy");
    expect(m).toContain("Today: 0 drafts");
    const page = String(s.run(`arPageHtml(${J(off)})`));
    expect(page).toContain("JetHatch <b>not connected</b>");
    expect(page).toContain("Needs: API key that can create cards · a board · a drafting agent");
    expect(page).toContain("<strong>One-time setup by an engineer.</strong>");
    expect(page).toContain("No knowledge base entries yet.");
    expect(page).not.toMatch(/JETHATCH_API_KEY|AIDRAFT_/);
  });

  it("AID-UI-008: turning ON opens a confirm dialog and writes only after it; Cancel leaves it OFF; refusals are explained", async () => {
    const off = view({ ...OFF, connection: view().connection, kb: [entry(12)] });
    let answer: Resp = { status: 422, body: { ok: false, error: "kb_empty" } };
    const s = await boot("/ai-responder", off, () => answer);
    const puts = () => s.calls.filter((c) => c.method === "PUT");
    s.dom.one("#ar-enabled")!.fire("click");
    expect(s.dom.one("#ar-dialog")!.getAttribute("role")).toBe("dialog");
    s.dom.one("#ar-d-cancel")!.fire("click");
    await s.clock.flush();
    expect(s.dom.one("#ar-dialog")).toBeNull();
    expect(puts().length).toBe(0);
    expect(s.dom.one("#ar-enabled")!.getAttribute("aria-checked")).toBe("false");

    s.dom.one("#ar-enabled")!.fire("click");
    s.dom.one("#ar-d-ok")!.fire("click");
    await s.clock.flush();
    expect(puts().map((c) => c.url)).toEqual(["/api/airesponder/settings"]);
    expect(s.dom.one("#ar-switch-error")!.innerHTML).toContain("empty knowledge base");
    expect(s.dom.one("#ar-enabled")!.getAttribute("aria-checked")).toBe("false");

    answer = { status: 200, body: view({ kb: [entry(12)] }) };
    s.dom.one("#ar-enabled")!.fire("click");
    s.dom.one("#ar-d-ok")!.fire("click");
    await s.clock.flush();
    expect(s.dom.one("#ar-enabled")!.getAttribute("aria-checked")).toBe("true");
    expect(s.dom.one("#ar-switch-error")).toBeNull();
    // OFF needs no dialog.
    answer = { status: 200, body: off };
    s.dom.one("#ar-enabled")!.fire("click");
    await s.clock.flush();
    expect(puts().length).toBe(3);
    expect(s.dom.one("#ar-enabled")!.getAttribute("aria-checked")).toBe("false");

    expect(String(s.run('arErrorText({ error: "jethatch_unconfigured", missing: ["AIDRAFT_BOARD_ID"] })'))).toContain("Needs: a board.");
    expect(String(s.run('arErrorText({ error: "last_active_entry" })'))).toContain("turn drafts off first");
    expect(String(s.run('arErrorText({ error: "bad_input", field: "daily_cap" })'))).toContain("daily limit");
  });

  it("AID-UI-009: the counter reads 'n / 4,000 characters' and Save entry is disabled above the limit", async () => {
    const s = await boot("/ai-responder?entry=12", view());
    // ?entry=<id> reopened the entry beside the list, its row highlighted.
    expect(s.dom.one("#ar-editor")).not.toBeNull();
    const root = s.dom.one("#ar-root")!.innerHTML;
    expect(root).toMatch(/class="ld-row ar-row is-sel" data-ar-entry="12"/);
    expect(root).toContain("Last edited 30 Nov 18:12 UTC by jasper@westpeak.example · used in 31 drafts this week");
    expect(s.dom.one("#ar-e-count")!.textContent).toBe("765 / 4,000 characters");
    expect(s.dom.one("#ar-e-save")!.disabled).toBe(false);

    const ed = (n: number) => String(s.run(`arEditorHtml(arEditorFor(arUi.data, ${J(entry(12, { content: "y".repeat(n) }))}), arUi.data)`));
    expect(ed(4000)).toContain(">4,000 / 4,000 characters<");
    expect(ed(4000)).toMatch(/id="ar-e-save">Save entry</);
    expect(ed(4001)).toContain('class="ar-e-count is-over" id="ar-e-count">4,001 / 4,000 characters<');
    expect(ed(4001)).toMatch(/id="ar-e-save" disabled>Save entry</);

    // Live: typing past the limit disables Save without a repaint, and back.
    const area = s.dom.one("#ar-e-content")!, save = s.dom.one("#ar-e-save")!;
    area.value = "z".repeat(4001);
    area.fire("input");
    expect(s.dom.one("#ar-e-count")!.textContent).toBe("4,001 / 4,000 characters");
    expect(save.disabled).toBe(true);
    area.value = "z".repeat(12);
    area.fire("input");
    expect(s.dom.one("#ar-e-count")!.textContent).toBe("12 / 4,000 characters");
    expect(save.disabled).toBe(false);
    expect(s.run("arDirty()")).toBe(true);
  });

  it("AID-UI-010: index.html lists airesponder.js right after leaddashboard.js; the .ar-* CSS block sits before the Mailboxes AA layer", () => {
    const scripts = [...pub("index.html").matchAll(/<script[^>]*src="\/([\w.]+)"/g)].map((m) => m[1]);
    expect(scripts.indexOf("airesponder.js")).toBe(scripts.indexOf("leaddashboard.js") + 1);
    expect(scripts[0]).toBe("app.js");
    const css = pub("app.css");
    const ar = css.indexOf(".ar-master"), aa = css.indexOf("Mailboxes AA layer");
    expect(ar).toBeGreaterThan(0);
    expect(css.lastIndexOf(".ar-")).toBeLessThan(aa);
    expect(css.slice(aa)).toMatch(/#mh-root, #md-root \{/);
  });
});
