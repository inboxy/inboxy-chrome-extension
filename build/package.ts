// Zips dist/<browser>/ into dist/inboxy-<browser>-<version>.zip, ready to
// upload. Run the build first. Needs the `zip` command.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const dist = join(dirname(fileURLToPath(import.meta.url)), "../dist");
const BROWSERS = ["chrome", "firefox", "safari"];

function packageOne(browser: string): void {
  const cwd = join(dist, browser);
  if (!existsSync(cwd)) throw new Error(`dist/${browser} is missing: build it first.`);
  const { version } = JSON.parse(readFileSync(join(cwd, "manifest.json"), "utf8")) as { version: string };
  const out = join(dist, `inboxy-${browser}-${version}.zip`);
  // `zip -r` adds to an existing archive, which would keep deleted files.
  rmSync(out, { force: true });
  execFileSync("zip", ["-rq", out, "."], { cwd, stdio: "inherit" });
  console.log(`packaged ${browser} → ${out}`);
}

const target = process.argv[2];
if (target && !BROWSERS.includes(target)) throw new Error(`unknown browser "${target}"`);
for (const browser of target ? [target] : BROWSERS) packageOne(browser);
