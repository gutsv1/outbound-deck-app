// SHELL-NOSTORE-* for fix round 7e (F125): the SPA shell is served
// `Cache-Control: no-store` -- "/" and every deep link answered with
// index.html -- so Back after Sign out cannot paint a signed-in screen from
// cache. JS and CSS keep the Workers Assets headers untouched.

import { describe, expect, it } from "vitest";
import worker from "../index";
import type { Env } from "../types";

const REVALIDATE = "public, max-age=0, must-revalidate";

/** Workers Assets as the Worker sees it: real files with their own headers,
 *  404 for anything else, 304 when the browser revalidates an old copy. */
const ASSETS = {
  fetch: async (input: Request | string) => {
    const req = typeof input === "string" ? new Request(input) : input;
    const path = new URL(req.url).pathname;
    if (path === "/" && req.headers.get("If-None-Match") === "\"shell-v1\"") {
      return new Response(null, { status: 304, headers: { ETag: "\"shell-v1\"", "Cache-Control": REVALIDATE } });
    }
    const files: Record<string, string> = {
      "/": "text/html; charset=utf-8",
      "/app.js": "application/javascript",
      "/app.css": "text/css",
    };
    const type = files[path];
    if (!type) return new Response("not found", { status: 404 });
    return new Response(path === "/" ? "<!doctype html>" : "x", {
      headers: { "Content-Type": type, "Cache-Control": REVALIDATE, ETag: "\"shell-v1\"" },
    });
  },
};

const env = { ASSETS, APP_BASE_URL: "https://outbound-deck.test" } as unknown as Env;
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const nav = { Accept: "text/html,application/xhtml+xml,*/*;q=0.8" };
const get = (path: string, headers: Record<string, string> = {}) =>
  worker.fetch(new Request(`https://outbound-deck.test${path}`, { headers }), env, ctx);

describe("SHELL-NOSTORE: the SPA shell is never cached (F125)", () => {
  it.each(["/", "/sla?days=7&tab=breaching", "/conversations", "/audit", "/deals/42"])(
    "SHELL-NOSTORE-001: GET %s (navigation) -> index.html with Cache-Control: no-store",
    async (path) => {
      const res = await get(path, nav);
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toContain("text/html");
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(await res.text()).toBe("<!doctype html>");
    },
  );

  it.each(["/app.js", "/app.css"])("SHELL-NOSTORE-002: %s keeps its asset Cache-Control", async (path) => {
    const res = await get(path, { Accept: "*/*" });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe(REVALIDATE);
    expect(res.headers.get("ETag")).toBe("\"shell-v1\"");
  });

  it("SHELL-NOSTORE-003: a missing non-HTML asset still 404s as itself, headers untouched", async () => {
    const res = await get("/missing.png", { Accept: "image/*" });
    expect(res.status).toBe(404);
    expect(res.headers.get("Cache-Control")).toBeNull();
  });

  it("SHELL-NOSTORE-004: a navigation revalidating a pre-fix cached shell (304) is told no-store", async () => {
    const res = await get("/", { ...nav, "If-None-Match": "\"shell-v1\"" });
    expect(res.status).toBe(304);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });
});
