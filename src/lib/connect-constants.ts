// Values the connect flow shares with the inboxy server. They are part of
// the protocol: changing one here without the server breaks sign-in.

/** `client_id` sent on the authorize and token requests. */
export const EXTENSION_CLIENT_ID = "inboxy-extension";

/** Page the tab-based connect flow (Safari) returns to on inboxy.net. */
export const EXTENSION_TAB_CALLBACK_PATH = "/extensions/callback";
