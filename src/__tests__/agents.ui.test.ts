// NUDGE-UI-* for TASK-004-025 -- the "Run orchestrator" control as it is
// actually drawn, in public/agents.js.
//
// ── WHY THIS FILE EXISTS, AND WHY IT IS NOT AN E2E TEST ────────────────────
//
// The confirmation dialog is the only thing standing between a click and a
// message posted into a production orchestrator's session, and the two
// messages it can send are materially different actions: one asks a healthy
// agent to start its next cycle, the other tells a wedged one to cancel a
// running sub-agent and push a real deal to the FAILED queue.
//
// A dialog that describes the wrong one is worse than no dialog, because it
// collects consent for something that will not happen. That is a defect in a
// STRING, and it is invisible to every test on the server side -- src/nudge.ts
// can prove the right MESSAGE was chosen while the browser calmly describes
// the other action next to it. So the wording is asserted here, against the
// shipped file.
//
// ── HOW IT RUNS THE BROWSER CODE ──────────────────────────────────────────
//
// public/agents.js is a plain script in a shared global scope -- no modules,
// no exports -- so it is loaded into a node:vm context, together with app.js
// and status.js beneath it. THE REAL HELPERS COME WITH THEM: esc(), nfmt() and
// agoFromMinutes() are the shipped implementations, not stand-ins, which is
// what lets the escaping cases below mean anything.
//
// The render functions build HTML STRINGS and take no DOM, so this needs no
// jsdom. It is not a substitute for rendering the page -- see scripts/shoot25.py
// -- it is the part of it that can run on every commit.

import fs from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

/** app.js calls boot() at the end, which reads /api/me and touches #app. The
 *  stub answers a promise that never settles: boot() gets as far as its first
 *  await and stops, leaving every declaration in place and nothing else
 *  running. Nothing in this file needs the shell. */
function load(): (expr: string) => unknown {
  const ctx = vm.createContext({
    console,
    setTimeout,
    clearTimeout,
    fetch: () => new Promise(() => {}),
    document: { querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, body: {} },
    window: { addEventListener() {}, location: { pathname: "/agents", search: "" } },
  });
  for (const file of ["app.js", "status.js", "agents.js"]) {
    vm.runInContext(fs.readFileSync(new URL(`../../public/${file}`, import.meta.url), "utf8"), ctx, {
      filename: file,
    });
  }
  return (expr: string) => vm.runInContext(expr, ctx);
}

/** The page-side view of one agent's nudge block, as GET /api/agents serves
 *  it. Fields are the server's -- see AgentNudge in src/agents.ts. */
interface UiNudge {
  available: boolean;
  blocked: string | null;
  cooldown_minutes: number | null;
  variant: string;
  message: string;
  last: Record<string, unknown> | null;
  last_minutes_ago: number | null;
}

const IDLE_MSG = "Run the orchestrator.";
const STALLED_MSG =
  "Your run state has read idle CPU across 4 consecutive samples while this session " +
  "still reports activity. Work has stopped even though the session looks alive. Check " +
  "whether a sub-agent is still running past its spawn timeout. If one is, cancel it, " +
  "push that item to the failed queue rather than marking it done, and continue with " +
  "the next item.";

function nudge(over: Partial<UiNudge> = {}): UiNudge {
  return {
    available: true,
    blocked: null,
    cooldown_minutes: null,
    variant: "idle",
    message: IDLE_MSG,
    last: null,
    last_minutes_ago: null,
    ...over,
  };
}

/** A row the way paintAgents() receives it. Only the fields the nudge block
 *  reads -- agentCard() wants more, and the cases that call it say so. */
function agent(name: string, over: Partial<UiNudge> = {}) {
  return { id: `agent-${name.toLowerCase()}`, name, nudge: nudge(over) };
}

/** Runs one expression against a freshly loaded copy of the page scripts.
 *  Fresh per call because nudgeUi is module state and a leaked `confirming`
 *  would silently change what the next case renders. */
function render(expr: string, vars: Record<string, unknown> = {}): string {
  const run = load();
  for (const [k, v] of Object.entries(vars)) {
    run(`globalThis.${k} = ${JSON.stringify(v)}`);
  }
  return String(run(expr));
}

// ── The confirmation ───────────────────────────────────────────────────────

describe("NUDGE-UI: the confirmation names the action it is about to take", () => {
  const confirm = (a: unknown) => render("nudgeConfirmHtml(a)", { a });

  it("NUDGE-UI-001: the STALLED dialog describes the RECOVERY, not a plain nudge", () => {
    const html = confirm(agent("Salein", { variant: "stalled", message: STALLED_MSG }));
    expect(html).toContain("recovery instruction");
    expect(html).toMatch(/cancel it/i);
    expect(html).toMatch(/FAILED queue/i);
    expect(html).toMatch(/STALLED/);
    // AND IT SAYS WHAT IT IS NOT. A reader who believes this is the ordinary
    // nudge has agreed to the wrong thing.
    expect(html).toMatch(/not a plain nudge/i);
  });

  it("NUDGE-UI-002: the IDLE dialog does NOT describe cancelling anything", () => {
    // The mirror of 001, and the half that actually goes wrong: the recovery
    // copy is the memorable one, so it is the one that gets pasted onto both.
    // Nudging a healthy agent must not be described as clearing a wedge.
    const html = confirm(agent("Westi"));
    expect(html).toContain("plain nudge");
    // Against the DESCRIPTIVE PROSE, not the whole dialog -- the dismiss
    // button is legitimately called "Cancel", and a blanket /cancel/ here
    // would fail on it and teach the next person to loosen the assertion
    // instead of reading it.
    const prose = [...html.matchAll(/<p class="nudge-(?:lede|what)">([\s\S]*?)<\/p>/g)]
      .map((m) => m[1])
      .join(" ");
    expect(prose).not.toMatch(/cancel/i);
    expect(prose).not.toMatch(/sub-agent/i);
    // This one must not appear ANYWHERE in the idle dialog.
    expect(html).not.toMatch(/failed queue/i);
    // And it does not imply anything is wrong -- idle between cycles is the
    // normal state of a healthy SDR orchestrator.
    expect(html).toMatch(/normal state/i);
  });

  it("NUDGE-UI-003: the CONFIRM BUTTON carries the verb, never a bare 'Confirm'", () => {
    // The last thing under the pointer should still name what happens.
    const stalled = confirm(agent("Salein", { variant: "stalled", message: STALLED_MSG }));
    const idle = confirm(agent("Westi"));
    expect(stalled).toMatch(/data-nudge-send="agent-salein"[^>]*>Send the recovery instruction</);
    expect(idle).toMatch(/data-nudge-send="agent-westi"[^>]*>Send the nudge</);
    for (const html of [stalled, idle]) {
      expect(html).not.toMatch(/>\s*(Confirm|OK|Yes)\s*</);
      expect(html).toContain("data-nudge-close");
    }
  });
});

describe("NUDGE-UI: the confirmation, continued", () => {
  const confirm = (a: unknown) => render("nudgeConfirmHtml(a)", { a });

  it("NUDGE-UI-004: it QUOTES THE EXACT TEXT that will be sent", () => {
    // The admin is authorising a message they did not write and cannot edit,
    // so they get to read it first. The text is the server's -- this file
    // renders it and composes nothing.
    expect(confirm(agent("Salein", { variant: "stalled", message: STALLED_MSG }))).toContain(
      STALLED_MSG,
    );
    expect(confirm(agent("Westi"))).toContain(IDLE_MSG);
  });

  it("NUDGE-UI-005: it says this reaches production, and names the agent", () => {
    const html = confirm(agent("Saleout"));
    expect(html).toMatch(/real work against production deals/i);
    expect(html).toContain("Saleout");
    expect(html).toContain('role="dialog"');
  });

  it("NUDGE-UI-006: the two variants are told apart by MORE than their prose", () => {
    // Colour and badge, so the difference survives a reader who is skimming.
    expect(confirm(agent("Salein", { variant: "stalled" }))).toContain("nudge-badge is-stalled");
    expect(confirm(agent("Westi"))).toContain("nudge-badge is-idle");
  });

  it("NUDGE-UI-007: a hostile agent name cannot inject markup into the dialog", () => {
    // esc() is the real one from app.js, so this is the shipped escaping.
    const html = confirm({
      id: "agent-x",
      name: '<img src=x onerror="alert(1)">',
      nudge: nudge(),
    });
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
  });
});

// ── The button on the row ──────────────────────────────────────────────────

describe("NUDGE-UI: a disabled button always says why", () => {
  const block = (a: unknown) => render("nudgeBlock(a)", { a });

  it("NUDGE-UI-008: an available button is enabled and says which message it sends", () => {
    const html = block(agent("Salein", { variant: "stalled", message: STALLED_MSG }));
    expect(html).toContain('data-nudge="agent-salein"');
    expect(html).not.toContain("disabled");
    // Before the dialog is even opened: a reader scanning six rows should not
    // have to open a modal to learn that one of these buttons does something
    // different from the other five.
    expect(html).toContain("sends the recovery instruction");
  });

  it("NUDGE-UI-009: a COOLDOWN disables it and prints the reason and the number", () => {
    // Never a silent no-op. The number is the server's -- this file does not
    // know NUDGE_COOLDOWN_MINUTES and must not learn it.
    const html = block(agent("Westi", { available: false, blocked: "cooldown", cooldown_minutes: 6 }));
    expect(html).toContain("disabled");
    expect(html).toContain("Already nudged");
    expect(html).toContain("6 minutes");
  });

  it("NUDGE-UI-010: one minute left is 'minute', not '1 minutes'", () => {
    expect(
      block(agent("Westi", { available: false, blocked: "cooldown", cooldown_minutes: 1 })),
    ).toContain("1 minute<");
  });

  it("NUDGE-UI-011: the other two blocks get their OWN sentences", () => {
    // Reporting a cooldown for an agent with no orchestrator session would
    // imply a button that would otherwise work.
    const noSession = block(agent("Bry", { available: false, blocked: "no_orchestrator_session" }));
    expect(noSession).toMatch(/no loop to restart/i);
    expect(noSession).not.toMatch(/Already nudged/);
    expect(block(agent("Bry", { available: false, blocked: "unconfigured" }))).toMatch(
      /isn.t configured/i,
    );
  });

  it("NUDGE-UI-012: a row with NO nudge block at all draws nothing, and does not throw", () => {
    // An older cached payload, mid-deploy. The rest of the card still draws.
    expect(render("nudgeBlock(a)", { a: { id: "agent-x", name: "Old" } })).toBe("");
  });
});

// ── Who already poked it ───────────────────────────────────────────────────

describe("NUDGE-UI: the record on the row", () => {
  const block = (a: unknown) => render("nudgeBlock(a)", { a });
  const past = (over: Record<string, unknown> = {}) => ({
    agent_id: "agent-saleout",
    nudged_at: "2026-09-23T11:56:00.000Z",
    nudged_by: "toby@westpeak.example",
    variant: "idle",
    session_id: "session-saleout",
    ok: true,
    error: null,
    ...over,
  });

  it("NUDGE-UI-013: 'Nudged by toby@westpeak.example 4 minutes ago'", () => {
    // The line that stops the second admin repeating the first. Two admins
    // watching a stalled fleet is the ordinary case, not the exotic one.
    const html = block(agent("Saleout", { last: past(), last_minutes_ago: 4 }));
    expect(html).toContain("Nudged by");
    expect(html).toContain("toby@westpeak.example");
    expect(html).toContain("4 minutes ago");
    // AS A SENTENCE, not just as boxes. Without the separator this renders as
    // "...toby@westpeak.example 4 minutes ago plain nudge", which reads as one
    // run-on line -- the pill is only VISUALLY separated. Rendering caught it.
    expect(html).toMatch(/4 minutes ago ·/);
  });

  it("NUDGE-UI-014: it says WHICH message went, not just that one did", () => {
    // Read back from the stored variant, so a row nudged as a recovery still
    // says so after the agent has recovered and reads idle again.
    expect(
      block(agent("Saleout", { last: past({ variant: "stalled" }), last_minutes_ago: 2 })),
    ).toContain("recovery instruction");
    expect(block(agent("Saleout", { last: past(), last_minutes_ago: 2 }))).toContain("plain nudge");
  });

  it("NUDGE-UI-015: a FAILED past nudge says NOTHING WAS STARTED", () => {
    // It is not a cooldown -- the server deliberately starts none for a post
    // that delivered nothing. So the line must not read as "somebody has this
    // in hand", because nobody does.
    const html = block(
      agent("Saleout", {
        last: past({ ok: false, error: "jethatch_key_rejected" }),
        last_minutes_ago: 1,
        available: true,
      }),
    );
    expect(html).toContain("did not go through");
    expect(html).toContain("nothing was started");
    // In words, not as a code.
    expect(html).toMatch(/rejected the API key/i);
    // ...and the button is still live, because the retry is allowed at once.
    expect(html).not.toContain("disabled");
  });

  it("NUDGE-UI-016: an agent nobody has nudged draws no record line at all", () => {
    expect(block(agent("Westi"))).not.toContain("ag-nudge-last");
  });
});

// ── What the row says afterwards ───────────────────────────────────────────

describe("NUDGE-UI: reporting the outcome", () => {
  const outcome = (status: number, body: unknown, agreed: string | null = null) =>
    render(`JSON.stringify(nudgeOutcome(s, b, ${JSON.stringify(agreed)}))`, { s: status, b: body });
  const parse = (raw: string) => JSON.parse(raw) as { ok: boolean; html: string };

  it("NUDGE-UI-017: a delivered nudge names what was sent", () => {
    const r = parse(outcome(200, { ok: true, recorded: true, nudge: { variant: "stalled" } }));
    expect(r.ok).toBe(true);
    expect(r.html).toContain("recovery instruction");
  });

  it("NUDGE-UI-018: A 200 IS NOT AUTOMATICALLY A SUCCESS", () => {
    // The route answers 200 with ok:false when JetHatch refused the post -- a
    // third party being down must not make this screen look broken. The BODY
    // decides, not the status, and a page that read the status alone would
    // report a nudge that never left the building as delivered.
    const r = parse(
      outcome(200, { ok: false, nudge: { variant: "idle", error: "jethatch_rate_limited" } }),
    );
    expect(r.ok).toBe(false);
    expect(r.html).toMatch(/was not started/i);
    expect(r.html).toMatch(/rate-limiting/i);
    // And it says the failure bought no cooldown, so the reader knows to retry.
    expect(r.html).toMatch(/did not start a cooldown/i);
  });

  it("NUDGE-UI-019: a 429 names WHO already did it, and says nothing was sent", () => {
    const r = parse(
      outcome(429, {
        error: "nudge_cooldown",
        cooldown_minutes: 7,
        last: { nudged_by: "pam@westpeak.example" },
        last_minutes_ago: 3,
      }),
    );
    expect(r.ok).toBe(false);
    expect(r.html).toContain("pam@westpeak.example");
    expect(r.html).toContain("3 minutes ago");
    expect(r.html).toMatch(/Nothing was sent/i);
    expect(r.html).toContain("7 minutes");
  });
});

describe("NUDGE-UI: reporting the outcome, continued", () => {
  const outcome = (status: number, body: unknown, agreed: string | null = null) =>
    render(`JSON.stringify(nudgeOutcome(s, b, ${JSON.stringify(agreed)}))`, { s: status, b: body });
  const parse = (raw: string) => JSON.parse(raw) as { ok: boolean; html: string };

  it("NUDGE-UI-020: THE SUBSTITUTION IS REPORTED, not rendered as a clean success", () => {
    // The page previewed one action; the server re-derived from fresher state
    // and sent the other. Rare, and exactly the case the confirmation exists
    // to protect -- so the admin is told their consent was for the other one.
    const r = parse(
      outcome(200, { ok: true, recorded: true, nudge: { variant: "stalled" } }, "idle"),
    );
    expect(r.ok).toBe(true);
    expect(r.html).toContain("recovery instruction");
    expect(r.html).toContain("plain nudge");
    expect(r.html).toMatch(/state changed between the confirmation and\s+the send/);
  });

  it("NUDGE-UI-021: a matching variant says nothing about substitution", () => {
    const r = parse(outcome(200, { ok: true, recorded: true, nudge: { variant: "idle" } }, "idle"));
    expect(r.html).not.toMatch(/changed between/);
  });

  it("NUDGE-UI-022: DELIVERED BUT NOT LOGGED warns that no cooldown is holding", () => {
    // The message went. The ledger write did not, so nothing stops the same
    // instruction being sent again a second later -- which for the recovery
    // message means failing an item twice.
    const r = parse(outcome(200, { ok: true, recorded: false, nudge: { variant: "stalled" } }));
    expect(r.ok).toBe(true);
    expect(r.html).toMatch(/no cooldown is holding/i);
    expect(r.html).toMatch(/not to send it twice/i);
  });

  it("NUDGE-UI-023: the route's own refusals are sentences, and say nothing was sent", () => {
    for (const [status, error, want] of [
      [403, "admin_required", /administrator/i],
      [404, "agent_unknown", /Refresh the page/i],
      [409, "no_orchestrator_session", /no orchestrator session/i],
      [503, "nudge_unavailable", /database/i],
    ] as const) {
      const r = parse(outcome(status, { error }));
      expect(r.ok, `${status} must not read as a success`).toBe(false);
      expect(r.html).toMatch(want);
      expect(r.html).toMatch(/Nothing was sent/i);
    }
  });

  it("NUDGE-UI-024: an UNRECOGNISED code is shown as itself, never as a guess", () => {
    // The rule AGENT_STATES follows. A code this build has never seen is data
    // the reader can quote at somebody, not something to invent a story about.
    const r = parse(outcome(200, { ok: false, nudge: { variant: "idle", error: "jethatch_418" } }));
    expect(r.html).toContain("jethatch_418");
  });
});

// ── Surviving the poll ─────────────────────────────────────────────────────
//
// The list re-renders from innerHTML every 30 seconds. Everything below is
// about that timer not taking the page out from under whoever is using it.

describe("NUDGE-UI: the 30-second repaint", () => {
  it("NUDGE-UI-025: a poll that lands while the dialog is OPEN is held, not applied", () => {
    // Repainting underneath an open confirmation would replace the row being
    // confirmed -- with the pointer already moving -- and leave the dialog
    // quoting a message from a snapshot no longer on screen. paintAgents()
    // returns before it touches the DOM, which is also why this can be
    // asserted with no DOM at all.
    const run = load();
    run(`nudgeUi.confirming = "agent-salein"`);
    run(`globalThis.body = { agents: [], cached: false }`);
    expect(() => run("paintAgents(body)")).not.toThrow();
    expect(run("nudgeUi.deferred === body")).toBe(true);
    // ...and it is applied on close rather than dropped, so the reader sees
    // current data the moment the dialog goes away.
    expect(run("String(closeNudgeConfirm)")).toContain("paintAgents(body)");
  });

  it("NUDGE-UI-026: an outcome SURVIVES the repaint that follows it", () => {
    // Held in nudgeUi.results rather than in the DOM. A success banner erased
    // by the next poll, seconds after the click, reads as the click having
    // done nothing.
    const run = load();
    run(`globalThis.a = ${JSON.stringify(agent("Westi"))}`);
    run(`nudgeUi.results.set("agent-westi", { ok: true, html: "Sent the plain nudge." })`);
    const html = String(run("nudgeBlock(a)"));
    expect(html).toContain("Sent the plain nudge.");
    expect(html).toContain("ag-nudge-result is-ok");
  });

  it("NUDGE-UI-027: a nudge IN FLIGHT disables its own button and says so", () => {
    // Not a spinner elsewhere on the page: the control the admin just pressed
    // has to stop being pressable, or an impatient second click sends a second
    // instruction before the first has been recorded.
    const run = load();
    run(`globalThis.a = ${JSON.stringify(agent("Westi"))}`);
    run(`nudgeUi.busy = "agent-westi"`);
    const html = String(run("nudgeBlock(a)"));
    expect(html).toContain("disabled");
    expect(html).toMatch(/Sending/);
  });
});

// ── On the card ────────────────────────────────────────────────────────────

describe("NUDGE-UI: the control reaches the row it belongs to", () => {
  /** A full agent row, as agentCard() wants it. */
  const card = (over: Partial<UiNudge>, runOver: Record<string, unknown> = {}) => {
    const a = {
      ...agent("Salein", over),
      status: "running",
      state: "ok",
      signals: { burning: false },
      uptime_minutes: 168_480,
      cores: 4,
      memory: 16,
      error_message: null,
      last_error_minutes: null,
      idle_minutes: 2,
      idle_from: "session",
      session: null,
      session_error: null,
      note: null,
      run: { state: "stalled", reason: null, zero_streak: 4, stall_samples: 3, cpu_usage: 0, sampled_minutes_ago: 0, ...runOver },
    };
    return render("agentCard(a)", { a });
  };

  it("NUDGE-UI-028: the stalled row carries the button, under the evidence", () => {
    const html = card({ variant: "stalled", message: STALLED_MSG });
    expect(html).toContain('data-nudge="agent-salein"');
    // BELOW the run-state strip: the evidence is what the decision is made on,
    // and a button above the CPU reading invites a click before it is read.
    expect(html.indexOf("ag-run-cpu")).toBeLessThan(html.indexOf("btn-nudge"));
    expect(html).toContain("sends the recovery instruction");
  });

  it("NUDGE-UI-029: it is the LAST thing on the card, after the session panel", () => {
    const html = card({});
    expect(html.indexOf("ag-session")).toBeLessThan(html.indexOf("ag-nudge"));
  });
});

describe("NUDGE-UI: the same event is not reported twice", () => {
  const past = {
    agent_id: "agent-bry",
    nudged_at: "2026-09-23T11:59:00.000Z",
    nudged_by: "toby@westpeak.example",
    variant: "idle",
    session_id: "session-bry",
    ok: false,
    error: "jethatch_key_rejected",
  };

  it("NUDGE-UI-030: the record line STANDS DOWN while this browser shows the outcome", () => {
    // Rendering found this: after your own nudge was refused, the row spelled
    // out the whole error sentence twice -- once as "toby@ tried just now and
    // it did not go through -- <reason>", and again in the banner right below
    // it. They are the same event. The banner is the more specific of the two.
    const run = load();
    run(`globalThis.a = ${JSON.stringify(agent("Bry", { last: past, last_minutes_ago: 1 }))}`);
    const before = String(run("nudgeBlock(a)"));
    expect(before).toContain("ag-nudge-last");

    run(`nudgeUi.results.set("agent-bry", { ok: false, html: "The post was refused." })`);
    const after = String(run("nudgeBlock(a)"));
    expect(after).not.toContain("ag-nudge-last");
    expect(after).toContain("The post was refused.");
  });

  it("NUDGE-UI-031: ANOTHER admin's browser still sees the line -- it has no banner", () => {
    // The case the record exists for. Only the browser that acted holds a
    // result, so only that one stands the line down.
    const run = load();
    run(`globalThis.a = ${JSON.stringify(agent("Bry", { last: past, last_minutes_ago: 1 }))}`);
    run(`nudgeUi.results.set("agent-salein", { ok: true, html: "Sent." })`);
    expect(String(run("nudgeBlock(a)"))).toContain("ag-nudge-last");
  });

  it("NUDGE-UI-032: the refusal banner does not say 'JetHatch' twice", () => {
    // "JetHatch refused it -- JetHatch rejected the API key for writing".
    // The error sentences already name who refused.
    const raw = render(
      `JSON.stringify(nudgeOutcome(200, { ok: false, nudge: { variant: "idle", error: "jethatch_key_rejected" } }, null))`,
    );
    const html = (JSON.parse(raw) as { html: string }).html;
    expect(html.match(/JetHatch/g)?.length).toBe(1);
    expect(html).toMatch(/was refused/i);
  });
});

describe("BOOT-UI: boot() waits for the deferred screen scripts", () => {
  /** app.js is the FIRST of six deferred scripts; deals.js is the last. On a
   *  cold edge cache /api/me has answered before deals.js ran, and route()
   *  threw `viewDeals is not defined`. Deferred scripts are guaranteed to have
   *  executed before DOMContentLoaded, so boot() must not start before it. */
  function loadWhileParsing() {
    const listeners: Record<string, () => void> = {};
    let fetches = 0;
    const ctx = vm.createContext({
      console,
      setTimeout,
      clearTimeout,
      fetch: () => {
        fetches += 1;
        return new Promise(() => {});
      },
      document: {
        readyState: "loading",
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener: (name: string, fn: () => void) => {
          listeners[name] = fn;
        },
        body: {},
      },
      window: { addEventListener() {}, location: { pathname: "/deals", search: "" } },
    });
    vm.runInContext(fs.readFileSync(new URL("../../public/app.js", import.meta.url), "utf8"), ctx, {
      filename: "app.js",
    });
    return { listeners, fetches: () => fetches };
  }

  it("BOOT-UI-001: while the document is still loading, boot() is NOT invoked; it runs on DOMContentLoaded", () => {
    const page = loadWhileParsing();
    // app.js has run to the end and nothing has hit the network yet.
    expect(page.fetches()).toBe(0);
    expect(typeof page.listeners.DOMContentLoaded).toBe("function");
    page.listeners.DOMContentLoaded();
    expect(page.fetches()).toBe(1);
  });
});
