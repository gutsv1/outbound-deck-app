// AID-U-066: the seed and demo knowledge bases do not contradict the reply
// guard. A draft that repeats an entry a prospect may be told (pricing,
// offer, faq, objections) must pass the REAL guard, called as the draft
// callback calls it: workspace, lead, agent and reply id only, no deal.
// `tone` and `do_not_say` entries are instructions to the agent, never quoted.

import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness, type Harness } from "./helpers/harness";
import { stubGuardUpstreams } from "./helpers/guardstub";
import { evaluateDraft } from "../replyguard";
// @ts-expect-error plain .mjs seed data, no types
import { KB } from "../../scripts/aidseed/kb.mjs";
// @ts-expect-error plain .mjs seed data, no types
import { DEMO_KB } from "../../scripts/aidseed/demo-kb.mjs";
// @ts-expect-error plain .mjs seed data, no types
import { DEMO_AGENT_DRAFTS } from "../../scripts/aidseed/demo-drafts.mjs";

interface Entry { title: string; category: string; scope: string; content: string; active: number }
const QUOTED = ["pricing", "offer", "faq", "objections"];
const WORKSPACES = ["westpeak", "pelicaniq", "inlume"];
const INBOUND = "Thanks for reaching out. What does it cost per month?";

const open: Harness[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const h of open.splice(0)) await h.dispose();
});

async function guard(h: Harness, workspace: string, text: string) {
  const fields = { workspace, lead_email: "maya@example.com", agent: "ai-draft", reply_to_uuid: "em-1" };
  return evaluateDraft(h.env, fields, INBOUND, text);
}

describe("AI reply drafts: seed knowledge bases against the reply guard", () => {
  it("AID-U-066 a draft repeating any quotable seed or demo entry is allowed, and so is every demo agent answer", async () => {
    const h = await createHarness(true, true);
    open.push(h);
    stubGuardUpstreams({ open: [new Date(Date.now() + 26 * 3600_000).toISOString()] });
    const refused: string[] = [];
    for (const [set, entries] of [["seed", KB], ["demo", DEMO_KB]] as [string, Entry[]][]) {
      for (const e of entries.filter((x) => x.active && QUOTED.includes(x.category))) {
        for (const ws of e.scope === "all" ? WORKSPACES : [e.scope]) {
          const r = await guard(h, ws, `Hi Maya,\n\nThanks for the reply. ${e.content}\n\nBest,\nSam`);
          if (!r.allow) refused.push(`${set} / ${e.title} / ${ws}: ${r.action}`);
        }
      }
    }
    for (const rule of DEMO_AGENT_DRAFTS.rules as { text: string; again?: string }[]) {
      for (const text of [rule.text, rule.again].filter((t): t is string => !!t)) {
        const r = await guard(h, "westpeak", text.replace("{first}", "Maya"));
        if (!r.allow) refused.push(`demo agent / ${text.slice(0, 50)}: ${r.action}`);
      }
    }
    expect(refused).toEqual([]);
    // The one demo answer that is MEANT to be refused still is.
    expect((await guard(h, "westpeak", DEMO_AGENT_DRAFTS.refused.replace("{first}", "Maya"))).allow).toBe(false);
  });
});
