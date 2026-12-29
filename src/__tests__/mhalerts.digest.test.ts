// TASK-004-007 -- pure parts of src/mhalerts.ts: buildDigest (mockup F),
// alertKeys (dedupe windows), shouldAlertDomainRed (A2 baseline).
// ALERT-AL-U-002..005, MH-AL-U-005, ALERT-UX-F-001..004. No Miniflare.
import { describe, expect, it } from "vitest";
import {
  alertKeys, buildDigest, durationText, shouldAlertDomainRed, twoHourBucket, type DigestAlert,
} from "../mhalerts";

const OPTS = { appBaseUrl: "https://outbound-deck.example" };
const red = (domain: string, extra: Record<string, unknown> = {}): DigestAlert => ({
  kind: "domain_red", payload: { domain, lane: "westi", workspace: "westpeak", score: 30, reasons: [], ...extra },
});
const MOCKUP_F: DigestAlert[] = [
  { kind: "send_spike", payload: { workspace: "salescanyon", attempts: 14, failed: 9, window_min: 60,
    top_errors: [{ code: "instantly_404", n: 7 }] } },
  { kind: "domain_red", payload: { domain: "growthsalescanyonai.example", lane: "saleout", workspace: "salescanyon",
    score: 31, reasons: ["2 spam reports", "DMARC missing"] } },
  { kind: "spam_report", payload: { lead_email: "lead@acme.com", eaccount: "landon.rhodes@westpeakorder.example",
    email_id: "e1", workspace: "westpeak", phrase: "found this in my junk folder" } },
  { kind: "domain_red", payload: { domain: "westpeakorder.example", lane: "westi", workspace: "westpeak",
    score: 39, reasons: ["bounce 4.9 % (7 d)", "DMARC missing"] } },
];

describe("buildDigest -- mockup F", () => {
  it("ALERT-UX-F-001 / ALERT-UX-F-002 / ALERT-UX-F-003: the batched digest reads like mockup F: bold header in mockup order, lines urgent first (SPIKE, RED, SPAM)", () => {
    expect(buildDigest(MOCKUP_F, OPTS)).toBe([
      ":rotating_light: *Mailbox health — 2 domains red, 1 spam report, 1 send spike*",
      "• *SPIKE* salescanyon — 9 of 14 sends failed in the last hour (instantly_404 ×7)",
      "• *RED* growthsalescanyonai.example (saleout, salescanyon) HP 31 — 2 spam reports, DMARC missing",
      "• *RED* westpeakorder.example (westi, westpeak) HP 39 — bounce 4.9 % (7 d), DMARC missing",
      "• *SPAM* landon.rhodes@westpeakorder.example — lead: “found this in my junk folder”",
      "Guards and bench are in SHADOW: nothing was paused or blocked. https://outbound-deck.example/mailboxes",
    ].join("\n"));
  });

  it("ALERT-UX-F-004: a stall-only message names the kind without a count and ends with the link", () => {
    const stall: DigestAlert = { kind: "send_stall",
      payload: { workspace: "salescanyon", open: 11, hours: 6, oldest_min: 352 } };
    expect(buildDigest([stall], { appBaseUrl: "https://outbound-deck.example/" })).toBe([
      ":rotating_light: *Mailbox health — send stall*",
      "• *STALL* salescanyon — 0 replies sent in 6 h while 11 warm replies are waiting (oldest 5 h 52 min)",
      "https://outbound-deck.example/mailboxes",
    ].join("\n"));
  });

  it("guards ACTIVE changes only the footer sentence; [] is an empty digest", () => {
    const t = buildDigest(MOCKUP_F, { ...OPTS, guardsActive: true });
    expect(t.split("\n").at(-1)).toBe("Guards are ACTIVE; bench is in SHADOW: nothing was paused. https://outbound-deck.example/mailboxes");
    expect(buildDigest([], OPTS)).toBe("");
  });
});

describe("buildDigest -- cap, header, escaping", () => {
  it("ALERT-AL-U-003 / MH-AL-U-005: 14 alerts -> 10 lines, then '…and 4 more' and the link", () => {
    const alerts = Array.from({ length: 14 }, (_, i) => red(`d${i}.com`));
    const lines = buildDigest(alerts, OPTS).split("\n");
    expect(lines.filter((l) => l.startsWith("• "))).toHaveLength(10);
    expect(lines[11]).toBe("…and 4 more");
    expect(lines[12]).toMatch(/ https:\/\/outbound-deck\.example\/mailboxes$/);
    expect(lines).toHaveLength(13);
    expect(lines[10]).toContain("d9.com");
    expect(buildDigest(alerts.slice(0, 11), OPTS)).toContain("\n…and 1 more\n");
    expect(buildDigest(alerts.slice(0, 10), OPTS)).not.toContain("more");
  });

  it("ALERT-AL-U-004: the header counts each kind and pluralises", () => {
    const head = (a: DigestAlert[]) => buildDigest(a, OPTS).split("\n")[0];
    const spam = (lead: string): DigestAlert => ({ kind: "spam_report",
      payload: { lead_email: lead, eaccount: "a@b.com", email_id: null, workspace: "westpeak", phrase: "junk" } });
    const stall = (ws: string): DigestAlert => ({ kind: "send_stall", payload: { workspace: ws, open: 3, hours: 6, oldest_min: 10 } });
    expect(head([red("a.com"), spam("x@y.com")])).toBe(":rotating_light: *Mailbox health — 1 domain red, 1 spam report*");
    expect(head([spam("x@y.com"), spam("z@y.com"), red("a.com")])).toBe(":rotating_light: *Mailbox health — 1 domain red, 2 spam reports*");
    expect(head([stall("westpeak"), stall("inlume")])).toBe(":rotating_light: *Mailbox health — 2 send stalls*");
    expect(head([red("a.com")])).toBe(":rotating_light: *Mailbox health — domain red*");
  });

  it("VFIX-DIGEST-001: urgent kinds lead (STALL, SPIKE, RED, SPAM, then in order); 12 spam + 2 red + 1 spike keeps the SPIKE visible", () => {
    const spamOf = (i: number): DigestAlert => ({ kind: "spam_report",
      payload: { lead_email: `l${i}@x.com`, eaccount: `m${i}@y.com`, email_id: null, workspace: "westpeak", phrase: "junk" } });
    const spike: DigestAlert = { kind: "send_spike", payload: { workspace: "salescanyon", attempts: 14, failed: 9, window_min: 60, top_errors: [] } };
    const alerts = [...Array.from({ length: 12 }, (_, i) => spamOf(i)), red("a.com"), spike, red("b.com")];
    const lines = buildDigest(alerts, OPTS).split("\n");
    expect(lines[0]).toBe(":rotating_light: *Mailbox health — 2 domains red, 12 spam reports, 1 send spike*");
    expect(lines.slice(1, 11).map((l) => l.split(" ")[1])).toEqual(["*SPIKE*", "*RED*", "*RED*", ...Array(7).fill("*SPAM*")]);
    expect(lines[2]).toContain("a.com");
    expect(lines[3]).toContain("b.com");
    expect(lines[4]).toContain("m0@y.com"); // spam keeps its own order
    expect(lines[11]).toBe("…and 5 more");
    expect(lines).toHaveLength(13);
    const stall: DigestAlert = { kind: "send_stall", payload: { workspace: "inlume", open: 3, hours: 6, oldest_min: 10 } };
    expect(buildDigest([spike, red("c.com"), stall], OPTS).split("\n")[1]).toMatch(/^• \*STALL\* inlume/);
  });

  it("ALERT-AL-U-005: lead/mailbox text is escaped (no ping, no markup) and the reply body never appears", () => {
    const text = buildDigest([
      { kind: "spam_report", payload: { lead_email: "<@U123>", eaccount: null, email_id: "e9", workspace: "<!here>",
        phrase: "<!channel> <script>alert(1)</script> & junk\n• *RED* fake.com", body: "FULL REPLY BODY" } },
      red("<!everyone>|x.com", { lane: "<@W1>", workspace: "a&b", reasons: ["<!subteam^S1>"] }),
      { kind: "send_spike", payload: { workspace: "<!channel>", attempts: 10, failed: 3, window_min: 60,
        top_errors: [{ code: "<!channel>", n: 3 }] } },
    ], OPTS);
    expect(text).not.toMatch(/<[!@#]/);
    expect(text).not.toContain("<script>");
    expect(text).toContain("&lt;!channel&gt; &lt;script&gt;alert(1)&lt;/script&gt; &amp; junk • *RED* fake.com");
    expect(text).toContain("&lt;!here&gt; (mailbox unknown, lead &lt;@U123&gt;)");
    expect(text).not.toContain("FULL REPLY BODY");
    expect(text.split("\n").filter((l) => l.startsWith("• "))).toHaveLength(3);
  });

  it("unknown kinds and malformed payloads still render one safe line", () => {
    const t = buildDigest([{ kind: "<!x>", payload: {} }, { kind: "send_stall", payload: { open: "11" } }], OPTS);
    expect(t).toContain("• *ALERT* &lt;!x&gt;");
    expect(t).toContain("• *STALL*  — 0 replies sent in 6 h while 0 warm replies are waiting");
    expect(durationText(40)).toBe("40 min");
    expect(durationText(120)).toBe("2 h 0 min");
  });
});

describe("alertKeys + shouldAlertDomainRed", () => {
  it("ALERT-AL-U-002: key formats, 2-hour and UTC-day bucket edges", () => {
    expect(alertKeys.domainRed("Westpeakorder.example", "2026-11-01T10:15:00.000Z")).toBe("domain_red:westpeakorder.example:2026-11-01T10:15:00.000Z");
    expect(alertKeys.spam("Lead@Acme.com", "Igor@Westpeak.example", "e1")).toBe("spam:lead@acme.com:igor@westpeak.example");
    expect(alertKeys.spam("lead@acme.com", null, "e1")).toBe("spam:lead@acme.com:e1");
    expect(alertKeys.spam("lead@acme.com", null, null)).toBe("spam:lead@acme.com:unknown");
    const at = (s: string) => new Date(s);
    expect(alertKeys.spike("westpeak", at("2026-11-01T11:59:59.999Z"))).toBe("spike:westpeak:2026-11-01T10");
    expect(alertKeys.spike("westpeak", at("2026-11-01T12:00:00.000Z"))).toBe("spike:westpeak:2026-11-01T12");
    expect(alertKeys.spike("westpeak", at("2026-11-01T13:59:59.999Z"))).toBe("spike:westpeak:2026-11-01T12");
    expect(twoHourBucket(at("2026-11-01T00:30:00Z"))).toBe("2026-11-01T00");
    expect(twoHourBucket(at("2026-11-01T23:59:00Z"))).toBe("2026-11-01T22");
    expect(alertKeys.stall("salescanyon", at("2026-10-14T23:59:59.999Z"))).toBe("stall:salescanyon:2026-10-14");
    expect(alertKeys.stall("salescanyon", at("2026-10-15T00:00:00.000Z"))).toBe("stall:salescanyon:2026-10-15");
  });

  it("A2: domain_red only for a rated, fresh domain that turned red, never on the baseline sweep", () => {
    const base = { level: "red", prevLevel: "yellow", rated: true, stale: false, baseline: false };
    expect(shouldAlertDomainRed(base)).toBe(true);
    // S4 (code review, II4): a first scored sighting is that domain's own baseline.
    expect(shouldAlertDomainRed({ ...base, prevLevel: null })).toBe(false);
    expect(shouldAlertDomainRed({ ...base, prevLevel: "unrated" })).toBe(true);
    expect(shouldAlertDomainRed({ ...base, baseline: true })).toBe(false);
    expect(shouldAlertDomainRed({ ...base, prevLevel: "red" })).toBe(false);
    expect(shouldAlertDomainRed({ ...base, rated: false })).toBe(false);
    expect(shouldAlertDomainRed({ ...base, stale: true })).toBe(false);
    expect(shouldAlertDomainRed({ ...base, level: "yellow" })).toBe(false);
  });
});
