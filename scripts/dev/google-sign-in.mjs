// A stand-in for Google sign-in on this machine (scripts/dev.mjs starts it).
// It shows one button per sample user and issues an ID token signed with a key
// made at start-up. The Worker checks that token exactly as it checks a real
// one. It listens on the loopback address only and is never deployed.

import { createSign, generateKeyPairSync, randomBytes } from "node:crypto";
import { createServer } from "node:http";

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const part = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");

/** Only the local app may receive a code. */
function localRedirect(raw) {
  try {
    const u = new URL(raw ?? "");
    return ["localhost", "127.0.0.1"].includes(u.hostname) && u.pathname === "/auth/google/callback" ? u : null;
  } catch {
    return null;
  }
}

function chooser(users, params) {
  const links = users.map((u) => {
    const q = new URLSearchParams({ redirect_uri: params.get("redirect_uri") ?? "", state: params.get("state") ?? "", as: u.email });
    return `<a href="/choose?${esc(q)}"><b>${esc(u.name)}</b><span>${esc(u.label)}</span></a>`;
  });
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Local sign-in</title><style>
body{font:16px/1.5 system-ui,sans-serif;background:#f4f5f7;color:#1c2430;display:grid;place-items:center;min-height:100vh;margin:0}
main{background:#fff;border:1px solid #dde1e7;border-radius:10px;padding:28px;width:320px}
h1{font-size:20px;margin:0 0 4px}p{margin:0 0 18px;color:#5a6473;font-size:14px}
a{display:flex;justify-content:space-between;padding:12px 14px;margin-top:10px;border:1px solid #cbd1da;border-radius:8px;color:inherit;text-decoration:none}
a:hover,a:focus{border-color:#2457d6}span{color:#5a6473}
</style><main><h1>Choose a sample user</h1><p>Local sign-in. No Google account is used.</p>${links.join("")}</main></html>`;
}

export function startSignIn({ port, clientId, clientSecret, users }) {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const kid = randomBytes(8).toString("hex");
  const jwk = { ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" };
  const codes = new Map();

  const idToken = (user) => {
    const now = Math.floor(Date.now() / 1000);
    const input = `${part({ alg: "RS256", typ: "JWT", kid })}.${part({
      iss: "https://accounts.google.com", aud: clientId, sub: `local-${user.email}`,
      email: user.email, email_verified: true, name: user.name, iat: now, exp: now + 3600,
    })}`;
    return `${input}.${createSign("RSA-SHA256").update(input).sign(privateKey, "base64url")}`;
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://localhost:${port}`);
    const send = (status, type, body, headers = {}) => { res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", ...headers }); res.end(body); };
    const json = (status, body) => send(status, "application/json", JSON.stringify(body));

    if (url.pathname === "/auth") return send(200, "text/html; charset=utf-8", chooser(users, url.searchParams));
    if (url.pathname === "/choose") {
      const back = localRedirect(url.searchParams.get("redirect_uri"));
      const user = users.find((u) => u.email === url.searchParams.get("as"));
      if (!back || !user) return json(400, { error: "invalid_request" });
      const code = randomBytes(16).toString("hex");
      codes.set(code, user);
      back.searchParams.set("code", code);
      back.searchParams.set("state", url.searchParams.get("state") ?? "");
      return send(302, "text/plain", "", { Location: back.toString() });
    }
    if (url.pathname === "/token" && req.method === "POST") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const form = new URLSearchParams(raw);
      const user = codes.get(form.get("code"));
      codes.delete(form.get("code"));
      if (!user || form.get("client_id") !== clientId || form.get("client_secret") !== clientSecret) return json(400, { error: "invalid_grant" });
      return json(200, { token_type: "Bearer", expires_in: 3600, id_token: idToken(user) });
    }
    if (url.pathname === "/certs") return json(200, { keys: [jwk] });
    return json(404, { error: "not_found" });
  });
  return new Promise((ok, fail) => {
    server.once("error", fail);
    server.listen(port, "127.0.0.1", () => ok(server));
  });
}
