// Opaque token generation + hashing. Ported from
// salescanyon-dataweb/src/crypto.ts -- copied, not imported: separate repos,
// no shared package.
//
// Tokens are 256 bits of CSPRNG entropy, URL-safe base64. We persist only the
// SHA-256 hash, so a DB compromise cannot replay a live session or an invite
// link. PASSWORD HASHING IS DELIBERATELY NOT PORTED: Outbound Deck has no
// passwords at all -- Google SSO is the only way in (§4.10).

export function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return base64url(bytes);
}

export async function sha256Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function base64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** ISO-8601 Zulu, `ms` milliseconds from now. Every timestamp Outbound Deck
 *  stores is produced this way, so expiry comparisons are plain string
 *  comparisons against `new Date().toISOString()`. */
export function isoIn(ms: number): string {
  return new Date(Date.now() + ms).toISOString();
}

/** Constant-time string compare. Length is NOT secret here (both operands are
 *  fixed-width hex digests or fixed-prefix bearer headers), so an early length
 *  return is acceptable and avoids comparing against a truncated buffer. */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}
