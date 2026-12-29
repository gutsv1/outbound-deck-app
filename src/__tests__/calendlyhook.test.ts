// Calendly webhook receiver, PURE half: the signature check,
// normalisation and the 16 KB payload bound. No Miniflare. The route half
// (placement, responses, idempotent insert) is calendlyhook.route.test.ts.
//
// Spec 12.1 CALHOOK-U-001..009, test plan HOOK-SIG-001..009 and
// HOOK-NORM-001..008, clarifications GAP-HOOK-1/3/6.

import { describe, expect, it } from "vitest";
import {
  boundPayload,
  normaliseCalendlyEvent,
  parseCalendlySignature,
  verifyCalendlySignature,
} from "../calendlyhook";
import { calendlyEnvelope, calendlyHmac, SIGNING_KEY, signCalendly } from "./helpers/bookingstub";

const NOW = 1_793_400_000;
const BODY = JSON.stringify(calendlyEnvelope());
const verify = (header: string | null, body: string | Uint8Array = BODY, now = NOW, key = SIGNING_KEY) =>
  verifyCalendlySignature(header, body, key, now);

describe("verifyCalendlySignature", () => {
  it("CALHOOK-U-001 / HOOK-SIG-001: accepts a correct t=,v1= over \"<t>.<body>\"", async () => {
    expect(await verify(signCalendly(BODY, SIGNING_KEY, NOW))).toEqual({ ok: true });
    // Bytes work the same as the string.
    expect(await verify(signCalendly(BODY, SIGNING_KEY, NOW), new TextEncoder().encode(BODY))).toEqual({ ok: true });
  });

  it("CALHOOK-U-002 / HOOK-SIG-002: one changed body byte is a mismatch", async () => {
    const sig = signCalendly(BODY, SIGNING_KEY, NOW);
    const tampered = BODY.replace("Dana", "Dana ");
    expect(await verify(sig, tampered)).toEqual({ ok: false, reason: "signature_mismatch" });
    expect(await verify(sig, BODY + " ")).toEqual({ ok: false, reason: "signature_mismatch" });
  });

  it("CALHOOK-U-003 / HOOK-SIG-003 / GAP-HOOK-3: 180 s back and 60 s ahead are inclusive", async () => {
    const at = (age: number) => verify(signCalendly(BODY, SIGNING_KEY, NOW - age));
    expect(await at(0)).toEqual({ ok: true });
    expect(await at(179)).toEqual({ ok: true });
    expect(await at(180)).toEqual({ ok: true });
    expect(await at(181)).toEqual({ ok: false, reason: "signature_stale" });
    expect(await at(86_400)).toEqual({ ok: false, reason: "signature_stale" });
    expect(await at(-60)).toEqual({ ok: true });
    expect(await at(-61)).toEqual({ ok: false, reason: "signature_stale" });
    // A fractional clock does not shift the boundary.
    expect(await verify(signCalendly(BODY, SIGNING_KEY, NOW - 180), BODY, NOW + 0.999)).toEqual({ ok: true });
  });

  it("CALHOOK-U-004 / HOOK-SIG-004: missing header, no v1, non-hex v1 -> signature_missing", async () => {
    const hex = calendlyHmac(BODY, SIGNING_KEY, NOW);
    for (const h of [null, "", `t=${NOW}`, `v1=${hex}`, `t=${NOW},v1=${"z".repeat(64)}`, `t=${NOW},v1=${hex.slice(2)}`, `t=abc,v1=${hex}`]) {
      expect(await verify(h), String(h)).toEqual({ ok: false, reason: "signature_missing" });
    }
  });
});

describe("verifyCalendlySignature: header shapes and forgeries", () => {
  it("CALHOOK-U-005 / HOOK-SIG-005: tolerates spaces, extra pairs and pair order", async () => {
    const hex = calendlyHmac(BODY, SIGNING_KEY, NOW);
    for (const h of [
      `t=${NOW}, v1=${hex}`,
      ` v1=${hex} ,t=${NOW} `,
      `t=${NOW},v0=deadbeef,v1=${hex},x=1`,
      `t=${NOW},v1=${hex.toUpperCase()}`,
      `t=${NOW},v1=${"0".repeat(64)},v1=${hex}`,
    ]) {
      expect(await verify(h), h).toEqual({ ok: true });
    }
  });

  it("HOOK-SIG-006: a delivery signed with a different key is a mismatch", async () => {
    expect(await verify(signCalendly(BODY, "some-other-key", NOW))).toEqual({ ok: false, reason: "signature_mismatch" });
  });

  it("HOOK-SIG-007: an HMAC over the body alone (no \"<t>.\") is a mismatch", async () => {
    const { createHmac } = await import("node:crypto");
    const bodyOnly = createHmac("sha256", SIGNING_KEY).update(BODY).digest("hex");
    expect(await verify(`t=${NOW},v1=${bodyOnly}`)).toEqual({ ok: false, reason: "signature_mismatch" });
  });

  it("HOOK-SIG-008: a captured signature with a swapped fresh timestamp is a mismatch", async () => {
    const old = calendlyHmac(BODY, SIGNING_KEY, NOW - 3600);
    expect(await verify(`t=${NOW},v1=${old}`)).toEqual({ ok: false, reason: "signature_mismatch" });
    // Left with its own old t, the same capture is a replay: stale.
    expect(await verify(`t=${NOW - 3600},v1=${old}`)).toEqual({ ok: false, reason: "signature_stale" });
  });

  it("HOOK-SIG-009: garbage headers never throw", async () => {
    const odd = String.fromCharCode(0, 0xffff, 0xd800);
    for (const h of [",,,", "=", "t=", "v1=", "t==1,v1==2", odd, "t=1".repeat(2000), "t=99999999999999999999,v1=00"]) {
      await expect(verify(h)).resolves.toEqual({ ok: false, reason: "signature_missing" });
    }
    expect(parseCalendlySignature("t=12,v1=" + "a".repeat(64))?.t).toBe("12");
  });
});

describe("normaliseCalendlyEvent", () => {
  it("CALHOOK-U-006 / HOOK-NORM-001: a full envelope maps field by field", () => {
    const env = calendlyEnvelope("created", {
      payload: { email: "  Dana@HarborBakeryCo.Example " },
      scheduled_event: { event_memberships: [{ user_email: "Mark.Ratner@Westpeak.example", user_name: "Mark Ratner" }, { user_email: "x@y.z" }] },
    });
    expect(normaliseCalendlyEvent(env)).toEqual({
      kind: "created",
      event_uri: "https://api.calendly.com/scheduled_events/EV123",
      invitee_uri: "https://api.calendly.com/scheduled_events/EV123/invitees/INV456",
      old_invitee_uri: null,
      rescheduled: 0,
      calendly_created_at: "2026-10-30T16:58:01.000000Z",
      event_type_uri: "https://api.calendly.com/event_types/ET789",
      event_name: "Pick a time for a demo",
      start_time: "2026-11-05T17:00:00.000000Z",
      end_time: "2026-11-05T17:30:00.000000Z",
      invitee_name: "Dana Whitfield",
      invitee_email: "dana@harborbakeryco.example",
      invitee_timezone: "America/Vancouver",
      phone: "+1 604-555-0148",
      website: "harborbakeryco.example",
      host_email: "mark.ratner@westpeak.example",
      host_name: "Mark Ratner",
      join_url: "https://zoom.us/j/000",
      reschedule_url: "https://calendly.com/reschedulings/INV456",
      cancel_url: "https://calendly.com/cancellations/INV456",
      canceled_by: null,
      cancel_reason: null,
      canceler_type: null,
    });
  });

  it("CALHOOK-U-007 / HOOK-NORM-002: Q&A match is case-insensitive and skips blank answers", () => {
    const qa = [
      { question: "PHONE number", answer: "" },
      { question: "Mobile", answer: "   " },
      { question: "Your WEB SITE", answer: "" },
      { question: "Company URL", answer: " acme.example " },
    ];
    const n = normaliseCalendlyEvent(calendlyEnvelope("created", { payload: { questions_and_answers: qa, text_reminder_number: "+1 555 0100" } }));
    expect(n?.phone).toBe("+1 555 0100");
    expect(n?.website).toBe("acme.example");
    const wa = normaliseCalendlyEvent(calendlyEnvelope("created", { payload: { questions_and_answers: [{ question: "WhatsApp", answer: "+44 1" }] } }));
    expect(wa?.phone).toBe("+44 1");
    expect(wa?.website).toBeNull();
  });

  it("CALHOOK-U-008 / HOOK-NORM-003 / GAP-HOOK-1: a missing required field is malformed (null)", () => {
    const cases: [string, Parameters<typeof calendlyEnvelope>[1]][] = [
      ["scheduled_event.uri", { scheduled_event: { uri: undefined } }],
      ["payload.uri", { payload: { uri: undefined } }],
      ["payload.email", { payload: { email: undefined } }],
      ["blank email", { payload: { email: "   " } }],
      ["start_time", { scheduled_event: { start_time: undefined } }],
      ["unparsable start_time", { scheduled_event: { start_time: "next tuesday-ish" } }],
      ["event_type (GAP-HOOK-1)", { scheduled_event: { event_type: undefined } }],
      ["event_type not a string", { scheduled_event: { event_type: { uri: "x" } } }],
    ];
    for (const [label, o] of cases) {
      expect(normaliseCalendlyEvent(calendlyEnvelope("created", o)), label).toBeNull();
    }
    const noSe = calendlyEnvelope();
    delete (noSe.payload as Record<string, unknown>).scheduled_event;
    expect(normaliseCalendlyEvent(noSe)).toBeNull();
  });

  it("CALHOOK-U-009 / HOOK-NORM-004: reschedule and cancellation fields are carried", () => {
    const created = normaliseCalendlyEvent(calendlyEnvelope("created", {
      payload: { old_invitee: "https://api.calendly.com/scheduled_events/EV000/invitees/INV000" },
    }));
    expect(created?.old_invitee_uri).toBe("https://api.calendly.com/scheduled_events/EV000/invitees/INV000");
    expect(created?.rescheduled).toBe(0);
    const canceled = normaliseCalendlyEvent(calendlyEnvelope("canceled", {
      payload: { rescheduled: true, new_invitee: "https://api.calendly.com/scheduled_events/EV999/invitees/INV998" },
    }));
    expect(canceled).toMatchObject({
      kind: "canceled",
      rescheduled: 1,
      canceled_by: "Dana Whitfield",
      cancel_reason: "Need to move it",
      canceler_type: "invitee",
    });
    // Only a literal true counts.
    expect(normaliseCalendlyEvent(calendlyEnvelope("canceled", { payload: { rescheduled: "true" } }))?.rescheduled).toBe(0);
  });

  it("HOOK-NORM-005: long phone (40) and website (200) answers are truncated", () => {
    const qa = [
      { question: "Phone", answer: "9".repeat(100) },
      { question: "Website", answer: "w".repeat(500) },
    ];
    const n = normaliseCalendlyEvent(calendlyEnvelope("created", { payload: { questions_and_answers: qa } }));
    expect(n?.phone).toBe("9".repeat(40));
    expect(n?.website).toBe("w".repeat(200));
  });

  it("HOOK-NORM-006: a bare-minimum booking normalises with NULLs", () => {
    const n = normaliseCalendlyEvent({
      event: "invitee.created",
      payload: {
        uri: "https://api.calendly.com/scheduled_events/EVMIN/invitees/I1",
        email: "min@example.test",
        scheduled_event: {
          uri: "https://api.calendly.com/scheduled_events/EVMIN",
          start_time: "2026-11-05T17:00:00Z",
          event_type: "https://api.calendly.com/event_types/ET1",
        },
      },
    });
    expect(n).toMatchObject({ kind: "created", invitee_email: "min@example.test", rescheduled: 0 });
    for (const k of ["phone", "website", "host_email", "host_name", "end_time", "join_url", "invitee_name", "calendly_created_at", "old_invitee_uri"] as const) {
      expect(n?.[k], k).toBeNull();
    }
  });

  it("HOOK-NORM-008: non-object bodies and non-booking events are malformed", () => {
    for (const v of [null, [], "x", 42, true, { event: "invitee.created", payload: "nope" }, { event: "invitee.created", payload: [] }, { event: "routing_form_submission.created", payload: calendlyEnvelope().payload }]) {
      expect(normaliseCalendlyEvent(v), JSON.stringify(v)).toBeNull();
    }
  });
});

describe("boundPayload (GAP-HOOK-6)", () => {
  it("HOOK-NORM-007: a small envelope is stored whole, as valid JSON", () => {
    const env = calendlyEnvelope();
    const b = boundPayload(env);
    expect(b.truncated).toBe(false);
    expect(JSON.parse(b.payload_json)).toEqual(env);
  });

  it("HOOK-NORM-007: an oversize envelope is a truncated, flagged wrapper <= 16 KB and still valid JSON", () => {
    const qa = Array.from({ length: 200 }, (_, i) => ({ question: `Q${i} "quoted" \\ é😀`, answer: "a".repeat(200) }));
    const env = calendlyEnvelope("created", { payload: { questions_and_answers: qa } });
    const full = JSON.stringify(env);
    expect(new TextEncoder().encode(full).length).toBeGreaterThan(16384);
    const b = boundPayload(env);
    expect(b.truncated).toBe(true);
    const bytes = new TextEncoder().encode(b.payload_json).length;
    expect(bytes).toBeLessThanOrEqual(16384);
    expect(bytes).toBeGreaterThan(16000);
    const parsed = JSON.parse(b.payload_json);
    expect(parsed.truncated).toBe(true);
    expect(parsed.bytes).toBe(new TextEncoder().encode(full).length);
    expect(full.startsWith(parsed.raw)).toBe(true);
  });

  it("HOOK-NORM-007: the cut never leaves half a surrogate pair", () => {
    for (let max = 60; max < 120; max++) {
      const raw = JSON.parse(boundPayload({ s: "😀".repeat(100) }, max).payload_json).raw as string;
      expect(raw.length === 0 || !/[\ud800-\udbff]$/.test(raw), String(max)).toBe(true);
    }
  });
});
