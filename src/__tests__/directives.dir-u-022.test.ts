// QA DIR-U-022 -- independent suite, written by qa-tester.
// pickSession() prefers a skill-id session, then a title-only orchestrator,
// then the newest session. pickSession itself is ORDER-based (it never reads
// updated_at); "newest" comes from listSessions()' newest-first sort. Section E
// exercises listSessions -> pickSession together with a stubbed fetch, so the
// timestamp field and the tie-break are pinned where they actually live.
// Never calls the real JetHatch API.

import { afterEach, describe, expect, it, vi } from "vitest";
import { isOrchestratorSession, pickSession } from "../agents";
import { listSessions, type JhSession } from "../jethatch";
import type { Env } from "../types";

const T0 = Date.parse("2026-10-05T12:00:00Z");
const ago = (min: number) => new Date(T0 - min * 60_000).toISOString();

function s(id: string, updated_at: string, title = "chat", skill: string | null = null): JhSession {
  return { id, agent_id: "agent-1", title, updated_at, active_orchestrator_skill_id: skill };
}

// AC fixtures, newest first (as listSessions returns them).
const plainNew = s("plain-new", ago(1), "hey there");
const titleMid = s("title-mid", ago(60), "Run SDR orchestrator");
const skillOld = s("skill-old", ago(720), "loop", "sk-1");
const plainOld = s("plain-old", ago(900), "old chat");

function perms<T>(xs: T[]): T[][] {
  if (xs.length <= 1) return [xs];
  return xs.flatMap((x, i) => perms([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p]));
}

describe("DIR-U-022 A: the four AC arrays", () => {
  it("[newest plain chat, older title-only orchestrator, oldest skill-id] -> skill-id session", () => {
    expect(pickSession([plainNew, titleMid, skillOld])?.id).toBe("skill-old");
  });
  it("without a skill-id session -> the title-match session", () => {
    expect(pickSession([plainNew, titleMid])?.id).toBe("title-mid");
  });
  it("with neither -> sessions[0] (PIN: a plain chat IS returned)", () => {
    const got = pickSession([plainNew, plainOld]);
    expect(got).toBe(plainNew);
    expect(isOrchestratorSession(got!)).toBe(false); // directives.ts:127 must block this
  });
  it("empty list -> null (strictly null, not undefined)", () => {
    expect(pickSession([])).toBeNull();
    expect(pickSession([])).not.toBeUndefined();
  });
});

describe("DIR-U-022 B: priority holds regardless of position", () => {
  it("skill-id beats a newer title-only orchestrator and a newer plain chat, in all 6 orderings", () => {
    for (const p of perms([plainNew, titleMid, skillOld])) expect(pickSession(p)?.id).toBe("skill-old");
  });
  it("skill-id beats a newer title-only orchestrator alone", () => {
    expect(pickSession([titleMid, skillOld])?.id).toBe("skill-old");
  });
  it("skill-id beats a newer plain chat alone", () => {
    expect(pickSession([plainNew, skillOld])?.id).toBe("skill-old");
  });
  it("title-only orchestrator beats a newer plain chat, both orderings, and with several plain chats", () => {
    expect(pickSession([plainNew, titleMid])?.id).toBe("title-mid");
    expect(pickSession([titleMid, plainNew])?.id).toBe("title-mid");
    expect(pickSession([plainNew, s("p2", ago(5)), s("p3", ago(10)), titleMid, plainOld])?.id).toBe("title-mid");
  });
  it("a session with BOTH skill id and orchestrator title is skill-tier", () => {
    const both = s("both", ago(800), "SDR orchestrator", "sk-2");
    expect(pickSession([titleMid, both])?.id).toBe("both");
  });
  it("case-insensitive title match counts as title tier ('ORCHESTRATOR run')", () => {
    expect(pickSession([plainNew, s("upper", ago(30), "ORCHESTRATOR run")])?.id).toBe("upper");
  });
  it("PIN: skill id '' is NOT skill-tier; a newer title-only session beats it", () => {
    const emptySkill = s("empty-skill", ago(900), "chat", "");
    expect(pickSession([plainNew, emptySkill])?.id).toBe("plain-new");
    expect(pickSession([titleMid, emptySkill])?.id).toBe("title-mid");
  });
  it("PIN: skill id ' ' (whitespace) IS skill-tier (plain truthiness, as pinned in DIR-U-021)", () => {
    const ws = s("ws-skill", ago(900), "chat", " ");
    expect(pickSession([titleMid, ws])?.id).toBe("ws-skill");
  });
  it("absent skill field (undefined) behaves like null", () => {
    const { active_orchestrator_skill_id: _drop, ...noField } = s("nofield", ago(2), "chat");
    expect(pickSession([noField as JhSession, titleMid])?.id).toBe("title-mid");
  });
});

describe("DIR-U-022 C: among equals, pickSession takes the FIRST in array order (newest when sorted)", () => {
  it("two skill-id sessions newest-first -> the newer one", () => {
    expect(pickSession([plainNew, s("sk-new", ago(10), "x", "a"), s("sk-older", ago(20), "x", "b")])?.id).toBe("sk-new");
  });
  it("two title-only sessions newest-first -> the newer one", () => {
    expect(pickSession([plainNew, s("t-new", ago(10), "orchestrator A"), s("t-old", ago(20), "orchestrator B")])?.id).toBe("t-new");
  });
  it("PIN: pickSession ignores updated_at -- an UNSORTED array yields the first match, even if older", () => {
    expect(pickSession([s("sk-older", ago(20), "x", "b"), s("sk-new", ago(10), "x", "a")])?.id).toBe("sk-older");
    expect(pickSession([s("p-older", ago(20)), s("p-new", ago(10))])?.id).toBe("p-older");
  });
  it("returns the same object reference and does not mutate the input", () => {
    const arr = [plainNew, titleMid, skillOld];
    const copy = [...arr];
    expect(pickSession(arr)).toBe(skillOld);
    expect(arr).toEqual(copy);
  });
});

describe("DIR-U-022 E: listSessions (sort) -> pickSession (pick) -- the timestamp field and tie-break", () => {
  const env = { JETHATCH_API_KEY: "test-key", JETHATCH_API_BASE: "http://jh.stub/api/v1" } as unknown as Env;
  let requested: string[] = [];
  function upstream(rows: unknown[]) {
    requested = [];
    vi.stubGlobal("fetch", async (url: string) => {
      requested.push(String(url));
      return new Response(JSON.stringify({ data: rows }), { status: 200, headers: { "content-type": "application/json" } });
    });
  }
  async function pick(rows: unknown[]) {
    upstream(rows);
    const r = await listSessions(env, "agent-1");
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error(r.detail);
    return { list: r.data.map((x) => x.id), picked: pickSession(r.data)?.id ?? null };
  }
  afterEach(() => vi.unstubAllGlobals());

  it("upstream oldest-first: sorted newest-first by updated_at, AC selection holds", async () => {
    const r = await pick([skillOld, titleMid, plainNew]);
    expect(r.list).toEqual(["plain-new", "title-mid", "skill-old"]);
    expect(r.picked).toBe("skill-old");
    expect(requested[0]).toContain("/chat/sessions");
    expect(requested[0]).toContain("agent_id=agent-1");
  });
  it("newest wins among two skill sessions delivered oldest-first", async () => {
    const r = await pick([s("sk-old", ago(300), "x", "a"), plainNew, s("sk-new", ago(100), "x", "b")]);
    expect(r.picked).toBe("sk-new");
  });
  it("newest wins among two title-only sessions delivered oldest-first", async () => {
    const r = await pick([s("t-old", ago(300), "orchestrator"), plainNew, s("t-new", ago(100), "orchestrator")]);
    expect(r.picked).toBe("t-new");
  });
  it("newest plain chat wins when nothing qualifies (fallback), delivered oldest-first", async () => {
    const r = await pick([plainOld, plainNew]);
    expect(r.picked).toBe("plain-new");
  });
  it("timestamp field is updated_at -- a created_at field is ignored", async () => {
    const a = { ...s("a", ago(100), "x", "k"), created_at: ago(1) };
    const b = { ...s("b", ago(50), "x", "k"), created_at: ago(999) };
    expect((await pick([a, b])).picked).toBe("b");
  });
  it("timezone offsets are compared as instants, not strings", async () => {
    // 13:30+02:00 == 11:30Z, older than 11:45Z even though it sorts later as text.
    const a = s("offset", "2026-10-05T13:30:00+02:00", "x", "k");
    const b = s("zulu", "2026-10-05T11:45:00Z", "x", "k");
    expect((await pick([a, b])).picked).toBe("zulu");
  });
  it("TIE-BREAK: equal timestamps keep upstream order (stable sort) -- first delivered wins", async () => {
    const at = ago(10);
    expect((await pick([s("first", at, "x", "k"), s("second", at, "x", "k")])).picked).toBe("first");
    expect((await pick([s("second", at, "x", "k"), s("first", at, "x", "k")])).picked).toBe("second");
  });
  it("invalid updated_at sorts OLDEST: a valid older skill session beats an unparseable one", async () => {
    const bad = s("bad-date", "not-a-date", "x", "k");
    const good = s("good", ago(5000), "x", "k");
    const r = await pick([bad, good]);
    expect(r.list).toEqual(["good", "bad-date"]);
    expect(r.picked).toBe("good");
  });
  it("missing updated_at (absent, null, '') sorts oldest, never NaN-scrambles", async () => {
    const { updated_at: _u, ...absent } = s("absent", "", "x", "k");
    const nul = { ...s("null", "", "x", "k"), updated_at: null };
    const empty = s("empty", "", "x", "k");
    const good = s("good", ago(5000), "x", "k");
    const r = await pick([absent, nul, empty, good]);
    expect(r.list[0]).toBe("good");
    expect(r.picked).toBe("good");
    expect(r.list.slice(1)).toEqual(["absent", "null", "empty"]); // ties among invalid keep upstream order
  });
  it("invalid date does NOT demote tier: a bad-date skill session still beats a fresh title-only and plain chat", async () => {
    const r = await pick([plainNew, titleMid, s("bad-skill", "garbage", "x", "k")]);
    expect(r.picked).toBe("bad-skill");
  });
  it("only plain chats with all-invalid dates -> first delivered (pinned)", async () => {
    expect((await pick([s("p1", "bad"), s("p2", "worse")])).picked).toBe("p1");
  });
  it("empty upstream page -> null", async () => {
    expect((await pick([])).picked).toBeNull();
  });
  it("upstream with no data key -> [] -> null", async () => {
    upstream([]);
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({}), { status: 200 }));
    const r = await listSessions(env, "agent-1");
    expect(r.ok && pickSession(r.data)).toBeNull();
  });
});
