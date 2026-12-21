// Service worker — the single source of truth for the extension's auth state
// and the only context that holds the DPoP private key + the ie_ bearer.
//
// Content scripts and the popup talk to this worker via chrome.runtime
// messages typed by `lib/messaging.ts`. Every message handler is async; we
// reply via `sendResponse(reply)` and return `true` to keep the channel open.

import {
  finishTabInstallFlow,
  InstallError,
  isTabCallbackUrl,
  runInstallFlow,
} from "./auth/install-flow.js";
import { apiFetch, API_ORIGIN, NotAuthedError, ApiError } from "./lib/api.js";
import type {
  AccountSummary,
  AliasPick,
  AuthStatus,
  Msg,
  PersonalEmail,
  PromptClaim,
  Reply,
  SiteStatus,
} from "./lib/messaging.js";
import { isWeightsCompatible, type ModelWeights } from "./lib/model.js";
import { contentScriptSiteOrigin } from "./lib/sender-origin.js";
import defaultModelWeights from "./lib/model-weights.default.json";
import {
  claimConnectPrompt,
  clearLastInstallError,
  clearToken,
  getAliasCache,
  getKeypair,
  getLastInstallError,
  getModelWeights,
  getModelWeightsEtag,
  getPausedOrigins,
  getPersonalEmail,
  getToken,
  setAliasCache,
  setJustConnected,
  setLastInstallError,
  setModelWeights,
  setOriginPaused,
  setPersonalEmail,
  silenceConnectPrompt,
  takeJustConnected,
  type AliasCache,
  type AliasRow,
} from "./lib/storage.js";

const ALIAS_CACHE_TTL_MS = 15 * 60 * 1000;

// Every few days, not reactively — the extension is meant to be
// self-sufficient once authenticated, so this is the only unprompted
// network call it ever makes, and only while connected.
const WEIGHTS_ALARM = "weights-refresh";
const WEIGHTS_REFRESH_PERIOD_MIN = 3 * 24 * 60;
const WEIGHTS_PATH = "/extensions/model/email-field-weights";

// Compiled out of store builds — rebuild with INBOXY_EXT_DEBUG=1 to enable.
function swLog(...args: unknown[]): void {
  if (!__INBOXY_DEBUG__) return;
  // eslint-disable-next-line no-console
  console.log("[inboxy-sw]", ...args);
}

swLog("service worker booted");

// ── toolbar state ───────────────────────────────────────────────
//
// Without this the toolbar icon looks identical whether or not the browser
// is connected, so a revoked token is only discoverable by focusing an
// email field and noticing nothing happened. The badge is the ambient
// signal; the popup explains.
//
// Icon swapping would want a second set of PNGs — badge + title only until
// the placeholder icons in public/icons/ are replaced with real artwork.

function refreshActionState(authed: boolean): void {
  // Fire-and-forget, and defensively wrapped: `chrome.action` is present on
  // every target we ship to, but a badge failure must never break a reply.
  try {
    void chrome.action?.setBadgeText({ text: authed ? "" : "!" });
    void chrome.action?.setBadgeBackgroundColor({ color: "#b85c00" });
    void chrome.action?.setTitle({
      title: authed
        ? "inboxy — connected"
        : "inboxy — not connected. Click to connect.",
    });
  } catch (err) {
    swLog("refreshActionState failed", err);
  }
}

void isAuthed().then(refreshActionState);

// The token is cleared from three places (reset, install failure, and the
// 401 path inside apiFetch). Watching storage catches all of them without
// each having to remember to repaint.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !("ie_token" in changes)) return;
  void isAuthed().then(refreshActionState);
});

// First run: Chrome parks new extensions in the puzzle menu, so "click the
// toolbar icon" is not a discoverable first step. Open the popup UI in a
// tab instead — same code path, `?welcome=1` widens the layout and adds the
// orientation copy.
chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason !== "install") return;
  chrome.tabs.create({ url: chrome.runtime.getURL("popup/index.html?welcome=1") });
});

// Manifest `commands` shortcut (default Ctrl/Cmd+Shift+E): the browser
// delivers it here, and we relay to every frame of the active tab. The
// frame owning the focused email field performs the reroll.
chrome.commands?.onCommand.addListener((command) => {
  if (command !== "reroll") return;
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const tabId = tabs[0]?.id;
    if (tabId === undefined) return;
    chrome.tabs.sendMessage(tabId, { kind: "cmd/reroll" }, () => {
      // Swallow "no receiving end" when the tab has no content script.
      void chrome.runtime.lastError;
    });
  });
});

// Idempotent — safe to call on every SW wake, not just first install.
// chrome.alarms persists across restarts, so this just makes sure the
// alarm exists rather than re-scheduling it from now each time.
chrome.alarms?.create(WEIGHTS_ALARM, { periodInMinutes: WEIGHTS_REFRESH_PERIOD_MIN });
chrome.alarms?.onAlarm.addListener((alarm) => {
  if (alarm.name === WEIGHTS_ALARM) void refreshModelWeights();
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const kind = (msg as { kind?: string } | null)?.kind ?? "<no-kind>";
  const from = sender.tab
    ? `tab=${sender.tab.id} frame=${sender.frameId} url=${sender.url ?? sender.tab.url ?? "?"}`
    : `popup/other url=${sender.url ?? "?"}`;
  swLog(`recv kind=${kind} from ${from}`);
  // Scheme, not `!sender.tab`: the welcome page is an extension page that
  // lives in a tab, so it has a `sender.tab` while still being ours.
  const fromExtensionPage = sender.url?.startsWith(chrome.runtime.getURL("")) === true;
  handle(fromExtensionPage ? (msg as Msg) : withSenderOrigin(msg as Msg, sender), fromExtensionPage)
    .then((reply) => {
      if (reply.ok) {
        swLog(`reply kind=${kind} ok=true data=`, reply.data);
      } else {
        swLog(`reply kind=${kind} ok=false code=${reply.code} msg=${reply.message}`);
      }
      sendResponse(reply);
    })
    .catch((err: unknown) => {
      swLog(`error kind=${kind}`, err);
      sendResponse(toFailure(err));
    });
  return true;
});

async function onConnected(): Promise<void> {
  await setJustConnected();
  refreshActionState(true);
  // Don't make a freshly-connected user wait days for real weights —
  // one immediate check-in, then the alarm takes over.
  void refreshModelWeights();
}

async function onInstallFailed(err: unknown): Promise<void> {
  // Opening the auth window closes the popup, so the auth/start reply
  // usually has no receiver — persist the failure for the popup's next
  // open and surface it in the browser's extension error log.
  const code = err instanceof InstallError ? err.code : "internal";
  const message = err instanceof Error ? err.message : String(err);
  // eslint-disable-next-line no-console
  console.error("[inboxy-sw] install flow failed:", code, message);
  await setLastInstallError({ code, message, at: Date.now() });
}

// Tab-based connect (Safari, see auth/install-flow.ts). Registered at top
// level so a service worker restarted mid-sign-in still hears the
// callback. The browser reports the tab's URL here only for hosts in
// host_permissions, which includes inboxy.net (and on Safari, only once
// the user has granted it). `inFlight` drops the repeat onUpdated events
// one navigation can fire.
const inFlight = new Set<string>();
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  const url = changeInfo.url;
  if (url) void resumeTabFlow(url, tabId);
});

/** Finishes a pending tab-based connect from the callback URL. Called by
 *  the listener above, and by the popup (auth/resume) when the browser
 *  withheld the URL from the listener — Safari only reports tab URLs on
 *  sites the user has granted, but opening the toolbar button grants
 *  activeTab. Resolves true once connected. */
async function resumeTabFlow(url: string, tabId: number | undefined): Promise<boolean> {
  if (!isTabCallbackUrl(url) || inFlight.has(url)) return false;
  inFlight.add(url);
  try {
    if (!(await finishTabInstallFlow(url))) return false;
    await onConnected();
    if (tabId !== undefined) void chrome.tabs.remove(tabId).catch(() => undefined);
    return true;
  } catch (err) {
    await onInstallFailed(err);
    return false;
  } finally {
    inFlight.delete(url);
  }
}

/** Content-script messages act on the origin the browser reports for the
 *  sender, not the one in the payload. The popup is an extension page
 *  and names the active tab's origin itself, so it's left alone. */
function withSenderOrigin(msg: Msg, sender: chrome.runtime.MessageSender): Msg {
  if (!("site_origin" in msg)) return msg;
  const trusted = contentScriptSiteOrigin(sender, msg.site_origin);
  if (trusted !== msg.site_origin) {
    swLog(`site_origin from payload ${msg.site_origin} replaced by sender ${trusted}`);
  }
  return { ...msg, site_origin: trusted };
}

/** Kinds only the popup or welcome tab may send. `auth/start` isn't here:
 *  the in-page connect prompt sends it, and it only opens the browser's
 *  own sign-in window. */
const EXTENSION_PAGE_ONLY: ReadonlySet<Msg["kind"]> = new Set([
  "auth/reset",
  "auth/resume",
  "site/pause",
]);

/** `fromExtensionPage` is true for the popup and the welcome tab, false for
 *  content scripts. It decides who gets to consume one-shot UI flags and
 *  who may send EXTENSION_PAGE_ONLY kinds. */
async function handle(msg: Msg, fromExtensionPage: boolean): Promise<Reply> {
  if (!fromExtensionPage && EXTENSION_PAGE_ONLY.has(msg.kind)) {
    return { ok: false, code: "forbidden", message: "not allowed from a web page" };
  }
  switch (msg.kind) {
    case "auth/status": {
      const [authed, lastError] = await Promise.all([
        isAuthed(),
        getLastInstallError(),
      ]);
      // Consume the one-shot flag only for the popup. The content script
      // polls auth/status on every focus and would otherwise eat the
      // confirmation before anyone saw it.
      const justConnected = authed && fromExtensionPage ? await takeJustConnected() : false;
      return ok<AuthStatus>({
        authed,
        just_connected: justConnected,
        last_error:
          !authed && lastError
            ? { code: lastError.code, message: lastError.message, at: lastError.at }
            : null,
      });
    }
    case "auth/start":
      try {
        await clearLastInstallError();
        if ((await runInstallFlow()) === "pending") {
          // Safari: the flow continues in a tab and finishes in the
          // tabs.onUpdated listener below.
          return ok<AuthStatus>({ authed: false, pending: true });
        }
        await onConnected();
        return ok<AuthStatus>({ authed: true });
      } catch (err) {
        await onInstallFailed(err);
        if (err instanceof InstallError) {
          return { ok: false, code: err.code, message: err.message };
        }
        throw err;
      }
    case "auth/resume":
      await resumeTabFlow(msg.url, undefined);
      return ok<AuthStatus>({ authed: await isAuthed() });
    case "auth/reset":
      await clearToken();
      await clearLastInstallError();
      refreshActionState(false);
      return ok<AuthStatus>({ authed: false });
    case "alias/pick":
      return ok<AliasPick>(await pickAlias(msg.site_origin, msg.exclude ?? []));
    case "alias/personal":
      return ok<PersonalEmail>(await fetchPersonal());
    case "attribution/record":
      await recordAttribution(msg.address_id, msg.site_origin);
      return ok<{ recorded: true }>({ recorded: true });
    case "account/summary":
      return ok<AccountSummary>(await accountSummary());
    case "site/status": {
      const paused = await getPausedOrigins();
      return ok<SiteStatus>({ paused: paused.includes(msg.site_origin) });
    }
    case "site/pause":
      await setOriginPaused(msg.site_origin, msg.paused);
      return ok<SiteStatus>({ paused: msg.paused });
    case "prompt/claim":
      return ok<PromptClaim>({ show: await claimConnectPrompt(msg.site_origin) });
    case "prompt/silence":
      await silenceConnectPrompt(msg.site_origin);
      return ok<{ silenced: true }>({ silenced: true });
    case "model/weights":
      return ok<ModelWeights>(await getEffectiveModelWeights());
    default: {
      const _exhaustive: never = msg;
      return { ok: false, code: "unknown_msg", message: "unrecognised message kind" };
    }
  }
}

async function isAuthed(): Promise<boolean> {
  const [token, kp] = await Promise.all([getToken(), getKeypair()]);
  return !!token && !!kp;
}

// ── Tier 1 model weights ────────────────────────────────────────

/** The bundled copy ships in the extension so Tier 1 works from install
 *  onward; a cached fetched blob (once one lands) always takes priority. A
 *  cached blob that fails the shape/version check is treated as absent
 *  rather than trusted partially. */
async function getEffectiveModelWeights(): Promise<ModelWeights> {
  const cached = await getModelWeights();
  if (isWeightsCompatible(cached)) return cached;
  return defaultModelWeights as ModelWeights;
}

/** Gated on being connected — an unauthenticated install makes no
 *  unprompted network calls, matching the rest of this extension's
 *  privacy posture. Uses a plain fetch, not apiFetch: the weights blob
 *  isn't user data, so it's served unauthenticated and cacheable, and
 *  signing a DPoP proof for it would buy nothing. */
async function refreshModelWeights(): Promise<void> {
  if (!(await isAuthed())) return;
  try {
    const etag = await getModelWeightsEtag();
    const headers: Record<string, string> = {};
    if (etag) headers["If-None-Match"] = etag;
    const res = await fetch(`${API_ORIGIN}${WEIGHTS_PATH}`, { headers });
    if (res.status === 304 || !res.ok) return;
    const data: unknown = await res.json();
    if (!isWeightsCompatible(data)) {
      swLog("refreshModelWeights: fetched blob failed shape/version check");
      return;
    }
    await setModelWeights(data, res.headers.get("ETag"));
    swLog("refreshModelWeights: updated to version", data.version);
  } catch (err) {
    swLog("refreshModelWeights failed", err);
  }
}

// ── alias selection ─────────────────────────────────────────────

interface AddressListResponse {
  addresses: Array<{ id: string; local_part: string; status: string }>;
}

interface CreateAddressResponse {
  address: { id: string; local_part: string };
}

async function pickAlias(siteOrigin: string, exclude: string[]): Promise<AliasPick> {
  const aliases = await loadAliases();
  let candidates = aliases.filter((a) => !exclude.includes(a.address));
  if (candidates.length === 0) {
    // The user re-rolled through every alias. Re-admit all of them except
    // the one currently in the field (the most recent exclusion) so the
    // reroll always visibly changes the value.
    const current = exclude[exclude.length - 1];
    candidates = aliases.filter((a) => a.address !== current);
  }
  if (candidates.length === 0) {
    const minted = await mintAlias();
    return { address: minted.address, address_id: minted.id };
  }
  const idx = Math.floor(Math.random() * candidates.length);
  const pick = candidates[idx]!;
  void siteOrigin; // attribution is recorded on confirmed submit, not on pick
  return { address: pick.address, address_id: pick.id };
}

async function loadAliases(): Promise<AliasRow[]> {
  const cached = await getAliasCache();
  const now = Date.now();
  if (cached && now - cached.fetched_at < ALIAS_CACHE_TTL_MS) {
    return cached.rows;
  }
  const res = await apiFetch<AddressListResponse>("/v1/addresses");
  const rows = (res.addresses ?? [])
    .filter((a) => a.status === "active")
    .map((a) => ({
      id: a.id,
      local_part: a.local_part,
      address: `${a.local_part}@inboxy.net`,
    }));
  const fresh: AliasCache = { rows, fetched_at: now };
  await setAliasCache(fresh);
  return rows;
}

async function mintAlias(): Promise<AliasRow> {
  const res = await apiFetch<CreateAddressResponse>("/v1/addresses", {
    method: "POST",
    body: {},
  });
  const fresh: AliasRow = {
    id: res.address.id,
    local_part: res.address.local_part,
    address: `${res.address.local_part}@inboxy.net`,
  };
  const existing = (await getAliasCache())?.rows ?? [];
  await setAliasCache({ rows: [fresh, ...existing], fetched_at: Date.now() });
  return fresh;
}

// ── personal_email ──────────────────────────────────────────────

/** Trimmed shape of the /v1/account response. We only need
 *  `personal_email`. */
interface AccountResponse {
  user: { personal_email: string };
}

/** Popup header data. Answers "which account is this browser connected as?"
 *  — the first thing anyone with a work and a personal login wants to know.
 *  A failure degrades to nulls rather than blanking the whole popup, but it
 *  carries the reason: a bare "—" next to Account looks identical whether
 *  the request 403'd or the account genuinely has no email. */
async function accountSummary(): Promise<AccountSummary> {
  let failure: { code: string; message: string } | null = null;
  const note = (err: unknown): null => {
    // First reason wins. Both calls share one token and one transport, so a
    // second reason is nearly always a restatement of the first.
    if (!failure) {
      const reply = toFailure(err);
      if (!reply.ok) failure = { code: reply.code, message: reply.message };
    }
    return null;
  };
  const [email, aliases] = await Promise.all([
    fetchPersonal().then((p) => p.email, note),
    loadAliases().then((rows) => rows.length, note),
  ]);
  return { email, alias_count: aliases, error: failure };
}

async function fetchPersonal(): Promise<PersonalEmail> {
  const cached = await getPersonalEmail();
  if (cached) return { email: cached };
  const res = await apiFetch<AccountResponse>("/v1/account");
  const email = res.user.personal_email;
  await setPersonalEmail(email);
  return { email };
}

// ── attribution ─────────────────────────────────────────────────

/** The origin is the only page data sent. Not the title: it can be personal. */
async function recordAttribution(addressId: string, siteOrigin: string): Promise<void> {
  await apiFetch(`/v1/addresses/${encodeURIComponent(addressId)}/attribution`, {
    method: "POST",
    body: { site_origin: siteOrigin },
  });
}

// ── helpers ─────────────────────────────────────────────────────

function ok<T>(data: T): Reply {
  return { ok: true, data };
}

function toFailure(err: unknown): Reply {
  if (err instanceof NotAuthedError) {
    return { ok: false, code: "not_authed", message: "Connect inboxy from the toolbar to use this." };
  }
  if (err instanceof ApiError) {
    return { ok: false, code: err.code, message: err.message };
  }
  const msg = err instanceof Error ? err.message : String(err);
  return { ok: false, code: "internal", message: msg };
}
