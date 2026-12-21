// Content script — runs on every frame (top + iframes) at document_idle.
//
// Until the user focuses an email field, this script does nothing remote: a
// single document-level `focusin` listener, no DOM mutation, no network
// traffic. Detection-on-focus keeps the no-network-without-gesture guarantee
// the README makes.
//
// `all_frames: true` since many legitimate sites (UK supermarkets, EU retail)
// iframe their signup form on a subdomain. To keep attribution sane we
// record against the top page's origin (via window.top or document.referrer)
// rather than the iframe's own origin — see getAttributionOrigin().
//
// On a confirmed email field:
//   1. Ask the service worker for an alias pick.
//   2. Set value + dispatch input + change (React + Vue listeners need both).
//   3. Mount the chip in a closed Shadow Root anchored next to the field.
//   4. On submit (or 30s after fill with no further interaction), tell the
//      service worker to record the attribution against the page origin.

import type {
  AliasPick,
  AuthStatus,
  PersonalEmail,
  PromptClaim,
  Reply,
  SiteStatus,
} from "../lib/messaging.js";
import {
  fieldText as fieldTextFromParts,
  predictIsEmail,
  type FieldLike,
  type ModelWeights,
} from "../lib/model.js";

const STATE_KEY = "__inboxyFilled";
const OPT_OUT_SELECTOR = 'meta[name="inboxy-extension"][content="off"]';
const CHIP_OFFSET_PX = 6;
/** Long enough to read, short enough not to sit on the field. */
const NOTICE_MS = 6000;
const CONNECT_CHIP_MS = 10_000;

// Debug instrumentation. Logged at every decision point so an operator can
// trace why a focusin didn't produce a chip. Tag is unique for filtering
// among site noise: search the console for `[inboxy]`. Compiled out of
// store builds — rebuild with INBOXY_EXT_DEBUG=1 to enable.
const DEBUG = __INBOXY_DEBUG__;
function log(...args: unknown[]): void {
  if (!DEBUG) return;
  // eslint-disable-next-line no-console
  console.log("[inboxy]", ...args);
}

/** Live handle on a mounted alias chip. Reroll mutates the chip in place
 *  through this rather than tearing it down and remounting — remounting
 *  made the chip visibly flicker on every reroll. */
interface ChipHandle {
  host: HTMLDivElement;
  /** Fade out, then detach and drop the reposition listeners. */
  dismiss(): void;
  /** Point the chip at a new alias and pulse it so the value change is
   *  noticed. */
  setAlias(alias: string): void;
  /** Spin the reroll glyph while a pick is in flight. */
  setBusy(busy: boolean): void;
}

interface FilledState {
  alias: string;
  address_id: string;
  excluded: Set<string>;
  chip: ChipHandle;
  /** Timer that fires the attribution call ~30s after last interaction. */
  attributionTimer: number | null;
  /** Used to record exactly one attribution per fill regardless of submit
   *  vs. timer winning the race. */
  attributionRecorded: boolean;
}

// ── bootstrap ───────────────────────────────────────────────────

log(
  `boot iframe=${window.top !== window.self} url=${window.location.href}`,
);

// Defence in depth — never run on inboxy.net itself. The manifest's
// exclude_matches already prevents injection in normal cases; this guard
// catches any frame the manifest can't reach (about:srcdoc, exotic
// embedding contexts) and any future regression where the manifest
// pattern drifts.
function isInboxyOrigin(): boolean {
  try {
    const host = window.location.hostname.toLowerCase();
    if (host === "inboxy.net" || host.endsWith(".inboxy.net")) return true;
    // Cross-origin top is unreadable; only the same-origin case can leak.
    const topHost = window.top?.location?.hostname?.toLowerCase();
    if (topHost && (topHost === "inboxy.net" || topHost.endsWith(".inboxy.net"))) {
      return true;
    }
  } catch {
    // Cross-origin top access threw — ignore, fall through.
  }
  return false;
}

if (isInboxyOrigin()) {
  log("on inboxy.net, not attaching listeners");
} else if (document.querySelector(OPT_OUT_SELECTOR)) {
  log("opt-out meta present, doing nothing");
} else {
  document.addEventListener("focusin", onFocusIn, true);
  // The reroll keyboard shortcut is a manifest `commands` entry; the
  // browser dispatches it to the service worker, which relays it to every
  // frame in the active tab. Only the frame owning the focused input acts
  // on it. The shortcut is an explicit gesture, so it works on any text-ish
  // input — the escape hatch for fields the focus heuristics skip (login
  // forms, odd markup).
  chrome.runtime?.onMessage?.addListener((msg: { kind?: string } | undefined) => {
    if (msg?.kind !== "cmd/reroll") return;
    const target = document.activeElement;
    if (!(target instanceof HTMLInputElement)) return;
    if (target.disabled || target.readOnly) return;
    const type = (target.type || "").toLowerCase();
    if (type !== "email" && type !== "text") return;
    void reroll(target);
  });
  if (DEBUG) {
    // Probe: when ANY input on this frame is clicked, log it. This tells
    // us whether focusin is firing at all on this frame's inputs.
    document.addEventListener(
      "click",
      (ev) => {
        const t = ev.target;
        if (t instanceof HTMLInputElement) {
          log(`click on input type=${t.type} ac=${t.autocomplete} name=${t.name}`);
        }
      },
      true,
    );
  }
}

// ── handlers ────────────────────────────────────────────────────

function onFocusIn(ev: FocusEvent): void {
  const target = ev.target;
  if (!(target instanceof HTMLInputElement)) {
    log("focusin: target not HTMLInputElement", target);
    return;
  }
  const matched = isEmailField(target);
  log("focusin", {
    tag: target.tagName,
    type: target.type,
    name: target.name,
    id: target.id,
    autocomplete: target.autocomplete,
    matched,
  });
  if (matched) {
    proceedIfEligible(target);
    return;
  }
  // Tier 0 declined — try the Tier 1 model on the fields it's actually for
  // (see lib/model.ts). Async because weights come
  // from the service worker; onFocusIn itself stays synchronous for the
  // common Tier 0 path above.
  if (isTier1Candidate(target)) void tryTier1(target);
}

/** Shared by the Tier 0 (sync) and Tier 1 (async) paths so both respect the
 *  same "don't clobber, don't re-fill" guards. */
function proceedIfEligible(target: HTMLInputElement): void {
  const elState = target as HTMLInputElement & { [STATE_KEY]?: FilledState };
  if (elState[STATE_KEY]) {
    log("skip: already filled");
    return;
  }
  // Never clobber a value the user (or their password manager / browser
  // autofill) already put in the field.
  if (target.value.trim() !== "") {
    log("skip: field already has a value");
    return;
  }
  void fillFromInboxy(target);
}

// ── detection ───────────────────────────────────────────────────

// Tier 0: zero-cost heuristics only — no ML, no network. Covers the vast
// majority of real forms; the ambiguous remainder (an id="field_7" with no
// textual or structural hint) is left alone for a future model-backed tier
// rather than guessed at, since a wrong autofill on the wrong field is worse
// than no autofill.
//
// Word list is deliberately small: the common, unambiguous nouns for
// "email" in languages inboxy's EU signup base actually uses, not full i18n
// coverage. "mail" alone is included because it's common in the wild
// (name="mail"), even though it's the loosest term here.
const EMAIL_WORD =
  /(^|[^a-z])(e[-_]?mail|courriel|correo|correio|e-post|s[äa]hk[öo]posti)([^a-z]|$)/i;

function isEmailField(el: HTMLInputElement): boolean {
  if (el.disabled || el.readOnly) return false;
  // A sign-in form wants the identifier the user registered with — a
  // random alias is never right there. The Alt+Shift+E shortcut still
  // works on these fields for the rare deliberate case.
  if (isLoginForm(el.form)) return false;
  const type = (el.type || "").toLowerCase();
  if (type === "email") return true;
  // Heuristic: type=text but autocomplete looks like email/username, or the
  // input sits next to a password input and has an email-ish name.
  const autoc = (el.autocomplete || "").toLowerCase();
  if (autoc === "email") return true;
  // `username` is primarily a login-form hint (including the
  // `username webauthn` token pair on passkey forms) — only fill when the
  // surrounding form shows signup evidence.
  if (autoc.split(/\s+/).includes("username")) return isSignupForm(el.form);
  // inputmode="email" and a pattern requiring "@" are deliberate developer
  // signals — no password-sibling guard needed, unlike the freeform-text
  // match below.
  if ((el.inputMode || "").toLowerCase() === "email") return true;
  if (el.pattern.includes("@")) return true;
  if (type === "text") {
    if (
      EMAIL_WORD.test(fieldText(el)) &&
      // Confirm by checking the surrounding form has a password input.
      el.form?.querySelector('input[type="password"]')
    ) {
      return true;
    }
  }
  return false;
}

/** Every text signal a developer might use to mark a field as email, short
 *  of full DOM traversal — name/id catch the common case; placeholder,
 *  aria-label and the field's own <label> catch forms that only
 *  communicate through visible copy. The join itself lives in lib/model.ts
 *  so Tier 0's word-list match and Tier 1's feature extraction can never
 *  disagree about what "the field's text" means. */
function fieldText(el: HTMLInputElement): string {
  return fieldTextFromParts({
    name: el.name,
    id: el.id,
    placeholder: el.placeholder,
    ariaLabel: el.getAttribute("aria-label") || "",
    labelText: labelText(el),
  });
}

/** The label associated via `for=`, or the label the input is nested
 *  inside (`<label>Email <input></label>`). */
function labelText(el: HTMLInputElement): string {
  if (el.id) {
    const byFor = el.ownerDocument.querySelector(`label[for="${CSS.escape(el.id)}"]`);
    if (byFor?.textContent) return byFor.textContent;
  }
  return el.closest("label")?.textContent || "";
}

/** `current-password` without `new-password` is the definitive sign-in
 *  signal (when the site labels its fields at all). */
function isLoginForm(form: HTMLFormElement | null): boolean {
  if (!form) return false;
  if (form.querySelector('input[autocomplete*="new-password"]')) return false;
  return !!form.querySelector('input[autocomplete*="current-password"]');
}

/** Signup evidence: an explicit `new-password` field, or the classic
 *  password + confirm-password pair. */
function isSignupForm(form: HTMLFormElement | null): boolean {
  if (!form) return false;
  if (form.querySelector('input[autocomplete*="new-password"]')) return true;
  return form.querySelectorAll('input[type="password"]').length >= 2;
}

// ── detection: Tier 1 ───────────────────────────────────────────
//
// Fetched once per page load (not per focus) and cached in module state —
// content scripts never touch chrome.storage directly (see lib/storage.ts),
// so this goes through the service worker like everything else. A failed
// or slow round trip just means Tier 1 sits out this page load; Tier 0
// still works unconditionally.

let modelWeights: ModelWeights | null = null;
let modelWeightsLoad: Promise<void> | null = null;

function ensureModelWeightsLoaded(): Promise<void> {
  if (!modelWeightsLoad) {
    modelWeightsLoad = sendMessage<ModelWeights>({ kind: "model/weights" }).then((w) => {
      modelWeights = w;
    });
  }
  return modelWeightsLoad;
}
void ensureModelWeightsLoaded();

/** Same disabled/readonly/login-form guards as Tier 0, but no word-list or
 *  autocomplete check — this is exactly the population Tier 0 declined. */
function isTier1Candidate(el: HTMLInputElement): boolean {
  if (el.disabled || el.readOnly) return false;
  if (isLoginForm(el.form)) return false;
  const type = (el.type || "").toLowerCase();
  return type === "text" || type === "search";
}

function toFieldLike(el: HTMLInputElement): FieldLike {
  const form = el.form;
  const textish = form
    ? Array.from(form.querySelectorAll<HTMLInputElement>('input[type="text"], input[type="search"], input[type="tel"], input[type="email"]'))
    : [el];
  const idx = textish.indexOf(el);
  return {
    name: el.name,
    id: el.id,
    placeholder: el.placeholder,
    ariaLabel: el.getAttribute("aria-label") || "",
    labelText: labelText(el),
    type: (el.type || "text").toLowerCase(),
    autocomplete: (el.autocomplete || "").toLowerCase(),
    inputMode: (el.inputMode || "").toLowerCase(),
    pattern: el.pattern || "",
    hasPasswordSibling: !!form?.querySelector('input[type="password"]'),
    fieldIndex: idx >= 0 ? idx : 0,
    textFieldCount: textish.length || 1,
    maxLength: el.maxLength >= 0 ? el.maxLength : null,
  };
}

async function tryTier1(target: HTMLInputElement): Promise<void> {
  await ensureModelWeightsLoaded();
  if (!modelWeights) return;
  if (!predictIsEmail(toFieldLike(target), modelWeights)) return;
  log("tier1: matched", { name: target.name, id: target.id });
  proceedIfEligible(target);
}

// ── fill ────────────────────────────────────────────────────────

async function fillFromInboxy(input: HTMLInputElement): Promise<void> {
  const origin = getAttributionOrigin();
  log("fillFromInboxy: requesting auth/status + site/status");
  const [status, site] = await Promise.all([
    sendMessage<AuthStatus>({ kind: "auth/status" }),
    sendMessage<SiteStatus>({ kind: "site/status", site_origin: origin }),
  ]);
  log("fillFromInboxy: auth/status →", status, "site/status →", site);
  if (site?.paused) {
    log("site paused by user, doing nothing");
    return;
  }
  if (!status?.authed) {
    log("not authed, offering connect chip");
    void mountConnectChip(input);
    return;
  }
  log("fillFromInboxy: requesting alias/pick", { site_origin: origin });
  const reply = await request({ kind: "alias/pick", site_origin: origin });
  log("fillFromInboxy: alias/pick →", reply);
  const pick = unwrap<AliasPick>(reply);
  if (!pick) {
    handlePickFailure(input, reply);
    return;
  }
  applyAlias(input, pick.address);
  log("fillFromInboxy: applied alias, mounting chip");
  const chip = mountChip(input, pick.address);
  const state: FilledState = {
    alias: pick.address,
    address_id: pick.address_id,
    excluded: new Set([pick.address]),
    chip,
    attributionTimer: null,
    attributionRecorded: false,
  };
  attachState(input, state);
  scheduleAttributionTimer(input, state);
  attachSubmitHook(input, state);
}

/** A failed pick used to be swallowed entirely — the user focused the field
 *  and simply nothing happened, with no signal anywhere. The two cases that
 *  matter are a token revoked server-side (401 → apiFetch clears local auth)
 *  and the open-address cap, both of which the user can act on. */
function handlePickFailure(input: HTMLInputElement, reply: Reply | null): void {
  // null means the channel itself is gone — the extension was reloaded and
  // this orphaned script can't reach the worker. Stay quiet.
  if (!reply || reply.ok) return;
  if (reply.code === "not_authed") {
    void mountConnectChip(input);
    return;
  }
  mountNoticeChip(input, noticeText(reply.code, reply.message));
}

/** Server messages are written for humans (cap_reached, for example), so prefer them; fall back to
 *  something plain for codes that carry no useful text. */
function noticeText(code: string, message: string): string {
  if (message && message !== code && !/^http_\d+$/.test(message)) {
    return `inboxy — ${message}`;
  }
  if (code === "cap_reached") return "inboxy — you're at your alias limit.";
  return "inboxy — couldn't get an alias. Try again shortly.";
}

function applyAlias(input: HTMLInputElement, address: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )?.set;
  if (setter) setter.call(input, address);
  else input.value = address;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

function clearField(input: HTMLInputElement): void {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )?.set;
  if (setter) setter.call(input, "");
  else input.value = "";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

// ── chip UI (closed Shadow DOM) ─────────────────────────────────

/** Teardown (abort reposition listeners + detach) per chip host. Removing
 *  a chip must go through removeChip() so the listeners don't leak. */
const chipTeardowns = new WeakMap<HTMLElement, () => void>();

/** Shared motion + shell rules for every chip variant. Durations are short
 *  by design: this is furniture inside someone else's page, and a chip that
 *  takes its time reads as the page misbehaving. All of it collapses to
 *  nothing under prefers-reduced-motion. */
const CHIP_BASE_CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .wrap { font: 11px/1 system-ui, sans-serif; border-radius: 999px;
            display: inline-flex; gap: 2px; align-items: center;
            box-shadow: 0 1px 3px rgba(0,0,0,0.18);
            /* animation-fill-mode is backwards, not both: a forwards fill
               would keep pinning opacity/transform after the animation ends
               and swallow the .leaving transition on the way out. */
            animation: chip-in 130ms cubic-bezier(.2,.8,.3,1) backwards;
            transition: opacity 160ms ease, transform 130ms ease; }
    /* Fades back when the user has moved on, so a filled form isn't left
       carrying a row of full-strength black pills. */
    .wrap.idle { opacity: 0.55; }
    .wrap.idle:hover, .wrap.idle:focus-within { opacity: 1; }
    /* !important because the ✕ is dismissed with the pointer sitting on the
       chip, and .wrap.idle:hover would otherwise out-specify the fade. */
    .wrap.leaving { opacity: 0 !important; transform: scale(0.94); }
    @keyframes chip-in { from { opacity: 0; transform: scale(0.94); } }
    @keyframes chip-pulse {
      50% { box-shadow: 0 0 0 3px rgba(255,208,122,0.55); }
    }
    @keyframes chip-spin { to { transform: rotate(360deg); } }
    @media (prefers-reduced-motion: reduce) {
      .wrap, .wrap * { animation: none !important; transition: none !important; }
    }`;

function removeChip(host: HTMLElement): void {
  const teardown = chipTeardowns.get(host);
  if (teardown) teardown();
  else host.remove();
}

/** Creates the positioned host + closed shadow root shared by all chip
 *  variants, and wires the teardown that reposition listeners hang off. */
function createChipHost(input: HTMLInputElement, marker?: string): {
  host: HTMLDivElement;
  root: ShadowRoot;
} {
  const host = document.createElement("div");
  host.setAttribute("data-inboxy-chip", "");
  if (marker) host.setAttribute(marker, "");
  host.style.position = "absolute";
  host.style.zIndex = "2147483647";
  host.style.pointerEvents = "auto";
  document.body.appendChild(host);
  positionChip(host, input);
  trackChipPosition(host, input);
  return { host, root: host.attachShadow({ mode: "closed" }) };
}

/** Fade the chip out before detaching. Falls through to an immediate
 *  removal if the wrap has already gone. */
function dismissChip(host: HTMLElement, wrap: HTMLElement | null): void {
  if (!wrap) {
    removeChip(host);
    return;
  }
  wrap.classList.add("leaving");
  window.setTimeout(() => removeChip(host), 140);
}

/** Keep the chip glued to the input across scrolls, resizes, and layout
 *  shifts; drop it entirely if the input leaves the DOM (SPA nav, modal
 *  close). */
function trackChipPosition(host: HTMLElement, input: HTMLInputElement): void {
  const ac = new AbortController();
  let frame = 0;
  // Scroll fires far more often than the display refreshes, and each pass
  // costs a forced layout (getBoundingClientRect) plus three style writes.
  // Coalescing into one rAF keeps a long page smooth.
  const reposition = (): void => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (!input.isConnected) {
        removeChip(host);
        return;
      }
      positionChip(host, input);
    });
  };
  // Catches the reflows scroll/resize miss: an accordion opening above the
  // field, a validation message appearing, a responsive layout switching.
  const ro = new ResizeObserver(reposition);
  ro.observe(input);
  if (input.form) ro.observe(input.form);
  chipTeardowns.set(host, () => {
    ac.abort();
    ro.disconnect();
    if (frame) cancelAnimationFrame(frame);
    host.remove();
  });
  window.addEventListener("scroll", reposition, {
    capture: true,
    passive: true,
    signal: ac.signal,
  });
  window.addEventListener("resize", reposition, {
    passive: true,
    signal: ac.signal,
  });
}

/** Dim the chip whenever its input isn't focused. Registered against the
 *  chip's own teardown so it dies with the chip. */
function trackIdleState(input: HTMLInputElement, host: HTMLElement, wrap: HTMLElement): void {
  const apply = (): void => {
    wrap.classList.toggle("idle", document.activeElement !== input);
  };
  const ac = new AbortController();
  const previous = chipTeardowns.get(host);
  chipTeardowns.set(host, () => {
    ac.abort();
    if (previous) previous();
    else host.remove();
  });
  input.addEventListener("focus", apply, { signal: ac.signal });
  input.addEventListener("blur", apply, { signal: ac.signal });
  apply();
}

function mountChip(input: HTMLInputElement, alias: string): ChipHandle {
  const { host, root } = createChipHost(input);
  // Compact chip mounted INSIDE the input, right-aligned. Collapsed it is
  // a single glyph — the least we can put over someone's form field — and
  // expands on hover/focus to reveal the rest:
  //   ⇅ — cycle to a different alias (always visible)
  //   @ — swap to personal email
  //   ✕ — clear field + dismiss
  // Built programmatically, NOT via innerHTML: pages enforcing a Trusted
  // Types CSP (require-trusted-types-for 'script') make innerHTML
  // assignment throw even from a content script's isolated world.
  const style = document.createElement("style");
  style.textContent = `${CHIP_BASE_CSS}
      .wrap { background: #1f1d1a; color: #f7f3ea; padding: 2px 4px; }
      .wrap.pulse { animation: chip-pulse 420ms ease-out; }
      button { all: unset; cursor: pointer; padding: 1px 5px;
               color: #f7f3ea; line-height: 1; border-radius: 999px;
               font-size: 12px; text-align: center; }
      button:hover { background: rgba(255,208,122,0.18); color: #ffd07a; }
      /* Secondary actions stay collapsed until the chip is hovered or one
         of its buttons has focus — width + opacity animate together so the
         pill grows leftward out of the single glyph. */
      .more { max-width: 0; opacity: 0; padding-left: 0; padding-right: 0;
              overflow: hidden; white-space: nowrap;
              transition: max-width 140ms ease, opacity 140ms ease,
                          padding 140ms ease; }
      .wrap:hover .more, .wrap:focus-within .more {
        max-width: 2.4em; opacity: 1; padding: 1px 5px; }
      .glyph { display: inline-block; }
      .busy .glyph { animation: chip-spin 700ms linear infinite; }
      .busy button { cursor: default; }`;
  const wrap = document.createElement("div");
  wrap.className = "wrap";

  let busy = false;
  const addButton = (act: string, label: string, title: string): HTMLButtonElement => {
    const btn = document.createElement("button");
    // Not in the page tab order: the host sits at the end of <body>, so a
    // tabbable chip would strand keyboard users at the bottom of the
    // document. Alt+Shift+E rerolls the focused field instead.
    btn.tabIndex = -1;
    const glyph = document.createElement("span");
    glyph.className = "glyph";
    glyph.textContent = label;
    btn.appendChild(glyph);
    btn.title = title;
    btn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (busy) return;
      const state = readState(input);
      if (!state) return;
      if (act === "dismiss") {
        clearField(input);
        unmount(state);
        return;
      }
      if (act === "personal") void usePersonal(input, state);
      if (act === "reroll") void reroll(input);
    });
    wrap.appendChild(btn);
    return btn;
  };
  const rerollBtn = addButton(
    "reroll",
    "⇅",
    `inboxy — using ${alias}. Click for a different alias.`,
  );
  addButton("personal", "@", "Use my personal email").classList.add("more");
  addButton("dismiss", "✕", "Clear field").classList.add("more");
  root.append(style, wrap);
  trackIdleState(input, host, wrap);

  return {
    host,
    dismiss(): void {
      dismissChip(host, wrap);
    },
    setAlias(next: string): void {
      rerollBtn.title = `inboxy — using ${next}. Click for a different alias.`;
      // Restart the animation: the class has to leave and re-enter across
      // a reflow or a second reroll wouldn't replay it.
      wrap.classList.remove("pulse");
      void wrap.offsetWidth;
      wrap.classList.add("pulse");
    },
    setBusy(next: boolean): void {
      busy = next;
      wrap.classList.toggle("busy", next);
    },
  };
}

/** Shown when the browser isn't connected. Deliberately NOT an error
 *  colour: for a fresh install this is the ordinary state, and a red
 *  warning on every signup form is how you get uninstalled. Red is
 *  reserved for a connect attempt that actually failed. */
let connectChipPending = false;

async function mountConnectChip(input: HTMLInputElement): Promise<void> {
  // Every focusin on an unconnected browser lands here — don't stack a new
  // chip on each one while a previous chip is still showing. The flag
  // covers the await below, which the DOM check alone can't: two focusins
  // in the same tick would both get past it.
  if (connectChipPending || document.querySelector("[data-inboxy-reconnect]")) return;
  connectChipPending = true;
  try {
    await mountConnectChipInner(input);
  } finally {
    connectChipPending = false;
  }
}

async function mountConnectChipInner(input: HTMLInputElement): Promise<void> {
  const origin = getAttributionOrigin();
  // Budgeted per origin per session, so a multi-field form (or a user who
  // has decided "not now") doesn't get nagged on every focus.
  const claim = await sendMessage<PromptClaim>({ kind: "prompt/claim", site_origin: origin });
  if (!claim?.show) {
    log("connect prompt budget spent for this origin");
    return;
  }
  if (!input.isConnected) return;
  const { host, root } = createChipHost(input, "data-inboxy-reconnect");
  // Clicking it kicks off the extension's own OAuth connect flow
  // (auth/start → launchWebAuthFlow in the SW): a signed-in inboxy.net
  // session in a tab does NOT connect the extension, so linking to the
  // account page here just misleads.
  // Programmatic DOM, not innerHTML — see mountChip for the Trusted Types
  // rationale.
  const style = document.createElement("style");
  style.textContent = `${CHIP_BASE_CSS}
      .wrap { background: #1f1d1a; color: #f7f3ea; padding: 3px 4px 3px 9px; }
      .wrap.failed { background: #c92a2a; color: #fff; }
      .label { all: unset; cursor: pointer; color: inherit; font: inherit;
               line-height: 1; }
      .close { all: unset; cursor: pointer; color: inherit; opacity: 0.6;
               padding: 1px 5px; border-radius: 999px; font-size: 12px;
               line-height: 1; }
      .close:hover { opacity: 1; background: rgba(255,255,255,0.15); }
      .wrap.busy .label { opacity: 0.75; cursor: default; }`;
  const wrap = document.createElement("div");
  wrap.className = "wrap";
  const btn = document.createElement("button");
  btn.className = "label";
  btn.type = "button";
  btn.tabIndex = -1;
  btn.textContent = "inboxy — connect";
  btn.title = "inboxy isn't connected in this browser. Click to sign in and connect it.";
  const close = document.createElement("button");
  close.className = "close";
  close.type = "button";
  close.tabIndex = -1;
  close.textContent = "✕";
  close.title = "Not now — stop asking on this site";

  let autoRemove = window.setTimeout(() => dismissChip(host, wrap), CONNECT_CHIP_MS);
  close.addEventListener("click", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    clearTimeout(autoRemove);
    // An explicit "no" is worth more than the remaining budget.
    void sendMessage({ kind: "prompt/silence", site_origin: origin });
    dismissChip(host, wrap);
  });
  btn.addEventListener("click", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    if (wrap.classList.contains("busy")) return;
    clearTimeout(autoRemove);
    wrap.classList.remove("failed");
    wrap.classList.add("busy");
    btn.textContent = "connecting…";
    void (async () => {
      const reply = await request({ kind: "auth/start" });
      const status = unwrap<AuthStatus>(reply);
      wrap.classList.remove("busy");
      if (status?.authed) {
        dismissChip(host, wrap);
        void fillFromInboxy(input);
        return;
      }
      wrap.classList.add("failed");
      btn.textContent =
        reply && !reply.ok && reply.code !== "user_cancelled"
          ? "connect failed — retry"
          : "inboxy — connect";
      autoRemove = window.setTimeout(() => dismissChip(host, wrap), CONNECT_CHIP_MS);
    })();
  });
  wrap.append(btn, close);
  root.append(style, wrap);
}

/** Transient, non-actionable message anchored to the field — used for the
 *  failures the user can do something about (alias cap) and, generically,
 *  for a pick that didn't come back. Previously these were silent. */
function mountNoticeChip(input: HTMLInputElement, text: string): void {
  if (document.querySelector("[data-inboxy-notice]")) return;
  const { host, root } = createChipHost(input, "data-inboxy-notice");
  const style = document.createElement("style");
  style.textContent = `${CHIP_BASE_CSS}
      .wrap { background: #fff2e1; color: #7a3d00; padding: 4px 9px;
              border-left: 3px solid #b85c00; border-radius: 4px;
              max-width: 260px; line-height: 1.35; }`;
  const wrap = document.createElement("div");
  wrap.className = "wrap";
  wrap.textContent = text;
  root.append(style, wrap);
  window.setTimeout(() => dismissChip(host, wrap), NOTICE_MS);
}

function positionChip(host: HTMLElement, input: HTMLInputElement): void {
  // Anchor the chip INSIDE the input field, right-aligned, vertically
  // centred. transform: translate(-100%, -50%) right-aligns the chip's
  // right edge to the input's right edge (minus a small inset), and
  // vertically centres it on the input's mid-line. Keeps the chip out of
  // the way of native autofill / password-manager popups that anchor
  // below the field.
  const rect = input.getBoundingClientRect();
  host.style.left = `${rect.right + window.scrollX - CHIP_OFFSET_PX}px`;
  host.style.top = `${rect.top + window.scrollY + rect.height / 2}px`;
  host.style.transform = "translate(-100%, -50%)";
}

// ── chip actions ────────────────────────────────────────────────

async function usePersonal(input: HTMLInputElement, state: FilledState): Promise<void> {
  const reply = await sendMessage<PersonalEmail>({ kind: "alias/personal" });
  if (!reply) return;
  applyAlias(input, reply.email);
  // User opted out of using an alias — don't attribute.
  state.attributionRecorded = true;
  if (state.attributionTimer !== null) {
    clearTimeout(state.attributionTimer);
    state.attributionTimer = null;
  }
  unmount(state);
}

async function reroll(input: HTMLInputElement): Promise<void> {
  const state = readState(input);
  const excluded = state ? [...state.excluded] : [];
  // A pick can miss the alias cache and go to the network, so show the
  // request is in flight rather than leaving the click looking ignored.
  state?.chip.setBusy(true);
  const reply = await request({
    kind: "alias/pick",
    site_origin: getAttributionOrigin(),
    exclude: excluded,
  });
  state?.chip.setBusy(false);
  const pick = unwrap<AliasPick>(reply);
  if (!pick) {
    // Same silent-failure trap as the initial fill: a revoked token or a
    // cap hit used to make the reroll button quietly stop working.
    handlePickFailure(input, reply);
    return;
  }
  applyAlias(input, pick.address);
  if (state) {
    // Mutate the existing chip instead of remount → no flicker, and the
    // pulse marks the value change.
    state.alias = pick.address;
    state.address_id = pick.address_id;
    state.excluded.add(pick.address);
    state.chip.setAlias(pick.address);
    scheduleAttributionTimer(input, state);
  } else {
    const fresh: FilledState = {
      alias: pick.address,
      address_id: pick.address_id,
      excluded: new Set([pick.address]),
      chip: mountChip(input, pick.address),
      attributionTimer: null,
      attributionRecorded: false,
    };
    attachState(input, fresh);
    scheduleAttributionTimer(input, fresh);
    attachSubmitHook(input, fresh);
  }
}

function unmount(state: FilledState): void {
  state.chip.dismiss();
  if (state.attributionTimer !== null) {
    clearTimeout(state.attributionTimer);
    state.attributionTimer = null;
  }
}

// ── attribution ─────────────────────────────────────────────────

function scheduleAttributionTimer(input: HTMLInputElement, state: FilledState): void {
  if (state.attributionTimer !== null) clearTimeout(state.attributionTimer);
  state.attributionTimer = window.setTimeout(() => {
    void recordOnce(input, state);
  }, 30_000);
}

function attachSubmitHook(input: HTMLInputElement, state: FilledState): void {
  const form = input.form;
  if (!form) return;
  const onSubmit = (): void => {
    void recordOnce(input, state);
  };
  form.addEventListener("submit", onSubmit, { capture: true, once: true });
}

async function recordOnce(input: HTMLInputElement, state: FilledState): Promise<void> {
  if (state.attributionRecorded) return;
  // If the user typed over the alias, skip the attribution.
  if (input.value !== state.alias) {
    state.attributionRecorded = true;
    return;
  }
  state.attributionRecorded = true;
  if (state.attributionTimer !== null) {
    clearTimeout(state.attributionTimer);
    state.attributionTimer = null;
  }
  const origin = getAttributionOrigin();
  await sendMessage({
    kind: "attribution/record",
    address_id: state.address_id,
    site_origin: origin,
  });
}

// ── attribution origin (handles iframes) ───────────────────────

/** Returns the origin we should attribute the alias against. If we're in
 *  an iframe, prefer the embedding page's origin so a form on
 *  `form.lidl.co.uk` attributes against `lidl.co.uk`. Falls back to the
 *  iframe's own origin if both top access and document.referrer are
 *  unavailable. */
function getAttributionOrigin(): string {
  if (window.top !== window.self) {
    // Same-origin top frame: window.top.location is readable.
    try {
      const topOrigin = window.top?.location?.origin;
      if (topOrigin) return topOrigin;
    } catch {
      // Cross-origin top — fall through to referrer.
    }
    if (document.referrer) {
      try {
        return new URL(document.referrer).origin;
      } catch {
        // fall through
      }
    }
  }
  return window.location.origin;
}

// ── state plumbing ──────────────────────────────────────────────

function attachState(input: HTMLInputElement, state: FilledState): void {
  (input as HTMLInputElement & { [STATE_KEY]?: FilledState })[STATE_KEY] = state;
}

function readState(input: HTMLInputElement): FilledState | null {
  return (
    (input as HTMLInputElement & { [STATE_KEY]?: FilledState })[STATE_KEY] ?? null
  );
}

// ── messaging ──────────────────────────────────────────────────

/** Full-fidelity round trip. Resolves `null` only when the channel itself
 *  is unusable; a typed failure comes back as `{ ok: false, code }` so the
 *  caller can tell "the worker said no, and why" from "there is no worker".
 *  Collapsing both into null is what made revoked tokens and the alias cap
 *  fail silently. */
async function request(msg: object): Promise<Reply | null> {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(msg, (reply: Reply | undefined) => {
        if (chrome.runtime.lastError) {
          log("request: runtime.lastError", chrome.runtime.lastError.message, "msg:", msg);
          resolve(null);
          return;
        }
        if (!reply) {
          log("request: empty reply", "msg:", msg);
          resolve(null);
          return;
        }
        if (!reply.ok) log("request: failure reply", reply, "msg:", msg);
        resolve(reply);
      });
    } catch (err) {
      // "Extension context invalidated" — the extension was reloaded or
      // updated and this orphaned script can no longer reach the service
      // worker. Go quiet; the fresh script takes over on next page load.
      log("request threw", err);
      resolve(null);
    }
  });
}

function unwrap<T>(reply: Reply | null): T | null {
  return reply?.ok ? (reply.data as T) : null;
}

/** Convenience for the calls where a failure needs no distinct handling. */
async function sendMessage<T>(msg: object): Promise<T | null> {
  return unwrap<T>(await request(msg));
}
