// chrome.storage.local wrapper. Plain serialisable state (token, alias
// cache, personal email) lives here. The DPoP keypair is stored
// separately in IndexedDB via lib/keystore.ts because chrome.storage.local
// silently corrupts CryptoKey objects on the structured-clone round trip.
//
// All accesses run in the service worker. Content scripts and the popup
// talk to the SW by message — they never touch storage directly.

import { clearKeypair } from "./keystore.js";
import type { ModelWeights } from "./model.js";

const KEY_TOKEN = "ie_token";
const KEY_ALIASES = "alias_cache_v1";
const KEY_PERSONAL = "personal_email";
const KEY_LAST_INSTALL_ERROR = "last_install_error";
const KEY_PAUSED_ORIGINS = "paused_origins";
const KEY_JUST_CONNECTED = "just_connected";
const KEY_MODEL_WEIGHTS = "model_weights_v1";
const KEY_MODEL_WEIGHTS_ETAG = "model_weights_etag_v1";

/** Per-origin count of connect prompts shown this browser session. Lives in
 *  `storage.session` so it resets on restart — the connect chip is a nudge,
 *  not a permanent nag. */
const KEY_PROMPT_COUNTS = "connect_prompt_counts";

/** Connect prompts shown per origin before we go quiet for the session. */
export const MAX_CONNECT_PROMPTS_PER_ORIGIN = 3;

/** Outcome of the most recent failed connect attempt. Persisted because
 *  opening the auth window closes the popup, so the failure reply has no
 *  live receiver — the popup reads this back on its next open. */
export interface InstallErrorInfo {
  code: string;
  message: string;
  at: number;
}

export interface AliasRow {
  id: string;
  local_part: string;
  /** Full address — `local_part@inboxy.net`, cached so we don't reassemble
   *  on every focus event. */
  address: string;
}

export interface AliasCache {
  rows: AliasRow[];
  /** Unix ms — used to expire the cache after 15 min. */
  fetched_at: number;
}

export async function getToken(): Promise<string | null> {
  const r = await chrome.storage.local.get(KEY_TOKEN);
  const v = r[KEY_TOKEN];
  return typeof v === "string" && v.length > 0 ? v : null;
}

export async function setToken(token: string): Promise<void> {
  await chrome.storage.local.set({ [KEY_TOKEN]: token });
}

/** Full local disconnect: token, keypair, and the cached alias list +
 *  personal email. The caches hold account data that must not outlive
 *  the connection on this device. */
export async function clearToken(): Promise<void> {
  await chrome.storage.local.remove([KEY_TOKEN, KEY_ALIASES, KEY_PERSONAL]);
  await clearKeypair();
}

export { setKeypair, getKeypair } from "./keystore.js";

export async function getAliasCache(): Promise<AliasCache | null> {
  const r = await chrome.storage.local.get(KEY_ALIASES);
  return (r[KEY_ALIASES] as AliasCache | undefined) ?? null;
}

export async function setAliasCache(cache: AliasCache): Promise<void> {
  await chrome.storage.local.set({ [KEY_ALIASES]: cache });
}

export async function getLastInstallError(): Promise<InstallErrorInfo | null> {
  const r = await chrome.storage.local.get(KEY_LAST_INSTALL_ERROR);
  return (r[KEY_LAST_INSTALL_ERROR] as InstallErrorInfo | undefined) ?? null;
}

export async function setLastInstallError(info: InstallErrorInfo): Promise<void> {
  await chrome.storage.local.set({ [KEY_LAST_INSTALL_ERROR]: info });
}

export async function clearLastInstallError(): Promise<void> {
  await chrome.storage.local.remove([KEY_LAST_INSTALL_ERROR]);
}

export async function getPersonalEmail(): Promise<string | null> {
  const r = await chrome.storage.local.get(KEY_PERSONAL);
  const v = r[KEY_PERSONAL];
  return typeof v === "string" && v.length > 0 ? v : null;
}

export async function setPersonalEmail(email: string): Promise<void> {
  await chrome.storage.local.set({ [KEY_PERSONAL]: email });
}

// ── Tier 1 model weights ────────────────────────────────────────
//
// Fetched periodically by the service worker (see refreshModelWeights in
// service-worker.ts), never by the content script directly — content
// scripts talk to storage only through the "model/weights" message, same
// as every other piece of state in this file.

export async function getModelWeights(): Promise<ModelWeights | null> {
  const r = await chrome.storage.local.get(KEY_MODEL_WEIGHTS);
  return (r[KEY_MODEL_WEIGHTS] as ModelWeights | undefined) ?? null;
}

export async function setModelWeights(weights: ModelWeights, etag: string | null): Promise<void> {
  await chrome.storage.local.set({
    [KEY_MODEL_WEIGHTS]: weights,
    [KEY_MODEL_WEIGHTS_ETAG]: etag,
  });
}

export async function getModelWeightsEtag(): Promise<string | null> {
  const r = await chrome.storage.local.get(KEY_MODEL_WEIGHTS_ETAG);
  const v = r[KEY_MODEL_WEIGHTS_ETAG];
  return typeof v === "string" && v.length > 0 ? v : null;
}

// ── per-site pause ──────────────────────────────────────────────
//
// A user-facing escape hatch for sites where the detection heuristics
// misfire, complementing the site-owner `<meta name="inboxy-extension">`
// opt-out. Origins only — never a full URL, never a path.

export async function getPausedOrigins(): Promise<string[]> {
  const r = await chrome.storage.local.get(KEY_PAUSED_ORIGINS);
  const v = r[KEY_PAUSED_ORIGINS];
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

export async function setOriginPaused(origin: string, paused: boolean): Promise<void> {
  const current = await getPausedOrigins();
  const next = paused
    ? current.includes(origin)
      ? current
      : [...current, origin]
    : current.filter((o) => o !== origin);
  await chrome.storage.local.set({ [KEY_PAUSED_ORIGINS]: next });
}

// ── one-shot "you're connected" flag ────────────────────────────
//
// launchWebAuthFlow closes the popup, so the success reply usually has no
// receiver. We flag it here and the popup shows the confirmation once on
// its next open, then clears it.

export async function setJustConnected(): Promise<void> {
  await chrome.storage.local.set({ [KEY_JUST_CONNECTED]: true });
}

export async function takeJustConnected(): Promise<boolean> {
  const r = await chrome.storage.local.get(KEY_JUST_CONNECTED);
  if (r[KEY_JUST_CONNECTED] !== true) return false;
  await chrome.storage.local.remove(KEY_JUST_CONNECTED);
  return true;
}

// ── connect-prompt budget (session-scoped) ──────────────────────

/** `storage.session` exists in Chrome 102+ / Firefox 115+, but the Firefox
 *  background page can fall back to module state without losing meaning —
 *  it lives exactly as long as a session does there. */
const sessionFallback = new Map<string, unknown>();

async function sessionGet<T>(key: string): Promise<T | null> {
  const area = chrome.storage.session;
  if (!area) return (sessionFallback.get(key) as T | undefined) ?? null;
  const r = await area.get(key);
  return (r[key] as T | undefined) ?? null;
}

async function sessionSet(key: string, value: unknown): Promise<void> {
  const area = chrome.storage.session;
  if (!area) {
    sessionFallback.set(key, value);
    return;
  }
  await area.set({ [key]: value });
}

/** Records that we're about to prompt on `origin` and reports whether we
 *  should. Read and write in one call so concurrent frames on the same page
 *  can't both slip past the budget. */
export async function claimConnectPrompt(origin: string): Promise<boolean> {
  const counts = (await sessionGet<Record<string, number>>(KEY_PROMPT_COUNTS)) ?? {};
  const used = counts[origin] ?? 0;
  if (used >= MAX_CONNECT_PROMPTS_PER_ORIGIN) return false;
  counts[origin] = used + 1;
  await sessionSet(KEY_PROMPT_COUNTS, counts);
  return true;
}

/** Explicit dismissal — spend the whole budget for this origin. */
export async function silenceConnectPrompt(origin: string): Promise<void> {
  const counts = (await sessionGet<Record<string, number>>(KEY_PROMPT_COUNTS)) ?? {};
  counts[origin] = MAX_CONNECT_PROMPTS_PER_ORIGIN;
  await sessionSet(KEY_PROMPT_COUNTS, counts);
}

// ── pending tab-based connect (Safari) ──────────────────────────
//
// Safari has no identity.launchWebAuthFlow, so the connect flow opens a
// normal tab and finishes when that tab lands on the callback URL — which
// can be minutes later, after a magic-link round trip, in a service worker
// that has been killed and restarted in between. The PKCE verifier and
// state therefore live in session storage (memory-only, cleared when the
// browser quits), never in storage.local.

const KEY_PENDING_TAB_AUTH = "pending_tab_auth";

export interface PendingTabAuth {
  state: string;
  verifier: string;
  redirect_uri: string;
  /** Epoch ms; an attempt older than the server's code TTL is dropped. */
  at: number;
}

export async function setPendingTabAuth(p: PendingTabAuth): Promise<void> {
  await sessionSet(KEY_PENDING_TAB_AUTH, p);
}

export async function getPendingTabAuth(): Promise<PendingTabAuth | null> {
  return sessionGet<PendingTabAuth>(KEY_PENDING_TAB_AUTH);
}

export async function clearPendingTabAuth(): Promise<void> {
  await sessionSet(KEY_PENDING_TAB_AUTH, null);
}
