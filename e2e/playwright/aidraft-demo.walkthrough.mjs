// The recorded walkthrough of "AI reply drafts" for the narrated QA video
// (plan section 9). It drives the LOCAL demo instance of
// scripts/aidraft-demo.sh shot by shot, at a human pace, and records the
// screen. Shot ids match docs/ai-reply-drafts/demo-script.md, where the
// narration for each shot is written.
//
//   bash scripts/aidraft-demo.sh start            # (or `run` in the background)
//   node e2e/playwright/aidraft-demo.walkthrough.mjs --out=/tmp/aidraft-video [--speed=1] [--base=http://127.0.0.1:8791]
//
// Writes into --out: walkthrough.webm (1440x900), one <shot id>.png per shot
// (taken when the shot has reached its expected text) and shots.json with
// each shot's start and end second in the video, for lining up the narration.
// Every shot ASSERTS what must be on screen; a failed shot is reported, a
// <shot id>-FAILED.png is kept, and the script exits 1.
//
// It first runs `aidraft-demo.sh reset --empty-start`, so each take starts
// from the same state: switch OFF, empty knowledge base, twelve seeded leads.
// It only ever talks to http://127.0.0.1 and refuses any other --base.

import { execFileSync } from "node:child_process";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";
import { DEMO_USERS } from "../../scripts/aidseed/demo-users.mjs";
import { installCursor, pacer } from "./aidraftdemo/pace.mjs";
import { CONFIG_SHOTS } from "./aidraftdemo/shots-config.mjs";
import { DRAFT_SHOTS } from "./aidraftdemo/shots-drafts.mjs";
import { CLOSING_SHOTS } from "./aidraftdemo/shots-closing.mjs";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const arg = (k) => process.argv.find((a) => a.startsWith(`--${k}=`))?.split("=").slice(1).join("=");
const out = arg("out") && resolve(arg("out"));
const base = arg("base") || "http://127.0.0.1:8791";
const speed = Number(arg("speed") || 1);
if (!out || !/^http:\/\/127\.0\.0\.1:\d+$/.test(base) || !(speed > 0)) {
  console.error("usage: aidraft-demo.walkthrough.mjs --out=DIR [--speed=1] [--base=http://127.0.0.1:<port>]");
  process.exit(2);
}

/** `bash scripts/aidraft-demo.sh <args>` on the same instance. */
const demo = (...args) => execFileSync("bash", [resolve(ROOT, "scripts/aidraft-demo.sh"), ...args],
  { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, DEMO_PORT: new URL(base).port } });

mkdirSync(out, { recursive: true });
demo("reset", "--empty-start");

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || "/usr/local/bin/chromium", args: ["--no-sandbox"] });
const context = await browser.newContext({
  baseURL: base, viewport: { width: 1440, height: 900 }, recordVideo: { dir: out, size: { width: 1440, height: 900 } },
});
await installCursor(context);
const signIn = async (role) => {
  await context.clearCookies();
  await context.addCookies([{ name: "sdr_session", value: DEMO_USERS[role].token, url: base, httpOnly: true, sameSite: "Lax" }]);
};
await signIn("admin");
const page = await context.newPage();
page.setDefaultTimeout(15_000);
// Unsaved-text questions (Redraft, Use draft, leaving an entry) are answered "OK".
page.on("dialog", (d) => d.accept().catch(() => {}));
// A script error on the page is a finding even when every shot passes.
const pageErrors = [];
page.on("pageerror", (e) => pageErrors.push(String(e).slice(0, 300)));
const t0 = Date.now();
/** An extra still inside a shot (the states that pass by: Queued, Drafting, the dialog). */
const snap = (name) => page.screenshot({ path: resolve(out, `${name}.png`) });
const ctx = { page, expect, demo, signIn, snap, base, p: pacer(page, speed), users: DEMO_USERS };

const shots = [];
for (const shot of [...CONFIG_SHOTS, ...DRAFT_SHOTS, ...CLOSING_SHOTS]) {
  const rec = { id: shot.id, title: shot.title, start_s: (Date.now() - t0) / 1000, ok: true };
  try {
    await shot.run(ctx);
    await page.screenshot({ path: resolve(out, `${shot.id}.png`) });
  } catch (e) {
    rec.ok = false;
    rec.error = String(e?.message ?? e).split("\n").slice(0, 8).join(" | ");
    await page.screenshot({ path: resolve(out, `${shot.id}-FAILED.png`) }).catch(() => {});
  }
  rec.end_s = (Date.now() - t0) / 1000;
  shots.push(rec);
  console.log(`${rec.ok ? "ok  " : "FAIL"} ${rec.id}  ${rec.start_s.toFixed(1)}s-${rec.end_s.toFixed(1)}s  ${rec.title}${rec.ok ? "" : "\n     " + rec.error}`);
  await ctx.p.pause(900);
}

const video = page.video();
await context.close();
await browser.close();
if (video) renameSync(await video.path(), resolve(out, "walkthrough.webm"));
const failed = shots.filter((s) => !s.ok);
writeFileSync(resolve(out, "shots.json"), JSON.stringify({ video: "walkthrough.webm", base, speed, recorded_at: new Date(t0).toISOString(), page_errors: pageErrors, shots }, null, 1) + "\n");
if (pageErrors.length) console.log("page errors:\n  " + pageErrors.join("\n  "));
console.log(`${shots.length - failed.length}/${shots.length} shots ok -> ${out}`);
process.exit(failed.length || pageErrors.length ? 1 : 0);
