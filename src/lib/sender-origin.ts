// Which site a content-script message is about.
// The service worker used to trust `msg.site_origin` from the
// payload. Content scripts run in an isolated world, so a page can't forge
// these today, but a future content-script bug (say, reading the origin
// from the page DOM) would silently misattribute aliases. The browser's
// MessageSender is the trustworthy source.
//
// Attribution is to the top page, as getAttributionOrigin() in the content
// script intends, so `sender.tab.url` comes first. Browsers hide it without
// the `tabs` permission or host access to the page; then a top frame's own
// `sender.url` is the same thing. A subframe with no visible tab URL is the
// one case the browser can't answer, so the payload stands there.

export interface SenderLike {
  url?: string | undefined;
  frameId?: number | undefined;
  tab?: { url?: string | undefined } | undefined;
}

export function webOrigin(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.origin : null;
  } catch {
    return null;
  }
}

/** The origin to act on for a content-script message. */
export function contentScriptSiteOrigin(sender: SenderLike, claimed: string): string {
  const top = webOrigin(sender.tab?.url);
  if (top) return top;
  if (sender.frameId === 0) {
    const own = webOrigin(sender.url);
    if (own) return own;
  }
  return claimed;
}
