// Mailbox Health send-reply guards, PURE half (TASK-004-012; spec 6, 9).
// Pinned here (no Miniflare): GUARD-U-001/002 signOffName, GUARD-U-003
// firstNameOf, GUARD-U-004 namesMatch + alias symmetry (G4), GUARD-U-011
// readGuardMode (G3), GUARD-U-012 shipped config, GUARD-U-016 source
// read-only, MG-U-001.. decideGuards incl. both-block precedence (G1).
// D1/Instantly behaviour lives in mailboxguard.eval.test.ts.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  decideGuards, firstNameOf, namesMatch, parseAliases, readGuardMode, signOffName,
  type GuardFacts, type GuardInput,
} from "../mailboxguard";

const CLOSINGS = ["Best", "Best regards", "Regards", "Kind regards", "Thanks", "Thank you", "Cheers", "Sincerely", "Warmly"];
const body = (...tail: string[]) => ["Hi Jane,", "", "Tuesday at 10 works for us.", "", ...tail].join("\n");

describe("signOffName", () => {
  it("GUARD-U-001: the name after every supported closing, same line and next line", () => {
    expect(signOffName("Best,\nBenjamin")).toBe("benjamin");
    expect(signOffName("Thanks, Emily Carter")).toBe("emily");
    expect(signOffName("— Mark")).toBe("mark");
    expect(signOffName("- Mark")).toBe("mark");
    expect(signOffName(body("Best,", "Emily."))).toBe("emily");
    for (const c of CLOSINGS) {
      expect(signOffName(body(`${c},`, "Emily Carter")), `${c} next line`).toBe("emily");
      expect(signOffName(body(`${c}, Emily`)), `${c} same line`).toBe("emily");
      expect(signOffName(body(`${c.toUpperCase()}!`, "Emily")), `${c} upper`).toBe("emily");
    }
  });

  it("GUARD-U-001: signature lines under the name, CRLF, accents, -- delimiter, em-dash on the closing line", () => {
    expect(signOffName(body("Best,", "Emily Carter", "Sales Manager", "https://westpeak.example"))).toBe("emily");
    expect(signOffName("Sounds good.\r\n\r\nCheers,\r\nJosé\r\n")).toBe("jose");
    expect(signOffName(body("--", "Jane", "https://example.com"))).toBe("jane");
    expect(signOffName(body("Thanks — Emily"))).toBe("emily");
    expect(signOffName(body("Kind regards,", "Ana de Souza"))).toBe("ana");
  });

  it("GUARD-U-001: playbook persona form '— Westi (Adam Stone)' -> the persona word", () => {
    expect(signOffName(body("— Westi (Adam Stone)"))).toBe("westi");
    expect(signOffName(body("Best,", "Emily (Adam Stone)"))).toBe("emily");
  });

  it("GUARD-U-002: no closing, quoted-only closing, far-up closing, team names -> null", () => {
    expect(signOffName(body("Talk soon."))).toBeNull();
    expect(signOffName("Sounds good.\n\n> Best,\n> Benjamin")).toBeNull();
    expect(signOffName("Sounds good.\n\nOn Mon, Nov 1, 2026 at 9:00 AM Ben <b@x.co> wrote:\nBest,\nBenjamin")).toBeNull();
    const far = ["Best,", "Benjamin", ...Array.from({ length: 9 }, (_, i) => `Line ${i} of the reply text here.`)];
    expect(signOffName(far.join("\n"))).toBeNull();
    expect(signOffName(body("Best,", "The SalesCanyon Team"))).toBeNull();
    expect(signOffName(body("Thanks,", "Westpeak Team"))).toBeNull();
    expect(signOffName("")).toBeNull();
  });

  it("GUARD-U-002: closings inside prose are not sign-offs (real lane bodies)", () => {
    expect(signOffName("Thanks Justin, all set for Tuesday. The calendar invite is in your inbox.")).toBeNull();
    expect(signOffName("Thanks for the reply! Happy to answer any questions here.")).toBeNull();
    expect(signOffName("Thanks, I'm locking that in now.")).toBeNull();
    expect(signOffName("Thanks, Dana www.example.com")).toBeNull();
    expect(signOffName(body("Thanks!", "Would Tuesday work?"))).toBeNull();
    expect(signOffName("Here is the plan:\n- Pricing\n- Onboarding\n- Setup call\nLet me know what works.\nSee you then.\nTalk soon.")).toBeNull();
    // A greeting "Thanks, Jane!" opening a longer body is not the sign-off.
    expect(signOffName("Thanks, Jane!\nI'll send the invite.")).toBeNull();
  });

  it("GUARD-U-002: the bottom-most sign-off wins over one further up", () => {
    expect(signOffName("Best,\nBenjamin\n\nP.S. one more thing.\nThanks,\nEmily")).toBe("emily");
  });
});

describe("firstNameOf", () => {
  it("GUARD-U-003: Instantly first_name first, else the address local part", () => {
    expect(firstNameOf("x.y@d.com", "Emily")).toBe("emily");
    expect(firstNameOf("x.y@d.com", "Mary Ann")).toBe("mary");
    expect(firstNameOf("emily.carter@d.com", null)).toBe("emily");
    expect(firstNameOf("emily.carter@d.com", "")).toBe("emily");
    expect(firstNameOf("j_smith@d.com")).toBe("j");
    expect(firstNameOf("x@d.com", "José")).toBe("jose");
  });

  it("GUARD-U-003: dots, digits, dashes, plus tags, case, initials", () => {
    expect(firstNameOf(" Emily.Carter@D.com ")).toBe("emily");
    expect(firstNameOf("emily2.carter@d.com")).toBe("emily");
    expect(firstNameOf("42.mark@d.com")).toBe("mark");
    expect(firstNameOf("anna-lee@d.com")).toBe("anna");
    expect(firstNameOf("igor+sdr@d.com")).toBe("igor");
    expect(firstNameOf("e.carter@d.com")).toBe("e");
    expect(firstNameOf("1234@d.com")).toBeNull();
    expect(firstNameOf("")).toBeNull();
  });
});

describe("namesMatch / parseAliases", () => {
  it("GUARD-U-004: case- and accent-insensitive; the alias map is honoured", () => {
    expect(namesMatch("EMILY", "emily", {})).toBe(true);
    expect(namesMatch("josé", "Jose", {})).toBe(true);
    expect(namesMatch("ben", "benjamin", { benjamin: ["ben"] })).toBe(true);
    expect(namesMatch("ben", "benjamin", {})).toBe(false);
    expect(namesMatch("", "", {})).toBe(false);
  });

  it("GUARD-U-004 / G4: the alias map is symmetric and a group is one class", () => {
    const a = { benjamin: ["ben", "benny"] };
    expect(namesMatch("benjamin", "ben", a)).toBe(true);
    expect(namesMatch("ben", "benjamin", a)).toBe(true);
    expect(namesMatch("Benny", "BEN", a)).toBe(true);
    expect(namesMatch("ben", "emily", a)).toBe(false);
    const parsed = parseAliases('{"Benjamin":["Ben"]}');
    expect(namesMatch("ben", "benjamin", parsed)).toBe(true);
    expect(namesMatch("benjamin", "ben", parsed)).toBe(true);
  });

  it("GUARD-U-004 / EC-G-007: invalid alias values are {} and never throw", () => {
    for (const bad of ["not json", "[1,2]", "null", "42", "", null, undefined, 7, [["ben"]]]) {
      expect(parseAliases(bad)).toEqual({});
    }
    expect(parseAliases('{"bob":"robert","x":[1,"y"],"":["z"],"q":[]}')).toEqual({ bob: ["robert"], x: ["y"] });
  });
});

describe("readGuardMode", () => {
  it("GUARD-U-011 / G3: only the literal \"active\" is active", () => {
    expect(readGuardMode({ MH_GUARD_MODE: "active" })).toBe("active");
    for (const v of [undefined, "", "shadow", "Active", "ACTIVE", "true", "1", "off", " active ", "active ", "\tactive", "actve", 1, true]) {
      expect(readGuardMode({ MH_GUARD_MODE: v }), JSON.stringify(v)).toBe("shadow");
    }
    expect(readGuardMode({})).toBe("shadow");
  });

  it("GUARD-U-012: shipped wrangler.toml sets MH_GUARD_MODE = \"shadow\" and Env declares it optional", () => {
    const toml = readFileSync(new URL("../../wrangler.toml", import.meta.url), "utf8");
    const lines = toml.split("\n").filter((l) => /^\s*MH_GUARD_MODE\s*=/.test(l));
    expect(lines.map((l) => l.trim())).toEqual(['MH_GUARD_MODE = "shadow"']);
    const types = readFileSync(new URL("../types.ts", import.meta.url), "utf8");
    expect(types).toMatch(/MH_GUARD_MODE\?: string;/);
  });

  it("GUARD-U-016: mailboxguard.ts is read-only towards Instantly", () => {
    const src = readFileSync(new URL("../mailboxguard.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/\bfetch\(/);
    expect(src).not.toMatch(/method:\s*"/);
    expect(src).not.toMatch(/\bsendReply\b/);
    expect(src).toMatch(/import \{ getEmail, instantlyReadKey \} from "\.\/instantly";/);
  });
});

const EMILY = "emily.carter@salescanyonteam.example";
const MARK = "mark.sutton@brytservices.example";
const input = (over: Partial<GuardInput> = {}): GuardInput => ({
  workspace: "salescanyon", agent: "saleout", deal_id: 7, reply_to_uuid: "em-1",
  eaccount: EMILY, body_text: body("Best,", "Emily"), ...over,
});
const facts = (over: Partial<GuardFacts> = {}): GuardFacts => ({
  expected_mailbox: EMILY, lookup_reason: "deadline", lookup_ms: null,
  mailbox_first_name: null, mailbox_read_ok: true, aliases: {}, aliases_read_ok: true, ...over,
});

describe("decideGuards (pure)", () => {
  it("MG-U-001: both pass -> no action in either mode", () => {
    for (const mode of ["shadow", "active"] as const) {
      const r = decideGuards(input(), facts(), mode);
      expect([r.right_mailbox.decision, r.persona_name.decision]).toEqual(["pass", "pass"]);
      expect([r.action, r.would_action, r.instruction, r.expected_eaccount]).toEqual([null, null, null, null]);
    }
  });

  it("MG-U-002 / G1: both block -> wrong_mailbox in active, would_action wrong_mailbox in shadow", () => {
    const i = input({ body_text: body("Best,", "Benjamin") });
    const active = decideGuards(i, facts({ expected_mailbox: MARK }), "active");
    expect([active.right_mailbox.decision, active.persona_name.decision]).toEqual(["blocked", "blocked"]);
    expect(active.action).toBe("wrong_mailbox");
    expect(active.expected_eaccount).toBe(MARK);
    expect(active.instruction).toBe(`Reply from ${MARK}: the lead wrote to that mailbox. Resend with eaccount=${MARK}.`);
    const shadow = decideGuards(i, facts({ expected_mailbox: MARK }), "shadow");
    expect([shadow.right_mailbox.decision, shadow.persona_name.decision]).toEqual(["would_block", "would_block"]);
    expect([shadow.action, shadow.would_action, shadow.instruction]).toEqual([null, "wrong_mailbox", null]);
  });

  it("MG-U-003: persona-only block in active -> persona_mismatch with the persona instruction", () => {
    const r = decideGuards(input({ body_text: body("Best,", "Benjamin") }), facts(), "active");
    expect(r.action).toBe("persona_mismatch");
    expect(r.persona_name).toMatchObject({ outcome: "block", decision: "blocked", expected: "emily", observed: "benjamin", reason: "name_mismatch" });
    expect(r.instruction).toBe("Sign the reply as Emily (the sending mailbox's persona).");
    expect(r.expected_eaccount).toBeNull();
  });

  it("MG-U-004: unknown and no_signoff never act, in active mode either", () => {
    const r = decideGuards(input({ body_text: "Sounds good." }), facts({ expected_mailbox: null, lookup_reason: "lookup_timeout" }), "active");
    expect(r.right_mailbox).toMatchObject({ outcome: "unknown", decision: "unknown", reason: "lookup_timeout" });
    expect(r.persona_name).toMatchObject({ outcome: "no_signoff", decision: "no_signoff" });
    expect([r.action, r.would_action]).toEqual([null, null]);
  });

  it("MG-U-005: right mailbox compares trimmed lower-case addresses", () => {
    const r = decideGuards(input({ eaccount: " Mark.Sutton@BrytServices.example " }), facts({ expected_mailbox: MARK }), "shadow");
    expect(r.right_mailbox).toMatchObject({ outcome: "pass", expected: MARK, observed: MARK });
  });

  it("MG-U-006: Instantly first_name beats the address; aliases apply both ways", () => {
    const signedBen = input({ body_text: body("Best,", "Ben") });
    expect(decideGuards(signedBen, facts({ mailbox_first_name: "Benjamin" }), "shadow").persona_name.outcome).toBe("block");
    const al = facts({ mailbox_first_name: "Benjamin", aliases: { benjamin: ["ben"] } });
    expect(decideGuards(signedBen, al, "shadow").persona_name).toMatchObject({ outcome: "pass", reason: "alias" });
    const signedBenjamin = input({ body_text: body("Best,", "Benjamin") });
    expect(decideGuards(signedBenjamin, facts({ mailbox_first_name: "Ben", aliases: { benjamin: ["ben"] } }), "shadow").persona_name.outcome).toBe("pass");
  });

  it("MG-U-007: an address initial (j_smith@) passes a name starting with it, blocks another", () => {
    const f = facts({ expected_mailbox: "j_smith@d.com" });
    const ok = decideGuards(input({ eaccount: "j_smith@d.com", body_text: body("Best,", "John") }), f, "shadow");
    expect(ok.persona_name).toMatchObject({ outcome: "pass", reason: "initial", expected: "j" });
    const bad = decideGuards(input({ eaccount: "j_smith@d.com", body_text: body("Best,", "Mark") }), f, "shadow");
    expect(bad.persona_name.outcome).toBe("block");
  });

  it("MG-U-008: a failed first_name or alias read turns a mismatch into unknown, a match still passes", () => {
    const signedBen = input({ body_text: body("Best,", "Benjamin") });
    expect(decideGuards(signedBen, facts({ mailbox_read_ok: false }), "active").persona_name).toMatchObject({ outcome: "unknown", reason: "lookup_error" });
    expect(decideGuards(signedBen, facts({ aliases_read_ok: false }), "active").action).toBeNull();
    expect(decideGuards(input(), facts({ mailbox_read_ok: false, aliases_read_ok: false }), "active").persona_name.outcome).toBe("pass");
  });

  it("MG-U-009: a mailbox with no derivable name is unknown, never a block", () => {
    const r = decideGuards(input({ eaccount: "1234@d.com", body_text: body("Best,", "Emily") }), facts({ expected_mailbox: "1234@d.com" }), "active");
    expect(r.persona_name).toMatchObject({ outcome: "unknown", reason: "no_persona_name" });
    expect(r.action).toBeNull();
  });
});
