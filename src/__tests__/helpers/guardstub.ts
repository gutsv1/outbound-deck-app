// Recording Pipedrive + Calendly stub for reply-guard suites (pattern of
// replyguard.scfallback.test.ts). Every upstream call is pushed to `calls`
// so "zero api.calendly.com requests" is an assertion, not an inference.
import { vi } from "vitest";
import { TOKEN, type Harness } from "./harness";
import { SALESCANYON_DEMO_LINK } from "../../replyguard";

export const ET = "https://api.calendly.com/event_types/SC1";
/** Every scheduling page a guard test may name; all map to one event type. */
export const STUB_PAGES = [
  SALESCANYON_DEMO_LINK,
  "https://calendly.com/salescanyon-ai/other-event",
  "https://calendly.com/demos-example/pick-a-time-for-a-demo",
  "https://calendly.com/pelicaniq/pelicaniq-outbound-pick-a-time-for-a-demo",
  "https://calendly.com/inlume/inlumemedia-pick-time-for-demo",
];

export type Call = { method: string; host: string; path: string };
export type Activity = { id: number; user_id: number; subject: string; done: boolean; add_time: string };
export interface GuardStub {
  calls: Call[];
  /** pipeline per deal id; "fail" answers 500; null omits pipeline_id. Default 63. */
  pipeline: (dealId: number) => number | null | "fail";
  open: string[];
  calendlyDown: boolean;
  activities: Activity[];
}

export function stubGuardUpstreams(s: Partial<GuardStub> & { open: string[] }): GuardStub {
  const st: GuardStub = { calls: [], pipeline: () => 63, calendlyDown: false, activities: [], ...s };
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const ok = (data: unknown) => new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
    if (url.hostname === "api.calendly.com") {
      st.calls.push({ method, host: url.hostname, path: url.pathname });
      if (st.calendlyDown) return new Response("down", { status: 503 });
      if (url.pathname === "/users/me") return ok({ resource: { current_organization: "https://api.calendly.com/organizations/O1" } });
      if (url.pathname === "/event_types") return ok({ collection: STUB_PAGES.map((p) => ({ uri: ET, duration: 30, scheduling_url: p, locations: [{ kind: "zoom_conference" }] })), pagination: { next_page: null } });
      if (url.pathname === "/event_type_available_times") return ok({ collection: st.open.map((t) => ({ status: "available", start_time: t })) });
    }
    if (url.hostname.endsWith("pipedrive.com")) {
      st.calls.push({ method, host: url.hostname, path: url.pathname });
      const deal = /\/deals\/(\d+)$/.exec(url.pathname);
      if (deal) {
        const p = st.pipeline(Number(deal[1]));
        if (p === "fail") return new Response("boom", { status: 500 });
        return ok({ success: true, data: { id: Number(deal[1]), user_id: { id: 1000107 }, status: "open", ...(p === null ? {} : { pipeline_id: p }) } });
      }
      if (/\/deals\/\d+\/activities$/.test(url.pathname)) return ok({ success: true, data: st.activities });
    }
    return previous(input as RequestInfo, init);
  });
  return st;
}

export async function guardCall(h: Harness, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await h.fetch(new Request("https://outbound-deck.test/api/ingest/reply-guard", {
    method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }));
  return (await res.json()) as Record<string, unknown>;
}
