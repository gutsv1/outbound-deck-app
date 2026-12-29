// POST /api/v2/leads/add for stubInstantly (Customizer, 2026-11-12). Opt-in via
// `allowAddLeads`; without it the write throws like every other non-GET.
// Simulates the v2 contract (plan section 7): body validation (400, incl.
// undocumented lead keys), skip_if_in_workspace against a per-workspace email
// set that grows as leads are created, in-payload duplicates, idempotency_key
// replay (same key + same leads -> the stored answer, nothing re-created; same
// key + other leads -> 422) and per-call faults.

export type IxAddFault = Response | Error | "hang" | "lost" | number | null | undefined;

export interface IxAddLeadsOpts {
  /** Workspace -> emails already in that workspace (any campaign or list). */
  inWorkspace?: Record<string, string[]>;
  /** Per leads/add call (n is 1-based, counts every leads/add call). A number
   *  answers that status; "lost" APPLIES the chunk then answers 504 (the
   *  response never reached us); "hang" waits for the abort. */
  fault?: (n: number, body: Record<string, unknown>) => IxAddFault;
  /** Shorthand: statuses[n-1] is call n's fault (null/undefined = answer normally). */
  statuses?: IxAddFault[];
}

export interface IxAddResult { status: number; replay: boolean; created: string[]; skipped: string[] }

const LEAD_KEYS = new Set(["email", "first_name", "last_name", "company_name", "website", "personalization", "phone", "custom_variables"]);

export const ixJson = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const err = (status: number, message: string): Response => ixJson({ statusCode: status, error: "stub", message }, status);

/** A 400 message for a body the real endpoint would reject, else null. */
function invalid(b: Record<string, unknown>): string | null {
  if (typeof b.campaign_id !== "string" || !b.campaign_id) return "campaign_id required";
  const k = b.idempotency_key;
  if (k !== undefined && (typeof k !== "string" || k.length < 1 || k.length > 128)) return "idempotency_key 1..128";
  if (!Array.isArray(b.leads) || b.leads.length < 1 || b.leads.length > 1000) return "leads 1..1000";
  for (const raw of b.leads) {
    const l = raw as Record<string, unknown>;
    if (!l || typeof l !== "object" || typeof l.email !== "string") return "lead.email required";
    const extra = Object.keys(l).find((x) => !LEAD_KEYS.has(x));
    if (extra) return `lead.${extra} not allowed`;
    const cv = l.custom_variables;
    if (cv !== undefined && (typeof cv !== "object" || cv === null || Object.values(cv).some((v) => v !== null && typeof v === "object"))) {
      return "custom_variables must be flat";
    }
  }
  return null;
}

export interface IxAddLedger {
  /** Answers one leads/add call for workspace `ws`; `record` gets what it did. */
  answer(ws: string, body: Record<string, unknown>, signal: AbortSignal | null | undefined, record: (r: IxAddResult) => void): Promise<Response>;
}

export function createAddLeadsLedger(opts: IxAddLeadsOpts): IxAddLedger {
  const inWs = new Map<string, Set<string>>();
  const wsSet = (ws: string): Set<string> => {
    let s = inWs.get(ws);
    if (!s) { s = new Set((opts.inWorkspace?.[ws] ?? []).map((e) => e.toLowerCase())); inWs.set(ws, s); }
    return s;
  };
  const replays = new Map<string, { leads: string; body: Record<string, unknown> }>();
  let n = 0; let ids = 0;

  function apply(ws: string, b: Record<string, unknown>): { body: Record<string, unknown>; created: string[]; skipped: string[] } {
    const set = wsSet(ws); const seen = new Set<string>();
    const leads = b.leads as Record<string, unknown>[];
    const created: Record<string, unknown>[] = []; const skipped: string[] = [];
    let invalid = 0, dupPayload = 0, skippedWs = 0, dupCampaign = 0;
    leads.forEach((l, index) => {
      const email = String(l.email).trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { invalid++; skipped.push(email); return; }
      if (seen.has(email)) { dupPayload++; skipped.push(email); return; }
      seen.add(email);
      if (set.has(email)) { if (b.skip_if_in_workspace === true) skippedWs++; else dupCampaign++; skipped.push(email); return; }
      set.add(email);
      created.push({ index, id: `stub-lead-${++ids}`, email, first_name: l.first_name ?? null, last_name: l.last_name ?? null, phone: l.phone ?? null });
    });
    const body = {
      status: "success", total_sent: leads.length, leads_uploaded: created.length, in_blocklist: 0, blocklist_used: null,
      duplicated_leads: dupCampaign, skipped_count: skippedWs, invalid_email_count: invalid, incomplete_count: 0,
      duplicate_email_count: dupPayload, remaining_in_plan: 100_000 - ids, created_leads: created,
    };
    return { body, created: created.map((c) => String(c.email)), skipped };
  }

  return {
    async answer(ws, b, signal, record) {
      n++;
      const fault = opts.fault?.(n, b) ?? opts.statuses?.[n - 1];
      if (fault === "hang") {
        record({ status: 0, replay: false, created: [], skipped: [] });
        return new Promise((_, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason ?? new DOMException("aborted", "AbortError")));
        });
      }
      if (fault instanceof Error) { record({ status: 0, replay: false, created: [], skipped: [] }); throw fault; }
      if (fault instanceof Response) { record({ status: fault.status, replay: false, created: [], skipped: [] }); return fault; }
      if (typeof fault === "number") { record({ status: fault, replay: false, created: [], skipped: [] }); return err(fault, "stub_fault"); }
      const bad = invalid(b);
      if (bad) { record({ status: 400, replay: false, created: [], skipped: [] }); return err(400, bad); }
      const key = typeof b.idempotency_key === "string" ? `${ws}\u0000${b.idempotency_key}` : null;
      const leadsJson = JSON.stringify(b.leads);
      const prior = key ? replays.get(key) : undefined;
      if (prior && prior.leads !== leadsJson) {
        record({ status: 422, replay: true, created: [], skipped: [] });
        return err(422, "idempotency_key reused with a different payload");
      }
      if (prior) {
        record({ status: fault === "lost" ? 504 : 200, replay: true, created: [], skipped: [] });
        return fault === "lost" ? err(504, "stub_lost") : ixJson(prior.body);
      }
      const done = apply(ws, b);
      if (key) replays.set(key, { leads: leadsJson, body: done.body });
      const status = fault === "lost" ? 504 : 200;
      record({ status, replay: false, created: done.created, skipped: done.skipped });
      return status === 200 ? ixJson(done.body) : err(504, "stub_lost");
    },
  };
}

/** Every email the stub actually created, in order (replays add nothing). */
export function createdLeads(calls: { result?: IxAddResult }[]): string[] {
  return calls.flatMap((c) => c.result?.created ?? []);
}
