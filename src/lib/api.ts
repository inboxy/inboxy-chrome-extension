// Authenticated fetch wrapper. Adds Authorization + DPoP headers. On 401
// (token revoked or expired server-side) it clears local auth state so the
// content script shows the reconnect chip and the popup offers reconnect.
//
// Lives in the service worker only — never imported by content scripts.

import { exportPublicJwk, signDpopProof } from "./dpop.js";
import { clearToken, getKeypair, getToken } from "./storage.js";

export const API_ORIGIN = "https://api.inboxy.net";
export const WEB_ORIGIN = "https://inboxy.net";

export class NotAuthedError extends Error {
  constructor() {
    super("not_authed");
    this.name = "NotAuthedError";
  }
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export interface ApiOptions {
  method?: string;
  body?: unknown;
  /** Pre-built headers (Content-Type etc.). Authorization + DPoP are
   *  added by this wrapper. */
  headers?: Record<string, string>;
}

export async function apiFetch<T>(path: string, opts: ApiOptions = {}): Promise<T> {
  const token = await getToken();
  const kp = await getKeypair();
  if (!token || !kp) throw new NotAuthedError();

  const url = `${API_ORIGIN}${path}`;
  const method = (opts.method ?? "GET").toUpperCase();
  const publicJwk = await exportPublicJwk(kp.publicKey);
  const proof = await signDpopProof(kp.privateKey, publicJwk, method, url);

  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    DPoP: proof,
    ...(opts.headers ?? {}),
  };
  if (opts.body !== undefined && headers["Content-Type"] === undefined) {
    headers["Content-Type"] = "application/json";
  }

  const init: RequestInit = { method, headers };
  if (opts.body !== undefined) init.body = JSON.stringify(opts.body);
  const res = await fetch(url, init);

  if (res.status === 401) {
    await clearToken();
    throw new NotAuthedError();
  }
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  const json = text ? safeParse(text) : null;
  if (!res.ok) {
    const code = typeof json?.["error"] === "string" ? (json["error"] as string) : `http_${res.status}`;
    const msg = typeof json?.["message"] === "string" ? (json["message"] as string) : res.statusText;
    throw new ApiError(res.status, code, msg);
  }
  return (json as T) ?? (undefined as T);
}

function safeParse(text: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}
