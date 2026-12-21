// Builds the extension.
//
// Produces ./dist/<browser>/ containing:
//   manifest.json, service-worker.js, content/index.js,
//   popup/index.html + popup.js + popup.css, icons/*
//
// Usage:
//   pnpm build           # all browsers
//   pnpm build:chrome
//   pnpm build:firefox
//   pnpm build:safari
//
// The dist tree is what we zip and upload to the Chrome Web Store / AMO.
// dist/safari is the input to Apple's safari-web-extension-converter
// (macOS only), which wraps it in the Xcode app
// project that the App Store takes.

import { build } from "esbuild";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const srcRoot = join(root, "src");
const publicRoot = join(root, "public");

type Browser = "chrome" | "firefox" | "safari";
const BROWSERS: readonly Browser[] = ["chrome", "firefox", "safari"];

// Store builds are silent; INBOXY_EXT_DEBUG=1 turns on the console tracing
// in the content script + service worker (see src/env.d.ts).
const define = {
  __INBOXY_DEBUG__: JSON.stringify(process.env["INBOXY_EXT_DEBUG"] === "1"),
};

// Manifest template placeholders — substituted per-browser during build
const MANIFEST_PLACEHOLDERS = {
  BACKGROUND: "service worker format (MV3 ESM vs IIFE background.scripts)",
  CONTENT_SCRIPT_EXTRA: "Chrome-only match_origin_as_fallback",
  BROWSER_SETTINGS: "Firefox gecko settings",
};

async function buildOne(browser: Browser): Promise<void> {
  const outDir = join(root, "dist", browser);
  if (existsSync(outDir)) rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  // 1. service worker (ESM module bundle on Chrome; classic script on
  //    Firefox's background page and Safari's non-module service worker)
  await build({
    entryPoints: [join(srcRoot, "service-worker.ts")],
    bundle: true,
    format: browser === "chrome" ? "esm" : "iife",
    target: ["chrome120", "firefox115", "safari16"],
    outfile: join(outDir, "service-worker.js"),
    platform: "browser",
    sourcemap: false,
    minify: true,
    legalComments: "none",
    define,
  });

  // 2. content script (classic IIFE, all_frames true, run_at document_idle)
  await build({
    entryPoints: [join(srcRoot, "content/index.ts")],
    bundle: true,
    format: "iife",
    target: ["chrome120", "firefox115", "safari16"],
    outfile: join(outDir, "content/index.js"),
    platform: "browser",
    sourcemap: false,
    minify: true,
    legalComments: "none",
    define,
  });

  // 3. popup script (ESM module)
  await build({
    entryPoints: [join(srcRoot, "popup/popup.ts")],
    bundle: true,
    format: "esm",
    target: ["chrome120", "firefox115", "safari16"],
    outfile: join(outDir, "popup/popup.js"),
    platform: "browser",
    sourcemap: false,
    minify: true,
    legalComments: "none",
  });

  // 4. static popup assets
  cpSync(join(srcRoot, "popup/index.html"), join(outDir, "popup/index.html"));
  cpSync(join(srcRoot, "popup/popup.css"), join(outDir, "popup/popup.css"));

  // 5. icons (PNG, one per manifest size)
  if (existsSync(join(publicRoot, "icons"))) {
    cpSync(join(publicRoot, "icons"), join(outDir, "icons"), { recursive: true });
  }

  // 6. manifest (generated from template based on browser)
  const template = readFileSync(join(publicRoot, "manifest.json"), "utf8");
  const backgroundConfig =
    browser === "chrome"
      ? `"service_worker": "service-worker.js",\n    "type": "module"`
      : browser === "safari"
        ? `"service_worker": "service-worker.js"`
        : `"scripts": ["service-worker.js"]`;
  const contentScriptExtra = browser === "chrome" ? ',\n      "match_origin_as_fallback": true' : "";
  // strict_min_version 142.0: the floor Firefox for Android needs to
  // recognise `data_collection_permissions` below (desktop only needs
  // 140.0, but one strict_min_version covers both surfaces, and this
  // extension was never targeting older Firefox anyway).
  // Safari 16.4: first release with storage.session, which the tab-based
  // connect flow keeps its PKCE verifier in.
  const browserSettings =
    browser === "chrome"
      ? ""
      : browser === "safari"
        ? `,\n  "browser_specific_settings": {\n    "safari": {\n      "strict_min_version": "16.4"\n    }\n  }`
        : `,\n  "browser_specific_settings": {\n    "gecko": {\n      "id": "extension@inboxy.net",\n      "strict_min_version": "142.0",\n      "data_collection_permissions": {\n        "required": ["browsingActivity"]\n      }\n    }\n  }`;
  let manifest = template
    .replace('"{{BACKGROUND}}"', `{\n    ${backgroundConfig}\n  }`)
    .replace("{{CONTENT_SCRIPT_EXTRA}}", contentScriptExtra)
    .replace("{{BROWSER_SETTINGS}}", browserSettings);
  // A template edit that breaks JSON fails the build, not the store upload.
  const parsed = JSON.parse(manifest) as { permissions: string[] };
  if (browser === "safari") {
    // Safari has no identity API (connect runs in a tab instead, see
    // src/auth/install-flow.ts) and warns on unknown permissions.
    parsed.permissions = parsed.permissions.filter((p) => p !== "identity");
    manifest = `${JSON.stringify(parsed, null, 2)}\n`;
  }
  writeFileSync(join(outDir, "manifest.json"), manifest);

  console.log(`built ${browser} → ${outDir}`);
}

async function main(): Promise<void> {
  const target = process.argv[2] as Browser | undefined;
  if (target && BROWSERS.includes(target)) {
    await buildOne(target);
    return;
  }
  for (const b of BROWSERS) await buildOne(b);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
