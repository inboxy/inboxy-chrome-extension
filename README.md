# inboxy for Chrome

The source of the [inboxy](https://inboxy.net) browser extension for Chrome. When you focus an email field on a website, it fills in one of your `@inboxy.net` aliases, so the site never gets your real address. A small chip in the field lets you pick a different alias, use your real address, or clear the field.

**Install:** [Chrome Web Store](https://chromewebstore.google.com/detail/lkenjcfecdgkkpcaoielbcclohghfjkp). You need a free inboxy account.

The Firefox version is built from the same source: [inboxy-firefox-extension](https://github.com/inboxy/inboxy-firefox-extension). This repository holds the extension only, not the inboxy server.

## What it sends, and when

- **Nothing until you connect an account.** All requests go to `api.inboxy.net` and `inboxy.net`; the manifest grants no other hosts.
- **The site's origin** (for example `https://shop.example`) and the alias used there, after you submit the form or 30 seconds after the fill. That is how inboxy can show you which site leaked an alias. The rest of the address, the page's title and content, and form data are never sent.
- **A model update check** when you connect and every three days while connected. It downloads the numeric weights used to recognise email fields. It is a plain request with no account or site data.
- There are no analytics or telemetry.

## Permissions

| Permission | Why |
|---|---|
| All sites (content script) | Notice when you focus an email field, on any site |
| `storage` | Keep the connection, cached aliases and paused sites on your device |
| `identity` | Open the sign-in window when you connect |
| `activeTab` | Let the popup offer "Pause on this site" |
| `alarms` | Schedule the model update check |

## How it works

| Path | Purpose |
|---|---|
| `src/content/index.ts` | Finds email fields, fills them, draws the chip in a closed shadow root |
| `src/service-worker.ts` | Holds the connection and makes every request |
| `src/auth/install-flow.ts` | Sign-in: OAuth with PKCE, then binds the token to a key |
| `src/lib/dpop.ts` | Signs each request with a non-extractable key ([RFC 9449](https://www.rfc-editor.org/rfc/rfc9449)) |
| `src/lib/model.ts` | Small model for email fields the simple rules miss |
| `src/popup/` | Toolbar popup |
| `public/manifest.json` | Manifest template, filled in by `build/build.ts` |

A site can opt out with `<meta name="inboxy-extension" content="off">`.

## Build

You need Node.js 22 or newer, pnpm 10 and, for packaging, `zip`.

```sh
pnpm install --frozen-lockfile
pnpm build      # writes dist/chrome/
pnpm package    # zips it
pnpm typecheck
pnpm test
```

`src/popup/popup.css` is generated from `styles/` with Tailwind CSS and committed. Run `pnpm css` to regenerate it. The JavaScript is bundled and minified with esbuild; nothing is downloaded at build time beyond the npm packages.

To try your build, open `chrome://extensions`, turn on Developer mode, choose **Load unpacked** and pick `dist/chrome/`. An unpacked build gets its own extension ID, which the inboxy server doesn't accept, so it can't connect to an account.

## Security

Please report vulnerabilities privately to `security@inboxy.net`. See [how to report](https://inboxy.net/help/report-vulnerability).

## Licence

[Apache 2.0](LICENSE). The popup stylesheet includes MIT-licensed code: see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
