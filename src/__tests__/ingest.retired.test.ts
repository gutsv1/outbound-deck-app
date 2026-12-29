// The call ingest (POST /api/ingest/conversion, /api/ingest/transcript) and
// the Conversations archive were retired on 2026-11-03; 0037 drops
// sdr_conversations. A stray sender gets 410 Gone with a reason, never the
// session gate's 401 or a 404, and every stray is counted.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness, TOKEN, type Harness } from "./helpers/harness";

let h: Harness;

beforeEach(async () => {
  h = await createHarness();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(async () => {
  await h.dispose();
  vi.restoreAllMocks();
});

const post = (route: string, auth: string | null = `Bearer ${TOKEN}`) =>
  h.fetch(
    new Request(`https://outbound-deck.test/api/ingest/${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(auth ? { Authorization: auth } : {}) },
      body: JSON.stringify({ visitor_id: "9f1c0000-0000-4000-8000-000000000001", lead_type: "call_ended" }),
    }),
  );

describe("RETIRED-U-001: the call ingest answers 410 Gone", () => {
  for (const route of ["conversion", "transcript"]) {
    it(`${route}: 410 with a JSON reason, with or without a bearer`, async () => {
      for (const auth of [`Bearer ${TOKEN}`, "Bearer wrong", null]) {
        const res = await post(route, auth);
        expect(res.status).toBe(410);
        const body = (await res.json()) as Record<string, unknown>;
        expect(body).toMatchObject({ ok: false, error: "gone" });
        expect(String(body.message)).toContain("retired");
      }
    });
  }

  it("a stray is counted as `gone` under its route", async () => {
    await post("conversion");
    await post("transcript");
    await post("transcript");
    const rows = await h.rejections();
    const hits = Object.fromEntries(rows.map((r) => [`${r.route}:${r.code}`, r.hits]));
    expect(hits).toEqual({ "conversion:gone": 1, "transcript:gone": 2 });
  });
});

describe("RETIRED-U-002: the table and its API are gone", () => {
  it("0037 dropped sdr_conversations, its triggers and indexes", async () => {
    const left = await h.env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE tbl_name = 'sdr_conversations' OR name LIKE '%sdr_conv%'",
    ).all();
    expect(left.results).toEqual([]);
  });

  it("the minute tick runs clean without the table", async () => {
    await expect(h.tick()).resolves.toBeUndefined();
  });
});
