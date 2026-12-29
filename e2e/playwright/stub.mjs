// Client for scripts/instantly-dev-stub.py: knobs, the record
// of what the Worker sent, and a full reset. E2E_STUB_URL is set by run.sh.

const base = () => process.env.E2E_STUB_URL || "http://127.0.0.1:8799";

async function get(path, init) {
  const res = await fetch(base() + path, init);
  if (!res.ok) throw new Error(`stub ${path}: HTTP ${res.status}`);
  return res.json();
}

/** /_knobs?<params>, e.g. knob({ ws: "inlume", status: "403" }). */
export const knob = (params) => get("/_knobs?" + new URLSearchParams(params).toString());

/** {slack, replies, leads, refused}: every write the Worker made to the stub. */
export const posted = () => get("/_posted");

/** Customizer: every POST /api/v2/leads/add the Worker made, in order:
 *  {ws, status, campaign_id, idempotency_key, total_sent, created, replay, leads}. */
export const addLeadsPosted = async () => (await posted()).leads;

/** [{method, path, ws, status, at}] since the last reset. */
export const calls = async () => (await get("/_calls")).calls;

/** Clear every knob AND the posted/calls record. */
export async function resetStub() {
  await knob({ reset: "1" });
  await get("/_reset", { method: "POST" });
}
