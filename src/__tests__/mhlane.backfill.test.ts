// Migration 0030 (lane backfill) gives existing rows exactly the lane the
// sweep now writes (mhLaneFor): westpeak by domain, other workspaces untouched.
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mhLaneFor } from "../mhlane";
import { createHarness, type Harness } from "./helpers/harness";
import { seedDomain, seedMailbox } from "./helpers/mbxfx";

const SLOW = 30_000;
const M0030 = new URL("../../migrations/0030_sdr_mh_fold_inlume_bryt.sql", import.meta.url);
const stmts = () => readFileSync(M0030, "utf8").replace(/--.*$/gm, "").split(";").map((s) => s.trim()).filter(Boolean);

let h: Harness;
beforeEach(async () => { h = await createHarness(); }, SLOW);
afterEach(async () => { await h.dispose(); });

describe("0030 lane backfill", () => {
  it("matches mhLaneFor for mailboxes, domains, events and guard rows; idempotent", async () => {
    const boxes: [string, string][] = [
      ["a@inlumemedia.example", "westpeak"], ["b@GetInlume.example", "westpeak"], ["c@getbryt.example", "westpeak"],
      ["d@brytservices.example", "westpeak"], ["e@trywestpeak.example", "westpeak"], ["f@getbryt.example", "pelicaniq"],
    ];
    for (const [email, workspace] of boxes) await seedMailbox(h.env, email, { workspace, lane: "westi" });
    for (const [email, workspace] of boxes) {
      const domain = email.split("@")[1];
      await seedDomain(h.env, domain, { workspace, lane: "unmapped" }).catch(() => undefined);
    }
    const db = h.env.DB;
    await db.prepare(`INSERT INTO sdr_mh_events (at, kind, severity, workspace, lane, domain, detail, shadow)
      VALUES ('2026-11-01', 'level_red', 'damage', 'westpeak', 'westi', 'trybryt.example', 'x', 0),
             ('2026-11-01', 'scope_missing', 'info', 'westpeak', 'westi', NULL, 'x', 0)`).run();
    await db.prepare(`INSERT INTO sdr_mh_guard_events (created_at, guard, mode, decision, workspace, lane, eaccount)
      VALUES ('2026-11-01', 'right_mailbox', 'shadow', 'pass', 'westpeak', 'westi', 'z@inlume-hello.example')`).run();
    for (let i = 0; i < 2; i++) for (const s of stmts()) await db.prepare(s).run();

    const mb = (await db.prepare("SELECT email, workspace, lane FROM sdr_mh_mailboxes").all<Record<string, string>>()).results;
    for (const m of mb) {
      expect(m.lane, m.email).toBe(m.workspace === "westpeak" ? mhLaneFor("westpeak", m.email) : "westi");
    }
    expect(mb.find((m) => m.email === "f@getbryt.example")!.lane).toBe("westi"); // pelicaniq row untouched
    const dom = (await db.prepare("SELECT domain, workspace, lane FROM sdr_mh_domains WHERE workspace = 'westpeak'").all<Record<string, string>>()).results;
    for (const d of dom) expect(d.lane, d.domain).toBe(mhLaneFor("westpeak", d.domain));
    const ev = (await db.prepare("SELECT domain, lane FROM sdr_mh_events ORDER BY id").all<Record<string, string>>()).results;
    expect(ev.map((e) => e.lane)).toEqual(["bry", "westi"]);
    const g = await db.prepare("SELECT lane FROM sdr_mh_guard_events").first<{ lane: string }>();
    expect(g!.lane).toBe("inlu");
  }, SLOW);
});
