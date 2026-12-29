// A lane's POST /api/ingest/send-reply for the guard-mode specs
//: a lane has no session, so it is a fresh request context
// with the run.sh ingest bearer and no cookies. Returns {status, body}.

const BASE = () => process.env.E2E_BASE_URL || "http://127.0.0.1:8787";

export async function laneSend(playwright, data) {
  const lane = await playwright.request.newContext({ baseURL: BASE() });
  try {
    const res = await lane.post("/api/ingest/send-reply", { headers: { authorization: "Bearer e2e-ingest-token" }, data });
    return { status: res.status(), body: await res.json() };
  } finally {
    await lane.dispose();
  }
}
