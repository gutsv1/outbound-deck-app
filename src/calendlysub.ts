// /api/ingest/calendly-subscription -- the Calendly org webhook subscription
// that feeds POST /api/webhooks/calendly (go-live, 2026-10-29).
//
// WHY: creating the subscription needs the org admin PAT, and that PAT lives
// only in the Worker (CALENDLY_PAT). So the Worker manages its own
// subscription: GET lists, POST makes sure ours exists, DELETE is the
// rollback. Bearer-gated on OUTBOUND_DECK_INGEST_TOKEN exactly like the other
// /api/ingest/* routes, and above the session gate for the same reason.
//
// RULES:
//  - POST is idempotent: an active org subscription for our callback is
//    returned as-is (200, created:false); otherwise one is created (201). A
//    non-active one for our callback (Calendly disables a hook after repeated
//    failures) blocks a new one with the same url, so it is deleted first.
//  - Fail closed (R-4): no CALENDLY_WEBHOOK_SIGNING_KEY -> POST 409, because
//    a subscription signed with a key the receiver does not hold would 403
//    every delivery. No PAT -> 409 on every method.
//  - Neither the PAT nor the signing key is ever echoed: responses carry the
//    projected subscription fields only, and upstream error text is scrubbed
//    of both before it reaches a response or a log. Log tag sdr_calendly_sub.

import {
  CALENDLY_ORGANIZATION_URI,
  calendlyWebhookCallbackUrl,
  CALENDLY_WEBHOOK_EVENTS,
  type Env,
} from "./types";
import { bearerAuthorized, recordRejection } from "./ingest";
import {
  createWebhookSubscription,
  deleteWebhookSubscription,
  listWebhookSubscriptions,
  tokenFor,
  type WebhookSubscription,
} from "./calendly";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/** Remove both secrets from upstream text before it is shown or logged. */
function scrub(env: Env, text: string, token: string): string {
  let out = text;
  for (const s of [token, env.CALENDLY_WEBHOOK_SIGNING_KEY]) {
    if (s) out = out.split(s).join("[redacted]");
  }
  return out;
}

function upstreamError(env: Env, token: string, step: string, r: { status: number; detail: string }): Response {
  const detail = scrub(env, r.detail, token);
  console.warn(`sdr_calendly_sub ${JSON.stringify({ step, status: r.status, detail })}`);
  return json({ ok: false, error: "calendly_error", step, upstream_status: r.status, detail }, 502);
}

export async function handleCalendlySubscription(request: Request, env: Env): Promise<Response> {
  const route = "calendly-subscription";
  const method = request.method;
  if (method !== "GET" && method !== "POST" && method !== "DELETE") {
    await recordRejection(env, route, "method_not_allowed", { detail: method }, false);
    return json({ ok: false, error: "method_not_allowed" }, 405);
  }
  if (!bearerAuthorized(request, env)) {
    await recordRejection(env, route, "unauthorized", {}, false);
    return json({ ok: false, error: "unauthorized" }, 403);
  }
  const signingKey = env.CALENDLY_WEBHOOK_SIGNING_KEY;
  if (method === "POST" && !signingKey) return json({ ok: false, error: "signing_key_unset" }, 409);
  // The org-wide admin PAT: no per-team override applies to the org's hooks.
  const token = tokenFor(env, "");
  if (!token) return json({ ok: false, error: "calendly_pat_unset" }, 409);

  const listed = await listWebhookSubscriptions(env, token, CALENDLY_ORGANIZATION_URI);
  if (!listed.ok) return upstreamError(env, token, "list", listed);
  const subs = listed.data;
  const callbackUrl = calendlyWebhookCallbackUrl(env);
  const ours = (s: WebhookSubscription) => s.callback_url === callbackUrl;

  if (method === "GET") {
    return json({ ok: true, callback_url: callbackUrl, subscriptions: subs });
  }

  if (method === "DELETE") {
    const deleted: string[] = [];
    for (const s of subs.filter(ours)) {
      const d = await deleteWebhookSubscription(env, token, s.uri);
      if (!d.ok) return upstreamError(env, token, "delete", d);
      deleted.push(s.uri);
    }
    console.log(`sdr_calendly_sub ${JSON.stringify({ step: "delete", deleted })}`);
    return json({ ok: true, deleted });
  }

  // POST
  const active = subs.find((s) => ours(s) && s.state === "active" && s.scope === "organization");
  if (active) return json({ ok: true, created: false, subscription: active });
  for (const s of subs.filter(ours)) {
    const d = await deleteWebhookSubscription(env, token, s.uri);
    if (!d.ok) return upstreamError(env, token, "delete_stale", d);
  }
  const made = await createWebhookSubscription(env, token, {
    url: callbackUrl,
    events: CALENDLY_WEBHOOK_EVENTS,
    organization: CALENDLY_ORGANIZATION_URI,
    scope: "organization",
    signing_key: signingKey as string,
  });
  if (!made.ok) return upstreamError(env, token, "create", made);
  console.log(`sdr_calendly_sub ${JSON.stringify({ step: "create", uri: made.data.uri, state: made.data.state })}`);
  return json({ ok: true, created: true, subscription: made.data }, 201);
}
