// Toolbar popup. Four states:
//   - welcome:      first run, opened in a tab by the SW's onInstalled.
//   - disconnected: "Connect to inboxy" button → kicks the install flow.
//   - connected:    which account, how many aliases, per-site pause, and a
//                   "Forget connection" link that clears local state (the
//                   api_keys row stays — revoke that from /account/keys).
//   - just connected: the one-shot confirmation, because launchWebAuthFlow
//                   closes this popup and the success is otherwise never
//                   seen by anyone.

import { EXTENSION_TAB_CALLBACK_PATH } from "../lib/connect-constants.js";
import type {
  AccountSummary,
  AuthStatus,
  Reply,
  SiteStatus,
} from "../lib/messaging.js";

const root = document.getElementById("root")!;

/** A connect attempt older than this isn't news any more — showing a
 *  week-old failure on every popup open just reads as "broken". */
const ERROR_TTL_MS = 10 * 60 * 1000;

/** Install-flow codes rendered as sentences. Anything unmapped falls back
 *  to the server's own message with the raw code demoted to a detail line —
 *  `http_502` is not copy. */
const ERROR_COPY: Record<string, string> = {
  state_mismatch: "Sign-in couldn't be verified. Please try connecting again.",
  no_code: "Sign-in didn't finish. Please try again.",
  no_callback: "Sign-in didn't finish. Please try again.",
  access_denied: "The connection wasn't approved.",
  invalid_client: "This browser isn't on the allowed list for inboxy yet.",
  invalid_grant: "That sign-in expired before it completed. Please try again.",
  not_authed: "inboxy isn't connected in this browser.",
};

/** Never resolves null: a dead channel is itself a reportable failure, and
 *  `chrome.runtime.lastError.message` is the only thing that distinguishes
 *  "the worker crashed" from "the worker never woke" from "it went idle
 *  mid-request". Losing that string leaves nothing to debug from. */
async function request(msg: object): Promise<Reply> {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(msg, (reply: Reply | undefined) => {
        const err = chrome.runtime.lastError;
        if (err || !reply) {
          resolve({
            ok: false,
            code: "no_reply",
            message: err?.message ?? "the service worker sent no reply",
          });
          return;
        }
        resolve(reply);
      });
    } catch (e) {
      resolve({
        ok: false,
        code: "send_failed",
        message: e instanceof Error ? e.message : String(e),
      });
    }
  });
}

/** MV3 starts the worker lazily, so the first message after a reload or a
 *  30 s idle can land mid-boot and come back as `no_reply`. Retried once.
 *  Only for reads and idempotent writes — `auth/start` must never be
 *  retried, or a second sign-in window opens. */
async function requestIdempotent(msg: object): Promise<Reply> {
  const first = await request(msg);
  if (first.ok || first.code !== "no_reply") return first;
  await new Promise((r) => setTimeout(r, 250));
  return request(msg);
}

async function send<T>(msg: object): Promise<T | null> {
  const reply = await requestIdempotent(msg);
  return reply.ok ? (reply.data as T) : null;
}

function showMessage(text: string, kind: "err" | "info" | "ok", detail?: string): void {
  const msg = document.getElementById("msg");
  if (!msg) return;
  msg.textContent = "";
  const div = document.createElement("div");
  div.className = kind;
  // textContent, not innerHTML — the message can echo server error text.
  div.textContent = text;
  if (detail) {
    const code = document.createElement("code");
    code.className = "detail";
    code.textContent = detail;
    div.appendChild(code);
  }
  msg.appendChild(div);
}

/** Clones one of the static <template>s in popup/index.html so each state
 *  swap animates in rather than snapping. The markup lives in the HTML file
 *  rather than a JS template-literal string so this never assigns to
 *  innerHTML — addons-linter flags that pattern as unsafe even when, as
 *  here, the string has no dynamic content. */
function setView(templateId: string): HTMLElement {
  root.textContent = "";
  const view = document.createElement("div");
  view.className = "view";
  const tpl = document.getElementById(templateId) as HTMLTemplateElement;
  view.appendChild(tpl.content.cloneNode(true));
  root.appendChild(view);
  return view;
}

// ── active tab (for the per-site pause) ─────────────────────────

/** The `activeTab` permission grants the URL of the tab the user was on
 *  when they opened this popup, and nothing else — no host permission, no
 *  browsing history. Returns null for chrome://, the welcome tab, and any
 *  case where the permission didn't apply. */
async function activeTabUrl(): Promise<URL | null> {
  return new Promise((resolve) => {
    try {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (chrome.runtime.lastError) {
          resolve(null);
          return;
        }
        const url = tabs[0]?.url;
        if (!url) {
          resolve(null);
          return;
        }
        try {
          const u = new URL(url);
          resolve(u.protocol === "https:" || u.protocol === "http:" ? u : null);
        } catch {
          resolve(null);
        }
      });
    } catch {
      resolve(null);
    }
  });
}

async function activeOrigin(): Promise<string | null> {
  return (await activeTabUrl())?.origin ?? null;
}

// ── render ──────────────────────────────────────────────────────

// Set once, not per view: connecting from the welcome tab must not snap the
// page back to the 280px popup layout mid-flow.
const isWelcome = new URLSearchParams(window.location.search).get("welcome") === "1";
document.body.classList.toggle("welcome", isWelcome);

async function render(): Promise<void> {
  let status = await send<AuthStatus>({ kind: "auth/status" });
  if (!status?.authed) {
    // Safari tab-based connect: if the browser hid the callback tab's URL
    // from the service worker, opening this popup on that tab (activeTab)
    // hands it over. The worker re-checks the URL and the pending state.
    const tab = await activeTabUrl();
    if (tab?.pathname === EXTENSION_TAB_CALLBACK_PATH) {
      await send<AuthStatus>({ kind: "auth/resume", url: tab.toString() });
      status = await send<AuthStatus>({ kind: "auth/status" });
    }
  }
  if (!status?.authed) {
    renderDisconnected(status ?? null);
    return;
  }
  await renderConnected(status.just_connected === true);
}

function renderDisconnected(status: AuthStatus | null): void {
  setView(isWelcome ? "tpl-welcome" : "tpl-disconnected");
  document.getElementById("connect")!.addEventListener("click", connect);
  document.getElementById("open-account")!.addEventListener("click", () => {
    chrome.tabs.create({ url: "https://inboxy.net" });
  });
  const err = status?.last_error;
  // Cancelling the sign-in window is a decision, not a failure — reporting
  // it back as an error is noise. Everything else expires with ERROR_TTL_MS.
  if (err && err.code !== "user_cancelled" && Date.now() - err.at < ERROR_TTL_MS) {
    const copy = ERROR_COPY[err.code];
    showMessage(
      copy ?? err.message ?? "The last connect attempt didn't finish.",
      "err",
      copy ? undefined : err.code,
    );
  }
}

async function renderConnected(justConnected: boolean): Promise<void> {
  setView("tpl-connected");
  document.getElementById("connected-title")!.textContent = justConnected
    ? "inboxy is connected"
    : "inboxy";
  document.getElementById("just-connected-msg")!.hidden = !justConnected;
  document.getElementById("normal-msg")!.hidden = justConnected;
  document.getElementById("reset")!.addEventListener("click", reset);

  // Both of these are best-effort and render after the frame — the popup
  // must never sit blank waiting on the network.
  void hydrateAccount();
  void hydratePauseToggle();
}

async function hydrateAccount(): Promise<void> {
  const reply = await requestIdempotent({ kind: "account/summary" });
  const summary = reply.ok ? (reply.data as AccountSummary) : null;
  const emailEl = document.getElementById("acct-email");
  const countEl = document.getElementById("acct-count");
  if (emailEl) emailEl.textContent = summary?.email ?? "—";
  if (countEl) {
    countEl.textContent =
      summary?.alias_count === null || summary?.alias_count === undefined
        ? "—"
        : String(summary.alias_count);
  }
  // An em-dash on its own is a dead end for the user and for a bug report.
  // Say why: either the API call failed (summary.error) or the service
  // worker never answered (the reply itself is the failure).
  const failure = reply.ok ? summary?.error : { code: reply.code, message: reply.message };
  if (failure) {
    showMessage(
      ERROR_COPY[failure.code] ?? "Couldn't load your account details.",
      "err",
      `${failure.code}: ${failure.message}`,
    );
  }
}

async function hydratePauseToggle(): Promise<void> {
  const origin = await activeOrigin();
  const row = document.getElementById("pause-row");
  const box = document.getElementById("pause") as HTMLInputElement | null;
  const label = document.getElementById("pause-origin");
  if (!origin || !row || !box || !label) return;
  const site = await send<SiteStatus>({ kind: "site/status", site_origin: origin });
  label.textContent = new URL(origin).host;
  box.checked = site?.paused === true;
  row.hidden = false;
  box.addEventListener("change", () => {
    void send({ kind: "site/pause", site_origin: origin, paused: box.checked });
    showMessage(
      box.checked
        ? "inboxy won't touch fields on this site. Reload the page to apply."
        : "inboxy is active on this site again. Reload the page to apply.",
      "info",
    );
  });
}

// ── actions ─────────────────────────────────────────────────────

async function connect(): Promise<void> {
  const btn = document.getElementById("connect") as HTMLButtonElement | null;
  // Two clicks used to start two launchWebAuthFlow calls.
  if (btn) {
    if (btn.disabled) return;
    btn.disabled = true;
    btn.classList.add("busy");
    btn.textContent = "Waiting for sign-in…";
  }
  showMessage("Complete the sign-in in the window that just opened…", "info");
  const reply = await request({ kind: "auth/start" });
  if (!reply.ok) {
    if (btn) {
      btn.disabled = false;
      btn.classList.remove("busy");
      btn.textContent = "Connect to inboxy";
    }
    if (reply.code === "user_cancelled") {
      showMessage("Sign-in was cancelled.", "info");
      return;
    }
    const copy = ERROR_COPY[reply.code];
    showMessage(copy ?? reply.message, "err", copy ? undefined : reply.code);
    return;
  }
  if ((reply.data as AuthStatus | undefined)?.pending) {
    // Safari: sign-in continues in a tab; storage.onChanged re-renders
    // when it lands.
    showMessage("Finish signing in in the tab that just opened…", "info");
    return;
  }
  await render();
}

async function reset(): Promise<void> {
  await send<AuthStatus>({ kind: "auth/reset" });
  await render();
}

// Re-render whenever auth state changes underneath us — the connect flow
// usually finishes after this popup has been closed and reopened, a reset
// can arrive from a popup in another window, and a 401 inside the service
// worker clears the token with no popup involved at all.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if ("ie_token" in changes || "last_install_error" in changes) void render();
});

void render();
