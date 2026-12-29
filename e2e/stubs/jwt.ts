// RS256 signing for the fake Google IdP (e2e/stubs/google-idp.ts).
//
// These are REAL keys and REAL signatures, not a hand-waved `{"aud": ...}`
// blob. The whole point of the stub is that the Worker runs its actual
// verification path against it -- JWKS fetch, key import, signature check,
// then aud/iss/exp. A stub that handed out unsigned tokens would let an
// implementation that skips verification pass every test in the suite and
// fail in production, which is exactly the hole GAP-4 flagged.
//
// One 2048-bit keypair per process, generated lazily and shared: RSA keygen
// is the slowest thing in this file by two orders of magnitude, and no test
// needs a keypair of its own. `wrongKeys()` is a SECOND keypair the stub
// signs with when a test asks for a token whose signature must not verify.

/** `@cloudflare/workers-types`' JsonWebKey has no `kid`, but a JWKS entry
 *  without one is unusable -- the Worker looks the key up by it. */
export type PublicJwk = JsonWebKey & { kid: string };

export interface KeyPairWithKid {
  kid: string;
  privateKey: CryptoKey;
  jwk: PublicJwk;
}

const ALG = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;

async function generate(kid: string): Promise<KeyPairWithKid> {
  const pair = (await crypto.subtle.generateKey(
    { ...ALG, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  return {
    kid,
    privateKey: pair.privateKey,
    jwk: { ...jwk, kid, alg: "RS256", use: "sig" } as PublicJwk,
  };
}

let good: Promise<KeyPairWithKid> | null = null;
let wrong: Promise<KeyPairWithKid> | null = null;

/** The keypair the stub's JWKS publishes. */
export function signingKeys(): Promise<KeyPairWithKid> {
  good ??= generate("stub-key-1");
  return good;
}

/** A keypair the JWKS does NOT publish, for forged-signature tokens. It
 *  claims the SAME `kid`, so the Worker picks the published key and the
 *  verify step -- not the key lookup -- is what rejects the token. */
export function wrongKeys(): Promise<KeyPairWithKid> {
  wrong ??= generate("stub-key-1");
  return wrong;
}

export function b64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlJson(value: unknown): string {
  return b64url(new TextEncoder().encode(JSON.stringify(value)));
}

/** Signs `claims` into a compact JWS. `keys` decides whether the signature
 *  verifies against the published JWKS. */
export async function signJwt(
  claims: Record<string, unknown>,
  keys: KeyPairWithKid,
): Promise<string> {
  const head = b64urlJson({ alg: "RS256", typ: "JWT", kid: keys.kid });
  const body = b64urlJson(claims);
  const input = new TextEncoder().encode(`${head}.${body}`);
  const sig = await crypto.subtle.sign(ALG.name, keys.privateKey, input);
  return `${head}.${body}.${b64url(new Uint8Array(sig))}`;
}
