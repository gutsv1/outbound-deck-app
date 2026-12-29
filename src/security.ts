/* Response hardening (fix round 5b-2, F93). Every response the router gives
 * -- API JSON, assets, redirects, the sign-in card, the JSON 500 -- leaves
 * index.ts's fetch() through securityHeaders().
 *
 * Its own module ON PURPOSE: workerd treats every named export of the main
 * module (index.ts) as an entrypoint, so exporting the policy string from
 * there stops the Worker from starting ("not of type 'function or
 * ExportedHandler'"). index.ts must keep exporting only its default handler.
 */

/** F93: the CSP for every HTML answer (the SPA shell, /signin, the invite
 *  card). It matches what public/ needs TODAY: scripts are same-origin files
 *  only (no inline script or handler anywhere), Google Fonts' stylesheet and
 *  font files, and fetch/audio from this origin. 'unsafe-inline' stays on
 *  style-src because the screens set bar widths with style="" attributes
 *  (sla.js, deals.js, agents.js, app.js skeletons); moving those to classes or
 *  CSSOM is the tightening step, then drop it (spec.md section 20). */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data:",
  "media-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

/** F93: nosniff on every response (API JSON, assets, redirects); the CSP on
 *  HTML only. A 304 has no Content-Type, so it is judged by Accept, as in
 *  shellNoStore(). Responses from env.ASSETS have immutable headers: copy. */
export function securityHeaders(request: Request, res: Response): Response {
  const out = new Response(res.body, res);
  out.headers.set("X-Content-Type-Options", "nosniff");
  const html = res.status === 304
    ? (request.headers.get("Accept") ?? "").includes("text/html")
    : (res.headers.get("Content-Type") ?? "").startsWith("text/html");
  if (html) out.headers.set("Content-Security-Policy", CONTENT_SECURITY_POLICY);
  return out;
}
