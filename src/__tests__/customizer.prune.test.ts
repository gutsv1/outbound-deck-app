// Outbound Deck Customizer 30-day prune (spec 5 Retention): CZ-U-017 / CZR-UNIT-007.
// Driven through the REAL scheduled() 03:00 slot. Miniflare D1 + R2.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { czInputKey, czResultKey } from "../czcore";
import { RECONCILE_CRON } from "../types";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { bwCsv, czApi, json, seedRows, upload } from "./helpers/czfx";

let h: AuthHarness;
let admin: string;

beforeEach(async () => {
  h = await createAuthHarness();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  admin = await h.sessionFor(await h.seedUser({ email: "pedro@westpeak.example", role: "admin", client_id: null }));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await h.dispose();
});

const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString();
async function aged(days: number, loadState: string | null = null): Promise<string> {
  const id = (await json<{ job: { id: string } }>(await upload(h, admin, bwCsv(3)))).job.id;
  await h.env.MEDIA.put(czResultKey(id), "x\n");
  await seedRows(h, id, 3);
  await h.env.DB.prepare("UPDATE lg_cz_jobs SET created_at = ?, load_state = ? WHERE id = ?").bind(daysAgo(days), loadState, id).run();
  return id;
}
const n = async (table: string, id: string) =>
  (await h.env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${table === "lg_cz_jobs" ? "id" : "job_id"} = ?`).bind(id).first<{ n: number }>())?.n;

describe("pruneCustomizer on the 03:00 slot", () => {
  it("CZR-UNIT-007 deletes a 31-day job's rows, events and R2 files; keeps 29-day and running-load jobs", async () => {
    const old = await aged(31);
    const young = await aged(29);
    const loading = await aged(40, "running");
    const doneLoad = await aged(40, "done");
    await h.tick(RECONCILE_CRON);
    for (const id of [old, doneLoad]) {
      for (const t of ["lg_cz_jobs", "lg_cz_rows", "lg_cz_events"]) expect(await n(t, id), `${t} ${id}`).toBe(0);
      expect(await h.env.MEDIA.get(czInputKey(id))).toBeNull();
      expect(await h.env.MEDIA.get(czResultKey(id))).toBeNull();
      expect((await czApi(h, admin, "GET", `jobs/${id}/download?kind=input`)).status).toBe(404);
    }
    for (const id of [young, loading]) {
      expect(await n("lg_cz_jobs", id)).toBe(1);
      expect(await n("lg_cz_rows", id)).toBe(3);
      expect(await n("lg_cz_events", id)).toBe(1);
      expect(await h.env.MEDIA.get(czInputKey(id))).not.toBeNull();
    }
  });

  it("the minute tick never prunes", async () => {
    const old = await aged(31);
    await h.tick();
    expect(await n("lg_cz_jobs", old)).toBe(1);
  });
});
