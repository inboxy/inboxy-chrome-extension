// PKCE (RFC 7636) helpers — extension side. The server has its own matching
// implementation.
//
// Both ends must agree on the encoding (RFC 7636 §4.1: base64url-no-pad).

export interface PkcePair {
  verifier: string;
  challenge: string;
}

/** Generates a random URL-safe verifier (43 chars, ~256 bits of entropy) and
 *  its SHA-256 / base64url challenge. */
export async function newPkcePair(): Promise<PkcePair> {
  const verifierBytes = new Uint8Array(32);
  crypto.getRandomValues(verifierBytes);
  const verifier = b64url(verifierBytes);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  const challenge = b64url(new Uint8Array(digest));
  return { verifier, challenge };
}

/** Random URL-safe string for the OAuth `state` param. ~192 bits. */
export function newState(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return b64url(bytes);
}

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
