// DIR-U-021 -- isOrchestratorSession() is the single rule:
// a non-empty `active_orchestrator_skill_id`, or "orchestrator" anywhere in the
// title, case-insensitive. Pure-function cases plus a source scan proving no
// other module decides "is this an orchestrator session" on its own.

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isOrchestratorSession, pickSession } from "../agents";
import type { JhSession } from "../jethatch";

function s(over: Partial<Record<keyof JhSession, unknown>> & Record<string, unknown> = {}): JhSession {
  return {
    id: "s-1",
    agent_id: "a-1",
    title: "toby poking about",
    updated_at: "2026-10-05T10:00:00Z",
    active_orchestrator_skill_id: null,
    ...over,
  } as JhSession;
}

describe("DIR-U-021 AC -- booleans exactly as listed", () => {
  it("active_orchestrator_skill_id set -> true", () => {
    expect(isOrchestratorSession(s({ active_orchestrator_skill_id: "skill-sdr-orch" }))).toBe(true);
  });
  it("title 'Run SDR orchestrator' with null skill -> true", () => {
    expect(isOrchestratorSession(s({ title: "Run SDR orchestrator" }))).toBe(true);
  });
  it("'ORCHESTRATOR run' -> true (case-insensitive)", () => {
    expect(isOrchestratorSession(s({ title: "ORCHESTRATOR run" }))).toBe(true);
  });
  it("title null + skill null -> false", () => {
    expect(isOrchestratorSession(s({ title: null, active_orchestrator_skill_id: null }))).toBe(false);
  });
  it("title 'orchestra' -> false", () => {
    expect(isOrchestratorSession(s({ title: "orchestra" }))).toBe(false);
  });
  it("title 'toby poking about' -> false", () => {
    expect(isOrchestratorSession(s({ title: "toby poking about" }))).toBe(false);
  });
});

describe("skill branch -- which values count", () => {
  it.each([
    ["uuid", "0d456596-2651-4824-ac6c-4c7cf1422335"],
    ["slug", "sdr-orchestrator"],
    ["unrelated name (the id is not parsed)", "anything"],
    ["single space (truthy string)", " "],
  ])("%s -> true even with a plain title", (_, id) => {
    expect(isOrchestratorSession(s({ active_orchestrator_skill_id: id }))).toBe(true);
  });
  it.each([
    ["null", null],
    ["undefined", undefined],
    ["empty string", ""],
  ])("%s -> false with a plain title", (_, id) => {
    expect(isOrchestratorSession(s({ active_orchestrator_skill_id: id }))).toBe(false);
  });
  it("field absent entirely -> false", () => {
    const x = s();
    delete (x as { active_orchestrator_skill_id?: unknown }).active_orchestrator_skill_id;
    expect(isOrchestratorSession(x)).toBe(false);
  });
  it("only the exact field name is read: look-alike fields are ignored", () => {
    for (const k of ["orchestrator_skill_id", "skill_id", "activeOrchestratorSkillId", "active_orchestrator_skill"]) {
      expect(isOrchestratorSession(s({ [k]: "skill-x" }))).toBe(false);
    }
  });
});

describe("title branch -- case, position, word boundary", () => {
  it.each([
    "orchestrator",
    "Orchestrator",
    "ORCHESTRATOR",
    "oRcHeStRaToR",
    "orchestrator at start",
    "at the end orchestrator",
    "Run SDR orchestrator v2 (Saleout)",
    "  orchestrator  ",
    "\torchestrator\n",
  ])("%j -> true", (title) => {
    expect(isOrchestratorSession(s({ title }))).toBe(true);
  });

  it.each([
    // No word boundary: any substring match counts. Pinned, not endorsed.
    "orchestrators",
    "SDR-orchestrator-loop",
    "sdr_orchestrator",
    "myorchestratorX",
    "reorchestrator",
  ])("substring %j -> true (no word boundary)", (title) => {
    expect(isOrchestratorSession(s({ title }))).toBe(true);
  });

  it.each([
    "orchestra",
    "orch",
    "Orchestration",
    "orchestrate the run",
    "orchestr ator",
    "orche strator",
    "orchestrat0r",
    "orchestratоr", // Cyrillic o
    "",
    "   ",
    "toby poking about",
  ])("look-alike %j -> false", (title) => {
    expect(isOrchestratorSession(s({ title }))).toBe(false);
  });

  it("undefined title -> false (does not throw)", () => {
    expect(isOrchestratorSession(s({ title: undefined }))).toBe(false);
  });
});

describe("both / neither", () => {
  it("skill id and title both -> true", () => {
    expect(isOrchestratorSession(s({ active_orchestrator_skill_id: "k", title: "Run SDR orchestrator" }))).toBe(true);
  });
  it("skill id with null title -> true", () => {
    expect(isOrchestratorSession(s({ active_orchestrator_skill_id: "k", title: null }))).toBe(true);
  });
  it("neither -> false", () => {
    expect(isOrchestratorSession(s({ active_orchestrator_skill_id: "", title: "standup notes" }))).toBe(false);
  });
});

describe("pickSession() selects with the same rule", () => {
  const chat = s({ id: "chat", title: "hello there" });
  const titled = s({ id: "titled", title: "Run SDR orchestrator" });
  const skilled = s({ id: "skilled", title: "plain", active_orchestrator_skill_id: "k" });
  it("title-only orchestrator beats a newer plain chat", () => {
    expect(pickSession([chat, titled])?.id).toBe("titled");
  });
  it("skill-id session beats a newer title-only one", () => {
    expect(pickSession([titled, skilled])?.id).toBe("skilled");
  });
  it("'orchestra' title does not qualify -> newest falls through", () => {
    const fake = s({ id: "fake", title: "orchestra" });
    expect(pickSession([chat, fake])?.id).toBe("chat");
  });
});

// ── SINGLE RULE: source scan ────────────────────────────────────────────────
const SRC = join(__dirname, "..");
const files = readdirSync(SRC).filter((f) => f.endsWith(".ts"));
const lines = files.flatMap((f) =>
  readFileSync(join(SRC, f), "utf8").split("\n").map((text, i) => ({ file: f, line: i + 1, text })),
);
const code = lines.filter(({ text }) => !/^\s*(\/\/|\*|\/\*)/.test(text));
const helperLine = code.find((l) => l.file === "agents.ts" && /export function isOrchestratorSession/.test(l.text))!.line;

describe("isOrchestratorSession() is the ONLY place the rule is written", () => {
  it("the title regex exists only in the helper", () => {
    const hits = code.filter(({ text }) => /orchestrator\/i|toLowerCase\(\)\.includes\(["']orchestr|["']orchestrator["']/i.test(text));
    expect(hits.map((h) => `${h.file}:${h.line}`)).toEqual([`agents.ts:${helperLine + 1}`]);
  });

  it("directives.ts imports and calls the helper", () => {
    const d = readFileSync(join(SRC, "directives.ts"), "utf8");
    expect(d).toMatch(/import\s*\{[^}]*\bisOrchestratorSession\b[^}]*\}\s*from\s*["']\.\/agents["']/);
    expect(d).toMatch(/isOrchestratorSession\(entry\.session\)/);
  });

  it("no module decides 'is orchestrator' by reading active_orchestrator_skill_id itself", () => {
    // Allowed: the helper body, and pickSession's skill-first tiebreak (it ranks
    // within sessions the helper already accepts; it does not decide membership).
    const reads = code.filter(
      ({ file, text }) => file !== "jethatch.ts" && /active_orchestrator_skill_id/.test(text),
    );
    const offenders = reads
      .filter(({ file, line }) => !(file === "agents.ts" && (line === helperLine + 1 || /sessions\.find\(\(s\) => !!s\.active_orchestrator_skill_id\)/.test(reads.find((r) => r.line === line && r.file === file)!.text))))
      .map((r) => `${r.file}:${r.line}: ${r.text.trim()}`);
    expect(offenders).toEqual([]);
  });
});
