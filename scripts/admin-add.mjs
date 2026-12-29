// Gives an email address full admin access. New accounts are made by invite and
// only an admin can invite, so a new deployment needs this once.
//
//   npm run admin:add -- you@example.com            the local dev:worker database
//   npm run admin:add -- you@example.com --remote   the deployed database

import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const remote = args.includes("--remote");
const rest = args.filter((a) => a !== "--remote");
const email = (rest[0] ?? "").trim().toLowerCase();
// A narrow pattern on purpose: the address goes into a SQL string.
if (rest.length !== 1 || !/^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(email)) {
  console.error("Usage: npm run admin:add -- you@example.com [--remote]");
  process.exit(2);
}

const sql = `INSERT INTO sdr_users (email, role, client_id, status, app_role) VALUES ('${email}', 'admin', NULL, 'active', 'super_admin')
 ON CONFLICT(email) DO UPDATE SET role = 'admin', client_id = NULL, status = 'active', app_role = 'super_admin'`;
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const r = spawnSync(process.execPath, [join(root, "node_modules", "wrangler", "bin", "wrangler.js"), "d1", "execute", "DB", remote ? "--remote" : "--local", "--command", sql], { cwd: root, stdio: "inherit" });
if (r.status === 0) console.log(`\n${email} is an admin of the ${remote ? "deployed" : "local"} app. They sign in with that Google account.`);
else console.error(`\nNothing was added. If the error is "no such table", run \`npm run ${remote ? "migrate" : "migrate:local"}\` first.`);
process.exit(r.status ?? 1);
