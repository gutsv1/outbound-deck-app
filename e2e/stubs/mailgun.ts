// Mailgun sink (spec 12, plan R-9). Nothing in CI holds a Mailgun credential:
// the Worker points MAILGUN_API_BASE at this handler and runs its REAL send
// path against it -- Basic auth, form encoding, status handling and all.
//
// Like the fake IdP it is deliberately capable of saying no. `failNext` and
// `failAlways` mint the 4xx and 5xx answers §4.8 cares about, which is how the
// lockout fix (AUTH GAP-1, INVITE-U-012) is exercised without taking a real
// provider down.
//
// Usable two ways: as a `fetch` handler installed over `globalThis.fetch` in
// the unit tests, or wrapped in an HTTP server for the browser E2Es.

/** Where the sink pretends to live. Not mailgun.net, so a request that escaped
 *  the stub is obvious in a trace rather than silently reaching the internet. */
export const MAILGUN_STUB_ORIGIN = "https://api.mailgun.stub.test";

export interface SentMessage {
  from: string;
  to: string;
  subject: string;
  text: string;
  html: string;
  /** The domain out of the request PATH, and the key out of the Basic header:
   *  what the Worker actually addressed, not what it meant to (INVITE-U-015). */
  domain: string;
  apiKey: string | null;
}

export interface MailgunSink {
  readonly apiBase: string;
  /** Every message the sink accepted, in order. */
  readonly messages: SentMessage[];
  /** The last message, or undefined. */
  last(): SentMessage | undefined;
  /** The first URL in the last message's text body -- the invite link. */
  lastLink(): string | null;
  /** Answer `status` ONCE, then behave normally. */
  failNext(status: number, body?: string): void;
  /** Answer `status` until `recover()`. A Mailgun outage, not a blip. */
  failAlways(status: number, body?: string): void;
  recover(): void;
  fetch(request: Request): Promise<Response>;
}

export function createMailgunSink(opts: { domain: string; apiKey: string }): MailgunSink {
  const messages: SentMessage[] = [];
  let nextFailure: { status: number; body: string } | null = null;
  let standingFailure: { status: number; body: string } | null = null;

  const refuse = (status: number, body: string): Response =>
    new Response(body, { status, headers: { "Content-Type": "application/json" } });

  return {
    apiBase: MAILGUN_STUB_ORIGIN,
    messages,
    last: () => messages[messages.length - 1],
    lastLink: () => {
      const m = messages[messages.length - 1];
      return m === undefined ? null : (m.text.match(/https?:\/\/\S+/)?.[0] ?? null);
    },
    failNext: (status, body = '{"message":"stub failure"}') => {
      nextFailure = { status, body };
    },
    failAlways: (status, body = '{"message":"stub outage"}') => {
      standingFailure = { status, body };
    },
    recover: () => {
      standingFailure = null;
      nextFailure = null;
    },

    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      const match = url.pathname.match(/^\/v3\/([^/]+)\/messages$/);
      if (!match || request.method !== "POST") {
        return refuse(404, '{"message":"Not Found"}');
      }

      // Authenticated BEFORE the failure switches: a stub that accepted a bad
      // credential would hide a Worker that stopped sending one.
      const auth = request.headers.get("Authorization");
      const expected = `Basic ${btoa(`api:${opts.apiKey}`)}`;
      if (auth !== expected) return refuse(401, '{"message":"Forbidden"}');
      if (decodeURIComponent(match[1]) !== opts.domain) {
        return refuse(404, '{"message":"Domain not found"}');
      }

      const failure = nextFailure ?? standingFailure;
      if (failure !== null) {
        nextFailure = null;
        // The message is NOT recorded: a refused send delivered nothing.
        return refuse(failure.status, failure.body);
      }

      const form = new URLSearchParams(await request.text());
      messages.push({
        from: form.get("from") ?? "",
        to: form.get("to") ?? "",
        subject: form.get("subject") ?? "",
        text: form.get("text") ?? "",
        html: form.get("html") ?? "",
        domain: decodeURIComponent(match[1]),
        apiKey: auth === null ? null : atob(auth.slice("Basic ".length)).slice("api:".length),
      });
      return new Response(JSON.stringify({ id: `<stub-${messages.length}@stub.test>`, message: "Queued" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  };
}
