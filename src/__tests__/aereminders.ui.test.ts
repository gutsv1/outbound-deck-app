// AE Reminders screen (/ae-reminders): public/aereminders.js as drawn, via
// bootSpa() (helpers/spa.ts), the aeload.ui pattern. The server owns states,
// labels and counts; these cases pin that the screen draws them, escapes
// them, and keeps the filters in the URL.

import { describe, expect, it } from "vitest";
import fs from "node:fs";
import { bootSpa, type Call, type Resp } from "./helpers/spa";

// EVERY script index.html loads, in order, as the browser does: a top-level
// name clash with another screen (2026-12-11) only shows up with all of them.
const SCRIPTS = [...fs.readFileSync(new URL("../../public/index.html", import.meta.url), "utf8")
  .matchAll(/<script [^>]*src="\/([^"]+\.js)"/g)].map((m) => m[1]).filter((f) => f !== "app.js");

const row = (o: Record<string, unknown>) => ({
  id: 1, kind: "24h", mode: "live", state: "sent", ae: { email: "bob@westpeak.example", name: "Bob" },
  invitee: { email: "ana@prospect.com", name: "Ana <b>Prospect</b>" }, demo_at: "2026-12-12T17:00:00.000000Z",
  subject: "Your Westpeak demo tomorrow at 9:00 AM PST", gmail_id: "gm-123", attempts: 1, detail: null,
  created_at: "2026-12-11T17:00:00.000Z", sent_at: "2026-12-11T17:00:05.000Z", next_attempt_at: null, ...o,
});

const BODY = {
  ok: true, filters: { status: "all", mode: "all", days: 7, ae: "all" },
  settings: { mode: "shadow", routes: ["outbound"], bcc: null }, configured: { service_account: true },
  counts: { sent: 1, shadow: 4, skipped: 2, failed: 1, retrying: 0, sending: 0 },
  aes: [{ email: "bob@westpeak.example", name: "Bob" }],
  rows: [row({}), row({ id: 2, state: "skipped", gmail_id: null, sent_at: null, detail: "AE is not on westpeak.example" }),
    row({ id: 3, state: "failed", gmail_id: null, sent_at: null, detail: "token_invalid_grant", kind: "1h" })],
  truncated: false,
};

function respond(c: Call): Resp {
  const u = new URL(c.url, "https://outbound-deck.test");
  if (u.pathname === "/api/ae-reminders") return { status: 200, body: BODY };
  return { status: 200, body: { ok: true } };
}

async function boot(url = "/ae-reminders") {
  const s = await bootSpa(url, SCRIPTS, respond);
  await s.clock.flush();
  const html = () => ["#aer-top", "#aer-filters", "#aer-body"].map((sel) => s.dom.one(sel)?.innerHTML ?? "").join("");
  const loads = () => s.calls.map((c) => c.url).filter((x) => x.startsWith("/api/ae-reminders"));
  return { ...s, html, loads };
}

describe("AE Reminders screen", () => {
  it("draws the mode, tiles and one row per reminder, escaped", async () => {
    const s = await boot();
    const h = s.html();
    expect(s.dom.one("#aer-root")!.innerHTML).toContain("AE Reminders");
    expect(h).toContain("Mode: shadow");
    expect(h).toContain("Shadow (would send)");
    expect(h).toContain("Google service account set");
    expect(h).toContain("Gmail id gm-123");
    expect(h).toContain("AE is not on westpeak.example");
    expect(h).toContain("token_invalid_grant");
    expect(h).toContain("1h reminder");
    expect(h).toContain("Ana &lt;b&gt;Prospect&lt;/b&gt;");
    expect(h).not.toContain("<b>Prospect</b>");
    expect(s.loads()).toEqual(["/api/ae-reminders"]);
  });

  it("the rail offers AE Reminders", async () => {
    const s = await boot();
    const rail = String(s.run(`rail("ae-reminders")`));
    expect(rail).toMatch(/is-active" href="\/ae-reminders"/);
    expect(rail.indexOf('href="/ae-load"')).toBeLessThan(rail.indexOf('href="/ae-reminders"'));
  });

  it("filters reload with the query and keep it in the URL", async () => {
    const s = await boot();
    s.dom.one("#aer-root")!.fire("click", { target: s.dom.query("[data-aer-status]").find((b) => b.dataset.aerStatus === "sent")! });
    await s.clock.flush();
    expect(s.loads().at(-1)).toBe("/api/ae-reminders?status=sent");
    expect(s.location.pathname + s.location.search).toBe("/ae-reminders?status=sent");
  });

  it("a deep link with filters loads them", async () => {
    const s = await boot("/ae-reminders?status=failed&days=30");
    expect(s.loads()).toEqual(["/api/ae-reminders?status=failed&days=30"]);
  });
});
