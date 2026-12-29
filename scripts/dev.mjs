// The local app: `npm run dev`.
//
// First run: creates a local database in .local/, applies the migrations and
// fills it with sample data. Every run: starts local stand-ins for Google
// sign-in, Instantly, JetHatch, BuiltWith and EmailListVerify, then the Worker
// with settings that point at them. Nothing leaves this machine and no real
// key is read (.dev.vars is not used; `npm run dev:worker` uses it).
//
//   npm run dev                 start
//   npm run dev -- --reset      start again from fresh sample data
//   PORT=9000 npm run dev       another port (the stand-ins use the next four)

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEMO_USERS } from "./aidseed/demo-users.mjs";
import { startSignIn } from "./dev/google-sign-in.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const LOCAL = join(ROOT, ".local");
const D1 = join(LOCAL, "d1");
// Change this name when an existing migration changes: old sample data is then rebuilt.
const READY = join(LOCAL, "ready-3");
const WRANGLER = join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
const WINDOWS = process.platform === "win32";
const env = { ...process.env, WRANGLER_SEND_METRICS: "false", NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" };

const stop = (message) => { console.error(`\n${message}\n`); process.exit(1); };

const unknown = process.argv.slice(2).filter((a) => a !== "--reset");
if (unknown.length) stop(`Unknown option: ${unknown.join(" ")}. The only option is --reset.`);
if (Number(process.versions.node.split(".")[0]) < 22) stop(`Node 22 or later is needed (this is ${process.version}).`);
if (!existsSync(WRANGLER)) stop("Packages are missing. Run `npm ci` first.");
const python = (WINDOWS ? ["python", "py", "python3"] : ["python3", "python"]).find((p) => spawnSync(p, ["-c", "import sys; sys.exit(sys.version_info < (3, 9))"]).status === 0);
if (!python) stop("Python 3.9 or later is needed for the local stand-ins.");

const PORT = Number(process.env.PORT || 8787);
if (!Number.isInteger(PORT) || PORT < 1024 || PORT > 65531) stop("PORT must be a number from 1024 to 65531.");
const [SIGN_IN, INSTANTLY, JETHATCH, BUILTWITH] = [1, 2, 3, 4].map((n) => PORT + n);
const BASE = `http://localhost:${PORT}`;
const at = (port) => `http://127.0.0.1:${port}`;

const inUse = (port) => new Promise((done) => {
  const s = connect({ port, host: "127.0.0.1" });
  s.once("connect", () => { s.destroy(); done(true); });
  s.once("error", () => done(false));
});
for (const p of [PORT, SIGN_IN, INSTANTLY, JETHATCH, BUILTWITH]) {
  if (await inUse(p)) stop(`Port ${p} is already in use. Stop that program, or pick another port: PORT=9000 npm run dev`);
}

/** Runs a Node script to the end; stops with its output if it fails. */
function run(args) {
  const r = spawnSync(process.execPath, args, { cwd: ROOT, env: { ...env, CI: "true" }, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.error || r.status !== 0) stop(`${args.slice(0, 4).join(" ")} failed:\n${r.error?.message ?? ""}\n${`${r.stdout ?? ""}${r.stderr ?? ""}`.slice(-4000)}`);
}
const d1 = (...args) => run([WRANGLER, "d1", ...args, "--local", "--persist-to", D1]);

// Without the ready mark the last first run did not finish: start over.
const first = process.argv.includes("--reset") || !existsSync(READY);
if (first) rmSync(LOCAL, { recursive: true, force: true });
mkdirSync(LOCAL, { recursive: true });
console.log(first ? "Creating the local database (about a minute)..." : "Checking the local database...");
d1("migrations", "apply", "DB");
if (first) {
  console.log("Adding sample data...");
  run(["scripts/seed-mailboxes.mjs", `--out=${LOCAL}`]);
  run(["scripts/seed-aidrafts.mjs", `--out=${LOCAL}`, "--demo", "--token=local-aidraft-token"]);
  for (const f of ["seed-mailboxes.sql", "seed-aidrafts.sql"]) d1("execute", "DB", "--file", join(LOCAL, f));
  writeFileSync(READY, new Date().toISOString());
}

const vars = {
  APP_BASE_URL: BASE,
  GOOGLE_CLIENT_ID: "local-client",
  GOOGLE_CLIENT_SECRET: "local-client-secret",
  GOOGLE_AUTH_URL: `http://localhost:${SIGN_IN}/auth`,
  GOOGLE_TOKEN_URL: `${at(SIGN_IN)}/token`,
  GOOGLE_JWKS_URL: `${at(SIGN_IN)}/certs`,
  INSTANTLY_API_BASE: at(INSTANTLY),
  DOH_API_BASE: `${at(INSTANTLY)}/dns-query`,
  SITE_PROBE_BASE: `${at(INSTANTLY)}/site`,
  SLACK_WEBHOOK_URL: `${at(INSTANTLY)}/slack/reply-sla`,
  SLACK_WEBHOOK_MAILBOX_HEALTH: `${at(INSTANTLY)}/slack/mailbox-health`,
  SLACK_WEBHOOK_LEAD_AUTOMATION: `${at(INSTANTLY)}/slack/lead-automation`,
  INSTANTLY_KEY_WESTPEAK: "e2e-key-westpeak",
  INSTANTLY_KEY_SALESCANYON: "e2e-key-salescanyon",
  INSTANTLY_KEY_PELICANIQ: "e2e-key-pelicaniq",
  INSTANTLY_KEY_INLUME: "e2e-key-inlume",
  INSTANTLY_KEY_SALESCANYON_WS2: "e2e-key-salescanyon_ws2",
  JETHATCH_API_BASE: at(JETHATCH),
  JETHATCH_API_KEY: "local-jethatch-key",
  AIDRAFT_BOARD_ID: "local-board",
  AIDRAFT_AGENT_ID: "local-agent",
  AIDRAFT_INGEST_TOKEN: "local-aidraft-token",
  BUILTWITH_API_KEY: "e2e-bw-key",
  BUILTWITH_MCP_BASE: `${at(BUILTWITH)}/mcp`,
  ELV_API_KEY: "e2e-elv-key",
  ELV_API_BASE: at(BUILTWITH),
  LA_ENGINE_AVAILABLE: "1",
  OUTBOUND_DECK_INGEST_TOKEN: "local-ingest-token",
  LEADGEN_INGEST_TOKEN: "local-leadgen-token",
};
const envFile = join(LOCAL, "dev.env");
writeFileSync(envFile, Object.entries(vars).map(([k, v]) => `${k}=${v}`).join("\n") + "\n");

const children = [];
let stopping = false;
function shutdown(code) {
  if (stopping) return;
  stopping = true;
  clearInterval(ticker);
  for (const c of children) {
    if (c.exitCode !== null) continue;
    // wrangler starts workerd as its own child, so stop the whole group.
    if (WINDOWS) spawnSync("taskkill", ["/pid", String(c.pid), "/T", "/F"]);
    else try { process.kill(-c.pid, "SIGTERM"); } catch { /* already gone */ }
  }
  setTimeout(() => process.exit(code), 1500);
}
let ticker;
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => shutdown(0));

function start(name, command, args) {
  const log = join(LOCAL, `${name}.log`);
  if (existsSync(log)) renameSync(log, `${log}.old`);
  const fd = openSync(log, "a");
  const child = spawn(command, args, { cwd: ROOT, env, stdio: ["ignore", fd, fd], detached: !WINDOWS });
  children.push(child);
  const gone = (why) => {
    if (stopping) return;
    console.error(`\n${name} stopped (${why}). Its log, ${log}:\n${readFileSync(log, "utf8").split("\n").slice(-25).join("\n")}`);
    shutdown(1);
  };
  child.on("error", (e) => gone(e.message));
  child.on("exit", (code) => gone(`exit ${code}`));
}

await startSignIn({
  port: SIGN_IN, clientId: vars.GOOGLE_CLIENT_ID, clientSecret: vars.GOOGLE_CLIENT_SECRET,
  users: [{ ...DEMO_USERS.admin, label: "Admin" }, { ...DEMO_USERS.member, label: "Team member" }],
});
start("instantly", python, ["scripts/instantly-dev-stub.py", "--port", String(INSTANTLY), "--fleet", join(LOCAL, "seed-mailboxes.json"), "--threads", join(LOCAL, "seed-aidrafts-threads.json")]);
start("jethatch", python, ["scripts/jethatch-dev-stub.py", `--port=${JETHATCH}`, "--auto-draft=10", "--callback-token=local-aidraft-token", `--drafts=${join(LOCAL, "seed-aidrafts-agent.json")}`]);
start("builtwith", python, ["scripts/builtwith-dev-stub.py", "--port", String(BUILTWITH)]);
start("worker", process.execPath, [WRANGLER, "dev", "--port", String(PORT), "--ip", "127.0.0.1", "--persist-to", D1, "--env-file", envFile, "--test-scheduled", "--show-interactive-dev-session=false"]);

const get = (url) => fetch(url, { signal: AbortSignal.timeout(50_000) });
let up = false;
for (let i = 0; i < 90 && !up && !stopping; i++) {
  up = await get(`${at(PORT)}/api/health`).then((r) => r.ok, () => false);
  if (!up) await new Promise((r) => setTimeout(r, 1000));
}
if (!up && !stopping) {
  console.error(`\nThe app did not start in 90 seconds. See ${join(LOCAL, "worker.log")}`);
  shutdown(1);
}
if (up) {
  // wrangler dev does not run crons by itself: run the every-minute jobs.
  const tick = () => get(`${at(PORT)}/__scheduled?cron=${encodeURIComponent("* * * * *")}`).catch(() => {});
  ticker = setInterval(tick, 60_000);
  console.log(`\nReady: ${BASE}\nSign in with Google shows two sample users. Edits to src/ and public/ reload by themselves.\nLogs are in .local/. Press Ctrl+C to stop.\n`);
}
