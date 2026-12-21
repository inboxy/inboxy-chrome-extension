// Message protocol between content scripts / popup and the service worker.
// All cross-context boundaries go through this typed envelope so the SW
// validates the message kind before doing any work.

export type Msg =
  | { kind: "auth/status" }
  | { kind: "auth/start" }
  | { kind: "auth/reset" }
  | { kind: "auth/resume"; url: string }
  | { kind: "alias/pick"; site_origin: string; exclude?: string[] | undefined }
  | { kind: "alias/personal" }
  | { kind: "attribution/record"; address_id: string; site_origin: string }
  | { kind: "account/summary" }
  | { kind: "site/status"; site_origin: string }
  | { kind: "site/pause"; site_origin: string; paused: boolean }
  | { kind: "prompt/claim"; site_origin: string }
  | { kind: "prompt/silence"; site_origin: string }
  | { kind: "model/weights" };

export type Reply =
  | { ok: true; data: unknown }
  | { ok: false; code: string; message: string };

export interface AuthStatus {
  authed: boolean;
  /** Most recent failed connect attempt, if any (only set while unauthed).
   *  The popup shows it so failures survive the popup closing mid-flow. */
  last_error?: { code: string; message: string; at: number } | null;
  /** True exactly once after a successful connect — see storage.ts. */
  just_connected?: boolean;
  /** auth/start only: the connect continues in a browser tab (Safari). */
  pending?: boolean;
}

export interface AliasPick {
  address: string;
  address_id: string;
}

export interface PersonalEmail {
  email: string;
}

/** What the popup shows in the connected state. Both fields come from the
 *  SW's existing caches where possible. Either may be null on failure — but
 *  `error` then says why, because two silent em-dashes are indistinguishable
 *  from an empty account. */
export interface AccountSummary {
  email: string | null;
  alias_count: number | null;
  error?: { code: string; message: string } | null;
}

export interface SiteStatus {
  paused: boolean;
}

/** Whether the caller may show a connect prompt on this origin right now. */
export interface PromptClaim {
  show: boolean;
}
