// DPoP (RFC 9449) client. Lives in the service worker only — the private
// CryptoKey handle never leaves this context.
//
// Keypair shape: ECDSA P-256, non-extractable, sign-only. Generated once on
// install and held via an indexed-DB / chrome.storage handle. Chrome can
// serialise non-extractable CryptoKeys through structured clone into
// chrome.storage.local on Manifest V3 (since Chrome 113); Firefox supports
// the same. We round-trip the *handle*; the key material itself stays in
// the browser's keystore.

export interface DpopKeypair {
  publicKey: CryptoKey;
  privateKey: CryptoKey;
}

/** Generate a fresh non-extractable ECDSA P-256 keypair. The private key
 *  cannot be exported; only the public half can be exported as JWK for
 *  registration via `/extensions/token/bind`. */
export async function generateDpopKeypair(): Promise<DpopKeypair> {
  const kp = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    false, // non-extractable
    ["sign", "verify"],
  )) as CryptoKeyPair;
  return { publicKey: kp.publicKey, privateKey: kp.privateKey };
}

/** Export the *public* JWK. Throws if called with the private key. */
export async function exportPublicJwk(publicKey: CryptoKey): Promise<JsonWebKey> {
  const jwk = await crypto.subtle.exportKey("jwk", publicKey);
  // Strip extraneous fields the spec doesn't need on the wire. WebCrypto
  // guarantees these four for an EC P-256 public export; we cast through
  // `unknown` to keep exactOptionalPropertyTypes happy without lying about
  // optionality on the public surface.
  return {
    kty: jwk.kty as string,
    crv: jwk.crv as string,
    x: jwk.x as string,
    y: jwk.y as string,
  };
}

/**
 * Sign a DPoP proof JWT bound to the request. Header includes the public
 * JWK so the server can compute the RFC 7638 thumbprint and match it
 * against the stored value on the api_keys row.
 *
 * `url` is the request URL with query string and fragment **stripped** —
 * RFC 9449 §4.2 (htu).
 */
export async function signDpopProof(
  privateKey: CryptoKey,
  publicJwk: JsonWebKey,
  method: string,
  url: string,
): Promise<string> {
  const cleanUrl = stripUrl(url);
  const header = { typ: "dpop+jwt", alg: "ES256", jwk: publicJwk };
  const payload = {
    htm: method.toUpperCase(),
    htu: cleanUrl,
    iat: Math.floor(Date.now() / 1000),
    jti: randomJti(),
  };
  const signingInput = `${b64urlJson(header)}.${b64urlJson(payload)}`;
  const sig = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    privateKey,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${b64urlBytes(new Uint8Array(sig))}`;
}

function stripUrl(raw: string): string {
  const u = new URL(raw);
  return `${u.protocol}//${u.host}${u.pathname}`;
}

function randomJti(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return b64urlBytes(bytes);
}

function b64urlJson(obj: unknown): string {
  return b64urlBytes(new TextEncoder().encode(JSON.stringify(obj)));
}

function b64urlBytes(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
