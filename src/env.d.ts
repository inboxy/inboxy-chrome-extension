// Build-time constants injected by esbuild `define` (see build/build.ts).
// `__INBOXY_DEBUG__` is false in store builds; set INBOXY_EXT_DEBUG=1 in the
// environment when building to get console tracing in the content script and
// service worker.
declare const __INBOXY_DEBUG__: boolean;
