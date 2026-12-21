// OAuth 2.1 + PKCE install flow. Triggered from the popup's "Connect" button.
//
// Sequence:
//   1. Generate PKCE verifier+challenge + opaque state.
//   2. chrome.identity.launchWebAuthFlow → https://inboxy.net/extensions/authorize
//   3. Parse code+state from the redirect, verify state matches.
//   4. POST https://api.inboxy.net/extensions/token with code+verifier.
//   5. Generate non-extractable ECDSA P-256 keypair via WebCrypto.
//   6. Export public JWK + POST /extensions/token/bind.
//   7. Persist token + keypair handle to chrome.storage.local.
//
// All steps run in the service worker. The popup only initiates and
// receives a success/error message.
//
// Safari has no identity API. There, step 2 opens the authorize page in a
// normal tab with redirect_uri=https://inboxy.net/extensions/callback, the
// PKCE verifier + state wait in storage.session, and the service worker's
// tabs.onUpdated listener calls finishTabInstallFlow when the tab lands on
// the callback — steps 3–7 are shared.

import {
  EXTENSION_CLIENT_ID,
  EXTENSION_TAB_CALLBACK_PATH,
} from "../lib/connect-constants.js";
import { generateDpopKeypair, exportPublicJwk } from "../lib/dpop.js";
import { newPkcePair, newState } from "../lib/pkce.js";
import {
  setKeypair,
  clearPendingTabAuth,
  getPendingTabAuth,
  setPendingTabAuth,
  setToken,
} from "../lib/storage.js";
import { API_ORIGIN, WEB_ORIGIN } from "../lib/api.js";

export class InstallError extends Error {
  constructor(public code: string, message: string) {
    super(message);
    this.name = "InstallError";
  }
}

/** "connected" when the flow finished in this call (launchWebAuthFlow);
 *  "pending" when it continues in a tab and finishTabInstallFlow will
 *  complete it (Safari). */
export async function runInstallFlow(): Promise<"connected" | "pending"> {
  if (!hasWebAuthFlow()) {
    await startTabInstallFlow();
    return "pending";
  }
  // The sign-in inside the auth window can take minutes (magic-link email
  // round-trip). MV3 kills an idle service worker after ~30 s, and a
  // pending launchWebAuthFlow callback alone doesn't reset the idle timer
  // — poke a trivial extension API on an interval so this worker survives
  // to receive the redirect.
  const keepalive = setInterval(() => void chrome.runtime.getPlatformInfo(), 20_000);
  try {
    await runInstallFlowInner();
  } finally {
    clearInterval(keepalive);
  }
  return "connected";
}

function hasWebAuthFlow(): boolean {
  return typeof chrome.identity?.launchWebAuthFlow === "function";
}

export const TAB_CALLBACK_URL = new URL(EXTENSION_TAB_CALLBACK_PATH, WEB_ORIGIN).toString();

/** True when `url` is the tab-flow callback page (any query). Exact origin
 *  + path, so a look-alike path or host never triggers a redemption. */
export function isTabCallbackUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}` === TAB_CALLBACK_URL;
  } catch {
    return false;
  }
}

async function runInstallFlowInner(): Promise<void> {
  // chrome.identity.getRedirectURL() returns
  //   https://<extension-id>.chromiumapp.org/
  // on Chromium and
  //   https://<hash>.extensions.allizom.org/
  // on Firefox, where <hash> is derived from the pinned add-on ID
  // (extension@inboxy.net) — NOT the moz-extension:// install UUID. Both
  // forms are parsed by isAllowedExtensionRedirect server-side against
  // EXTENSION_ALLOWED_IDS (operator-configured); the Firefox allowlist
  // entry must therefore be the allizom URL/hash, which you can read by
  // running browser.identity.getRedirectURL() in the add-on's console.
  const redirectUri = chrome.identity.getRedirectURL("auth-receiver");

  const { verifier, challenge } = await newPkcePair();
  const state = newState();
  const callback = await launchWebAuthFlow(authorizeUrlFor(redirectUri, state, challenge));
  await completeFromCallback(callback, { state, verifier, redirectUri });
}

async function startTabInstallFlow(): Promise<void> {
  const { verifier, challenge } = await newPkcePair();
  const state = newState();
  // A second Connect click replaces the first attempt; the older tab's
  // callback then fails the state check.
  await setPendingTabAuth({ state, verifier, redirect_uri: TAB_CALLBACK_URL, at: Date.now() });
  await chrome.tabs.create({ url: authorizeUrlFor(TAB_CALLBACK_URL, state, challenge) });
}

/** How long a tab-based attempt stays redeemable. The code itself lives
 *  EXTENSION_CODE_TTL_SECONDS once issued; this bounds the sign-in before
 *  consent (magic link, passkey step-up). */
const TAB_FLOW_MAX_AGE_MS = 30 * 60 * 1000;

/** Completes a tab-based connect from the callback URL the service worker
 *  saw. Returns false when the URL doesn't belong to the pending attempt
 *  (no attempt, a stale tab from an earlier one, a reload after success),
 *  leaving any current attempt untouched. The attempt is cleared before
 *  the code is redeemed, so each one is tried at most once. */
export async function finishTabInstallFlow(callbackUrl: string): Promise<boolean> {
  const pending = await getPendingTabAuth();
  if (!pending) return false;
  if (new URL(callbackUrl).searchParams.get("state") !== pending.state) return false;
  await clearPendingTabAuth();
  if (Date.now() - pending.at > TAB_FLOW_MAX_AGE_MS) {
    throw new InstallError("expired", "The connect attempt timed out. Please try again.");
  }
  await completeFromCallback(callbackUrl, {
    state: pending.state,
    verifier: pending.verifier,
    redirectUri: pending.redirect_uri,
  });
  return true;
}

function authorizeUrlFor(redirectUri: string, state: string, challenge: string): string {
  const deviceLabel = inferDeviceLabel();
  const authorizeUrl = new URL("/extensions/authorize", WEB_ORIGIN);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", EXTENSION_CLIENT_ID);
  authorizeUrl.searchParams.set("redirect_uri", redirectUri);
  authorizeUrl.searchParams.set("state", state);
  authorizeUrl.searchParams.set("code_challenge", challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  if (deviceLabel) authorizeUrl.searchParams.set("device_label", deviceLabel);
  return authorizeUrl.toString();
}

async function completeFromCallback(
  callback: string,
  expected: { state: string; verifier: string; redirectUri: string },
): Promise<void> {
  const { state, verifier, redirectUri } = expected;
  const callbackUrl = new URL(callback);
  const returnedState = callbackUrl.searchParams.get("state");
  const code = callbackUrl.searchParams.get("code");
  const err = callbackUrl.searchParams.get("error");
  if (err) throw new InstallError(err, `Authorization failed: ${err}`);
  if (!code) throw new InstallError("no_code", "Authorization returned no code.");
  if (returnedState !== state) {
    throw new InstallError("state_mismatch", "OAuth state mismatch.");
  }

  // 4. Exchange code for ie_ token.
  const tokenRes = await fetch(`${API_ORIGIN}/extensions/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: EXTENSION_CLIENT_ID,
      redirect_uri: redirectUri,
    }).toString(),
  });
  const tokenJson = (await tokenRes.json().catch(() => null)) as
    | { access_token?: string; error?: string; message?: string }
    | null;
  if (!tokenRes.ok || !tokenJson?.access_token) {
    throw new InstallError(
      tokenJson?.error ?? `http_${tokenRes.status}`,
      tokenJson?.message ?? "Token exchange failed.",
    );
  }
  const accessToken = tokenJson.access_token;

  // 5. Generate the device-bound keypair.
  const keypair = await generateDpopKeypair();
  const publicJwk = await exportPublicJwk(keypair.publicKey);

  // 6. Bind the public JWK to the token. Server stamps the thumbprint.
  const bindRes = await fetch(`${API_ORIGIN}/extensions/token/bind`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ access_token: accessToken, jwk: publicJwk }),
  });
  if (!bindRes.ok && bindRes.status !== 204) {
    const text = await bindRes.text().catch(() => "");
    throw new InstallError(`bind_${bindRes.status}`, text || "Key binding failed.");
  }

  // 7. Persist. Token + keypair handle land in chrome.storage.local; the
  //    private key material itself never leaves the browser's keystore.
  await setToken(accessToken);
  await setKeypair(keypair);
}

function launchWebAuthFlow(url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    chrome.identity.launchWebAuthFlow({ url, interactive: true }, (callback) => {
      const lastError = chrome.runtime.lastError;
      if (lastError) {
        reject(new InstallError("user_cancelled", lastError.message ?? "Sign-in cancelled."));
        return;
      }
      if (!callback) {
        reject(new InstallError("no_callback", "Sign-in returned no callback URL."));
        return;
      }
      resolve(callback);
    });
  });
}

function inferDeviceLabel(): string | null {
  // The user-agent reading is best-effort; if anything throws, ship without
  // a label and the server will fall back to "Browser extension".
  try {
    const ua = (navigator as Navigator).userAgent;
    const browser = /Edg\//.test(ua)
      ? "Edge"
      : /Firefox\//.test(ua)
        ? "Firefox"
        : /OPR\//.test(ua)
          ? "Opera"
          : /Chrome\//.test(ua)
            ? "Chrome"
            : /Safari\//.test(ua)
              ? "Safari"
              : "Browser";
    const platform = /Mac/.test(ua)
      ? "macOS"
      : /Windows/.test(ua)
        ? "Windows"
        : /Linux/.test(ua)
          ? "Linux"
          : null;
    return platform ? `${browser} on ${platform}` : browser;
  } catch {
    return null;
  }
}
