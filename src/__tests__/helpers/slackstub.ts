// Slack incoming-webhook stub for the mailbox-health alert suites
//. Routed BY ORIGIN on globalThis.fetch: any URL under
// https://hooks.slack.* is recorded and answered by `reply`; everything else
// falls through to the real fetch, so Miniflare's own proxy is untouched.
// No test ever reaches real Slack.

import { vi } from "vitest";

/** The mailbox-health webhook used by the suites. "s3cr3t" is the marker the
 *  leak tests search logs and D1 for. */
export const MH_HOOK = "https://hooks.slack.test/services/T0MH/B0MH/s3cr3t-mh-hook";
export const SECRET_MARK = "s3cr3t";

export interface SlackPost { url: string; method: string; text: string }
/** A Response, an Error to throw (network/timeout), or a pending Response. */
export type SlackReply = Response | Error | Promise<Response>;

export function slackTimeout(): Error {
  return Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
}

/** Install the stub. `reply(n)` answers the n-th post (1-based). */
export function stubSlack(reply: (n: number) => SlackReply = () => new Response("ok")): SlackPost[] {
  const posts: SlackPost[] = [];
  const real = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith("https://hooks.slack.")) return real(input as RequestInfo, init);
    let text = "";
    try {
      text = String((JSON.parse(String(init?.body ?? "{}")) as { text?: unknown }).text ?? "");
    } catch {
      text = "<unparseable>";
    }
    posts.push({ url, method: init?.method ?? "GET", text });
    const r = reply(posts.length);
    if (r instanceof Error) throw r;
    return r;
  });
  return posts;
}

/** Every console.log/warn/error argument, joined, for leak assertions. */
export function captureConsole(): string[] {
  const lines: string[] = [];
  for (const m of ["log", "warn", "error"] as const) {
    vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });
  }
  return lines;
}
