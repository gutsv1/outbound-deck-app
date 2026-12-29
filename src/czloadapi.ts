// Outbound Deck Customizer -- Load to Instantly routes (2026-11-12, spec 4.1, task 5).
//
// WHY this file exists: the load dialog (mockup C) needs the campaigns of the
// job's workspace, a step-1 preview, and the Load click itself. The click
// only queues rows; the minute cron (runCustomizerLoad in src/czload.ts)
// sends them, so nothing ever reaches Instantly without an admin's click.
//
// Rules:
//  - Admin-gated in each handler; sameOriginWrite() already ran in the router.
//  - Workspace = the job's (set from CZ_PROFILES at upload: plq -> pelicaniq,
//    westpeak and bryt -> westpeak). Campaign reads use instantlyReadKey(),
//    the load needs the write key instantlyKey() (503 instantly_unconfigured).
//  - The campaign is re-checked in the workspace via getCampaignName(): a 404
//    there is 400 campaign_not_in_workspace.
//  - Load = one D1 batch: the job claim (guarded: not already queued/running,
//    reviewable state, at least one approved + loadable + unloaded-or-failed
//    row) and the row UPDATE under the new load_run. 202 + `load_requested`.
//  - D1 failure -> 503 customizer_unavailable; Instantly failure -> 502.
import { CZ_PROFILES, isProfile, renderPreview } from "./czcore";
import { campaignSteps, getCampaignName, instantlyKey, instantlyReadKey, listCampaigns } from "./instantly";
import type { Env, SdrUser } from "./types";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/** Instantly v2 campaign status codes -> the dialog's chip label. */
const CAMPAIGN_STATUS: Record<number, string> = {
  0: "Draft", 1: "Active", 2: "Paused", 3: "Completed", 4: "Running subsequences", [-1]: "Accounts unhealthy",
  [-2]: "Bounce protect", [-99]: "Suspended",
};
export function campaignStatusLabel(s: number | null): string {
  return s !== null && Object.prototype.hasOwnProperty.call(CAMPAIGN_STATUS, s) ? CAMPAIGN_STATUS[s] : "Unknown";
}

const CAMPAIGN_ID = /^[A-Za-z0-9-]{1,64}$/;
const REVIEWABLE = "('ready', 'loaded', 'loaded_partial')";
/** Rows a Load click sends: approved, loadable, never sent or failed last time. */
const LOADABLE_ROWS = "review = 'approved' AND loadable = 1 AND (load_status IS NULL OR load_status = 'failed')";

/** Instantly step bodies are HTML; the dialog shows plain text. */
export function plainText(html: string): string {
  return html.replace(/<br\s*\/?>|<\/(?:p|div|li)>/gi, "\n").replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&").replace(/\n{3,}/g, "\n\n").trim();
}

type Job = { id: string; profile: string; workspace: string; state: string; load_state: string | null };

async function loadJob(env: Env, id: string): Promise<Job | null> {
  return env.DB.prepare("SELECT id, profile, workspace, state, load_state FROM lg_cz_jobs WHERE id = ?").bind(id).first<Job>();
}

/** The first row a Load would send (preview) and how many it would send. */
async function toSend(env: Env, id: string): Promise<{ n: number; first: Record<string, string> | null }> {
  const [cnt, first] = await env.DB.batch([
    env.DB.prepare(`SELECT COUNT(*) AS n FROM lg_cz_rows WHERE job_id = ? AND ${LOADABLE_ROWS}`).bind(id),
    env.DB.prepare(`SELECT company, first_name, services, examples FROM lg_cz_rows WHERE job_id = ? AND ${LOADABLE_ROWS} ORDER BY id LIMIT 1`).bind(id),
  ]);
  return { n: Number((cnt.results[0] as { n: number }).n), first: (first.results[0] as Record<string, string> | undefined) ?? null };
}

/** Profiles sharing the westpeak workspace start the picker on their own campaigns. */
const DEFAULT_SEARCH: Record<string, string> = { bryt: "bryt", inlume: "inlume" };

/** GET /jobs/:id/campaigns?search= -> the job workspace's campaigns (read key).
 *  Bryt and Inlume jobs default the search to their name (both live in westpeak). */
export async function handleCustomizerCampaigns(env: Env, user: SdrUser, id: string, url: URL): Promise<Response> {
  if (user.role !== "admin") return json({ ok: false, error: "admin_required" }, 403);
  let job: Job | null;
  let send: { n: number; first: Record<string, string> | null };
  try {
    job = await loadJob(env, id);
    if (!job) return json({ ok: false, error: "not_found" }, 404);
    send = await toSend(env, id);
  } catch (err) {
    console.warn("sdr_customizer_campaigns", String(err).slice(0, 200));
    return json({ ok: false, error: "customizer_unavailable" }, 503);
  }
  // to_send rides on the Instantly errors too: the dialog shows the real
  // count even when the campaign list can't be fetched.
  const key = instantlyReadKey(env, job.workspace);
  if (!key) return json({ ok: false, error: "instantly_unconfigured", workspace: job.workspace, to_send: send.n }, 503);
  const search = (url.searchParams.has("search") ? url.searchParams.get("search") ?? "" : DEFAULT_SEARCH[job.profile] ?? "")
    .trim().slice(0, 100);
  const r = await listCampaigns(env, key, search);
  if (!r.ok) return json({ ok: false, error: "instantly_unavailable", detail: r.error, workspace: job.workspace, to_send: send.n }, 502);
  const label = isProfile(job.profile) ? CZ_PROFILES[job.profile].label : job.profile;
  return json({
    ok: true, workspace: job.workspace, profile: job.profile, profile_label: label, search, to_send: send.n,
    campaigns: r.data.map((c) => ({ id: c.id, name: c.name, status: c.status, status_label: campaignStatusLabel(c.status) })),
  });
}

/** GET /jobs/:id/campaigns/:cid/step1 -> that campaign's step 1 rendered with
 *  the first row a Load would send; the profile template when it has none. */
export async function handleCustomizerStep1(env: Env, user: SdrUser, id: string, cid: string): Promise<Response> {
  if (user.role !== "admin") return json({ ok: false, error: "admin_required" }, 403);
  let job: Job | null;
  let send: { n: number; first: Record<string, string> | null };
  try {
    job = await loadJob(env, id);
    if (!job) return json({ ok: false, error: "not_found" }, 404);
    send = await toSend(env, id);
  } catch (err) {
    console.warn("sdr_customizer_step1", String(err).slice(0, 200));
    return json({ ok: false, error: "customizer_unavailable" }, 503);
  }
  const key = instantlyReadKey(env, job.workspace);
  if (!key) return json({ ok: false, error: "instantly_unconfigured", workspace: job.workspace }, 503);
  const r = await campaignSteps(env, key, cid);
  if (!r.ok) return json({ ok: false, error: r.error === "not_found" ? "campaign_not_in_workspace" : "instantly_unavailable" }, r.error === "not_found" ? 404 : 502);
  const step = r.data[0];
  const tpl = step && (step.subject || step.body) ? { subject: step.subject, body: step.body }
    : isProfile(job.profile) ? CZ_PROFILES[job.profile].preview : { subject: "", body: "" };
  const row = send.first;
  const p = row ? renderPreview(tpl, { company: row.company, first_name: row.first_name, services: row.services, examples: row.examples }) : null;
  const preview = p ? { subject: plainText(p.subject), body: plainText(p.body) } : null;
  return json({ ok: true, from_campaign: !!step, preview });
}

/** POST /jobs/:id/load {campaign_id} -> 202; the minute cron does the sending. */
export async function handleCustomizerLoad(request: Request, env: Env, user: SdrUser, id: string, now: Date = new Date()): Promise<Response> {
  if (user.role !== "admin") return json({ ok: false, error: "admin_required" }, 403);
  let body: unknown;
  try { body = await request.json(); } catch { body = null; }
  const cid = body && typeof body === "object" ? (body as Record<string, unknown>).campaign_id : null;
  if (typeof cid !== "string" || !CAMPAIGN_ID.test(cid)) return json({ ok: false, error: "invalid_campaign" }, 400);
  let job: Job | null;
  let pending = 0;
  try {
    job = await loadJob(env, id);
    if (job) pending = (await toSend(env, id)).n;
  } catch (err) {
    console.warn("sdr_customizer_load_req", String(err).slice(0, 200));
    return json({ ok: false, error: "customizer_unavailable" }, 503);
  }
  if (!job) return json({ ok: false, error: "not_found" }, 404);
  if (job.load_state === "queued" || job.load_state === "running") return json({ ok: false, error: "load_running" }, 409);
  if (!["ready", "loaded", "loaded_partial"].includes(job.state)) return json({ ok: false, error: "not_loadable", state: job.state }, 409);
  if (pending === 0) return json({ ok: false, error: "nothing_to_load" }, 409);
  if (!instantlyKey(env, job.workspace)) return json({ ok: false, error: "instantly_unconfigured", workspace: job.workspace }, 503);
  const readKey = instantlyReadKey(env, job.workspace) as string;
  const name = await getCampaignName(env, readKey, cid);
  if (!name.ok && name.error === "not_found") return json({ ok: false, error: "campaign_not_in_workspace", workspace: job.workspace }, 400);
  if (!name.ok || !name.data) return json({ ok: false, error: "instantly_unavailable" }, 502);
  const nowIso = now.toISOString();
  try {
    const [claim, rows] = await env.DB.batch([
      env.DB.prepare(
        `UPDATE lg_cz_jobs SET load_state = 'queued', load_run = load_run + 1, load_attempts = 0, load_campaign_id = ?2,
         load_campaign_name = ?3, load_requested_by = ?4, load_requested_at = ?5, load_finished_at = NULL, load_lease_until = NULL, error = NULL
         WHERE id = ?1 AND state IN ${REVIEWABLE} AND (load_state IS NULL OR load_state NOT IN ('queued', 'running'))
         AND EXISTS (SELECT 1 FROM lg_cz_rows WHERE job_id = ?1 AND ${LOADABLE_ROWS}) RETURNING load_run`,
      ).bind(id, cid, name.data, user.email, nowIso),
      env.DB.prepare(
        `UPDATE lg_cz_rows SET load_status = 'queued', load_run = (SELECT load_run FROM lg_cz_jobs WHERE id = ?1)
         WHERE job_id = ?1 AND ${LOADABLE_ROWS} AND EXISTS (SELECT 1 FROM lg_cz_jobs WHERE id = ?1 AND load_state = 'queued'
         AND load_requested_at = ?2 AND load_requested_by = ?3)`,
      ).bind(id, nowIso, user.email),
    ]);
    const run = (claim.results[0] as { load_run: number } | undefined)?.load_run;
    if (run === undefined) {
      const cur = await loadJob(env, id);
      if (cur && (cur.load_state === "queued" || cur.load_state === "running")) return json({ ok: false, error: "load_running" }, 409);
      if (cur && !["ready", "loaded", "loaded_partial"].includes(cur.state)) return json({ ok: false, error: "not_loadable", state: cur.state }, 409);
      return json({ ok: false, error: "nothing_to_load" }, 409);
    }
    const n = rows.meta.changes ?? 0;
    await env.DB.prepare("INSERT INTO lg_cz_events (job_id, kind, actor, detail_json, at) VALUES (?, 'load_requested', ?, ?, ?)")
      .bind(id, user.email, JSON.stringify({ run, rows: n, campaign_id: cid, campaign_name: name.data, workspace: job.workspace }), nowIso).run();
    console.log("sdr_customizer_load_req", JSON.stringify({ id, run, rows: n, campaign_id: cid, by: user.email }));
    return json({ ok: true, load: { state: "queued", run, rows: n, campaign_id: cid, campaign_name: name.data } }, 202);
  } catch (err) {
    console.warn("sdr_customizer_load_req", String(err).slice(0, 200));
    return json({ ok: false, error: "customizer_unavailable" }, 503);
  }
}
