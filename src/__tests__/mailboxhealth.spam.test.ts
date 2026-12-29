// SCORE-U-032..037 for TASK-004-005 -- detectSpamReport() in the pure
// src/mailboxhealth.ts (spec 5, MH-5, MH-U-014). Every case runs the way the
// reply-sla hop will (task 10): detectSpamReport(extractReplyLines(body))
// (= extractReplyBody(body).full with line breaks kept; QA fix batch 1),
// so our own quoted text is cut by the repo's existing intent.ts code, not by
// anything new. No harness: both functions are pure.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { extractReplyBody, extractReplyLines } from "../intent";
import { detectSpamReport } from "../mailboxhealth";
import { MH_SPAM_PHRASE_MAX } from "../types";

interface Fx { id: string; category: string; family?: string; text: string; expected: boolean; phrase?: string }
const FX: { cases: Fx[] } = JSON.parse(
  readFileSync(new URL("./fixtures/mh-spam-replies.json", import.meta.url), "utf8"),
);
const of = (cat: string): Fx[] => FX.cases.filter((c) => c.category === cat);
const detect = (body: string) => detectSpamReport(extractReplyLines(body));
const NO = { matched: false, phrase: null };

/** 100 KB of `unit`, plus an optional tail. */
const KB100 = 100 * 1024;
const fill = (unit: string, tail = ""): string => unit.repeat(Math.ceil(KB100 / unit.length)).slice(0, KB100) + tail;
/** Per-call budget for a 100 KB body. Measured 1-51 ms on this box; a
 *  quadratic or exponential pattern takes seconds to forever. */
const BUDGET_MS = 1000;

describe("detectSpamReport (spec 5)", () => {
  it("SCORE-U-032 matches both real incident phrasings", () => {
    expect(detect("found this in my junk folder")).toEqual({ matched: true, phrase: "found this in my junk folder" });
    expect(detect("your email went to spam")).toEqual({ matched: true, phrase: "your email went to spam" });
    const incidents = of("incident");
    expect(incidents.length).toBeGreaterThanOrEqual(4);
    for (const c of incidents) expect(detect(c.text).matched, c.id).toBe(true);
    // Why `.full` and not `.core`: the sign-off cut empties a reply that
    // opens with "Thanks," and the report would be lost.
    const thanks = "Thanks, your email went to spam";
    expect(extractReplyBody(thanks).core).toBe("");
    expect(detect(thanks)).toEqual({ matched: true, phrase: "your email went to spam" });
  });

  it("SCORE-U-033 covers every pattern family, case- and whitespace-insensitive", () => {
    const families = new Set(of("pattern").map((c) => c.family));
    expect([...families].sort()).toEqual(["F1", "F2", "F3", "F4"]);
    for (const c of [...of("pattern"), ...of("incident")]) expect(detect(c.text).matched, c.id).toBe(true);
    const variants = [
      "FOUND THIS IN MY JUNK FOLDER", "Your Email Went To SPAM", "your email went\n\tto    spam",
      "it is in my Promotions Tab", "In The Bulk Folder again", "Marked It As Junk", "you are In My Spam",
      "your emails land in spam", "it ended up in our junk", "your note was in the spam-folder",
    ];
    for (const v of variants) expect(detect(v).matched, v).toBe(true);
    expect(detect("Your Email Went To SPAM").phrase).toBe("your email went to spam");
  });

  it("SCORE-U-034 negations and lead instructions do not count; spammy talk without a folder does not", () => {
    for (const cat of ["negation", "instruction", "non_spam"]) {
      expect(of(cat).length, cat).toBeGreaterThanOrEqual(5);
      for (const c of of(cat)) expect(detect(c.text), c.id).toEqual(NO);
    }
    for (const t of [
      "not in spam", "wasn't in junk", "It wasn’t in my spam folder", "did not go to spam",
      "check your spam folder", "Please check your junk, I replied", "I'll check my spam folder later",
      "stop spamming me", "spammy", "this is spam", "unsubscribe, this is junk mail",
      "you're not going to spam me", "if this ends up in spam, sorry",
    ]) {
      expect(detect(t), t).toEqual(NO);
    }
    // The guard is per clause and bounded: a negation elsewhere does not hide a report.
    expect(detect("Not interested, but your email went to spam").matched).toBe(true);
    expect(detect("I have no idea why your email went to spam").matched).toBe(true);
    expect(detect("Not in spam. Promotions tab though.").matched).toBe(true);
  });

  it("SCORE-U-035 quoted text from our own email never triggers a match", () => {
    const quoted = of("quoted");
    for (const c of quoted) expect(detect(c.text).matched, c.id).toBe(c.expected);
    // Not vacuous: some quoted negatives DO match when the cut is skipped.
    const leaky = quoted.filter((c) => !c.expected && detectSpamReport(c.text).matched);
    expect(leaky.length).toBeGreaterThan(0);
    const ours = "Sounds good.\n\nOn Mon, Oct 6, 2025 at 9:00 AM Bettina <b@x.com> wrote:\n> Your email went to spam? Found this in my junk folder?";
    expect(detectSpamReport(ours).matched).toBe(true);
    expect(detect(ours)).toEqual(NO);
    // A report written ABOVE the quote still counts.
    expect(detect(`It went to spam.\n\n${ours.split("\n\n")[1]}`).matched).toBe(true);
  });

  it("SCORE-U-036 safe on empty, huge and adversarial input (linear time)", () => {
    for (const x of ["", " ", "\n\n", null, undefined, 42, {}, ["spam folder"]]) {
      expect(detectSpamReport(x), String(x)).toEqual(NO);
    }
    const long = detect(`your email went to spam ${"and then some more words ".repeat(40)}`);
    expect(long.matched).toBe(true);
    expect((long.phrase as string).length).toBeLessThanOrEqual(MH_SPAM_PHRASE_MAX);
    const cases: Array<[string, string, boolean]> = [
      ["one long word", fill("a"), false],
      ["whitespace", fill(" \t\n"), false],
      ["bare 'in'", fill("in "), false],
      ["every candidate negated", fill("not in spam "), false],
      ["every candidate an instruction", fill("check your spam folder, "), false],
      ["dangling 'found your'", fill("found your "), false],
      ["dangling 'landed in my'", fill("landed in my "), false],
      ["dangling 'marked your emails'", fill("marked your emails "), false],
      ["spamspam", fill("spam"), false],
      ["only clause breaks", fill(". , ; ! "), false],
      ["astral + CJK", fill("\u{1F600}é中 "), false],
      ["hit after 100 KB", fill("lorem ipsum ", " and your email went to spam"), true],
    ];
    for (const [name, body, want] of cases) {
      const t0 = performance.now();
      const r = detectSpamReport(body);
      const ms = performance.now() - t0;
      expect(r.matched, name).toBe(want);
      expect(ms, `${name}: ${ms.toFixed(1)} ms`).toBeLessThan(BUDGET_MS);
    }
  });

  it("SCORE-U-038 a line break ends the phrase: no text from the next line reaches it (QA fix batch 1)", () => {
    const want = { matched: true, phrase: "found this in my junk folder" };
    const qa = "Hi <!channel> & <b>team</b>,\nfound this in my junk folder\nQA-BODY-MARKER-7731 do not leak";
    expect(detect(qa)).toEqual(want);
    for (const br of ["\n", "\r\n", "\r", "\n\n", " \n\t ", " "]) {
      const r = detect(`found this in my junk folder${br}MARKER-NEXT-LINE secret`);
      expect(r, JSON.stringify(br)).toEqual(want);
    }
    // A match wrapped across lines still matches; the phrase stops at the
    // first line break AFTER the match.
    expect(detect("your email went\nto spam\nMARKER-NEXT-LINE")).toEqual({ matched: true, phrase: "your email went to spam" });
    // Same line: the phrase is the match only (II1, B1).
    expect(detect("your email went to spam btw see below").phrase).toBe("your email went to spam");
  });

  it("SCORE-U-039 a line break starts the phrase: no text from the previous line reaches it (CC1)", () => {
    const want = { matched: true, phrase: "your email went to spam" };
    expect(detect("Hi Sam\nyour email went to spam")).toEqual(want);
    for (const br of ["\n", "\r\n", "\r", "\n\n", " \n\t ", " ", " "]) {
      expect(detect(`MARKER-PREV-LINE Hi Sam${br}your email went to spam`), JSON.stringify(br)).toEqual(want);
    }
    // Both ends at once: only the match's own line.
    expect(detect("Hi Sam\nlooks like it ended up in my spam\nMARKER-NEXT-LINE"))
      .toEqual({ matched: true, phrase: "it ended up in my spam" });
    // A match wrapped across two lines keeps both lines, nothing before/after.
    expect(detect("Hi Sam\nyour email went\nto spam\nMARKER-NEXT-LINE")).toEqual(want);
    expect(detect("Hi Sam\nthis got marked\nas spam today\nMARKER-NEXT-LINE"))
      .toEqual({ matched: true, phrase: "marked as spam" });
    // Same line: the look-back is for the guards only (II1, B1).
    expect(detect("Hi Sam your email went to spam").phrase).toBe("your email went to spam");
    // Guards still read across the line break (behaviour unchanged).
    expect(detect("if you can't find it, check\nyour spam folder")).toEqual(NO);
    expect(detect("It was not\nin my spam")).toEqual(NO);
  });

  it("SCORE-U-037 frozen fixture file: every positive matches with its phrase, every negative does not", () => {
    const ids = FX.cases.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const cat of ["incident", "pattern", "negation", "instruction", "non_spam", "quoted", "noise"]) {
      expect(of(cat).length, cat).toBeGreaterThan(0);
    }
    for (const c of FX.cases) {
      const r = detect(c.text);
      if (c.expected) expect(r, c.id).toEqual({ matched: true, phrase: c.phrase });
      else expect(r, c.id).toEqual(NO);
    }
  });
});

describe("detectSpamReport phrase = the match only (II1, code review B1)", () => {
  it("SCORE-U-040 same-line reply text (phone, address, name) never reaches the phrase", () => {
    expect(detect("Your email went to spam call me at 555 123 4567 and my home address is 12 Elm St Springfield"))
      .toEqual({ matched: true, phrase: "your email went to spam" });
    expect(detect("Hi Sam my cell is 555-1234 your email went to spam"))
      .toEqual({ matched: true, phrase: "your email went to spam" });
    expect(detect("fyi it landed in my spam folder my direct line is 416 555 0199 ask for jane"))
      .toEqual({ matched: true, phrase: "it landed in my spam folder" });
    for (const t of [
      "Jane Doe 416 555 0199 found this in my junk folder 12 Elm St",
      "call 555 123 4567 i marked it as spam lol 12 Elm St",
      "12 Elm St Springfield you are in my spam 555-1234",
    ]) {
      const p = detect(t).phrase as string;
      expect(p, t).not.toMatch(/\d|elm|jane|lol|call/);
    }
  });

  it("SCORE-U-041 \\v \\f U+0085 U+2028 U+2029 are line breaks", () => {
    for (const br of ["\v", "\f", "\u0085", " ", " "]) {
      const r = detect(`MARKER-PREV${br}your email went${br}to spam${br}MARKER-NEXT 555 0199`);
      expect(r, JSON.stringify(br)).toEqual({ matched: true, phrase: "your email went to spam" });
    }
  });
});

describe("detectSpamReport negation reaches the verb before a folder pattern (re-review m1)", () => {
  it("SCORE-U-042 'did not land in my spam folder' and friends are not spam reports", () => {
    for (const t of [
      "your email did not land in my spam folder",
      "didn't go to my junk folder",
      "Your mail didn’t end up in the spam folder",
      "it never landed in my junk box",
      "was not in my spam folder",
      "never went to spam",
      "it did not get filtered into my spam folder",
    ]) expect(detect(t), t).toEqual(NO);
    // Unchanged positives right next to the new negations.
    expect(detect("your email went to my spam folder"))
      .toEqual({ matched: true, phrase: "your email went to my spam folder" });
    expect(detect("it did not reply, it landed in my spam folder"))
      .toEqual({ matched: true, phrase: "it landed in my spam folder" });
    expect(detect("no idea why but it landed in my junk folder"))
      .toEqual({ matched: true, phrase: "it landed in my junk folder" });
    // Documented exception, unchanged: the negation is > 3 words before the verb.
    expect(detect("it's not like your emails land in spam"))
      .toEqual({ matched: true, phrase: "your emails land in spam" });
  });

  it("SCORE-U-043 every candidate negated before the verb stays linear on 100 KB", () => {
    for (const [unit, tail, want] of [
      ["did not land in my spam folder ", "", false],
      ["didnt go to my junk folder ", " and your email went to spam", true],
    ] as Array<[string, string, boolean]>) {
      const body = fill(unit, tail);
      // Best of three: a busy machine can stall one run, never all of them.
      let ms = Infinity;
      for (let i = 0; i < 3; i++) {
        const t0 = performance.now();
        const r = detectSpamReport(body);
        ms = Math.min(ms, performance.now() - t0);
        expect(r.matched, unit).toBe(want);
      }
      expect(ms, `${unit}: ${ms.toFixed(1)} ms`).toBeLessThan(BUDGET_MS);
    }
  });
});
