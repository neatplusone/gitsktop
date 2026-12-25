#!/usr/bin/env node
// Builds the updater's latest.json from a directory of release bundles and their
// .sig files. Writes nothing when nothing was signed, which is how a repository
// without the signing secret keeps releasing exactly as it did.
//
//   node scripts/updater-manifest.mjs <bundles-dir> <version> <download-base-url>
//
// Deb and rpm are never listed: those installs belong to the package manager.
// See "Updater setup" in docs/DEVELOPMENT.md.

import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** Which updater platform keys a bundle serves, or null if it serves none. */
export function platformsFor(name) {
  if (name.endsWith(".AppImage")) {
    if (/_(amd64|x86_64)\.AppImage$/.test(name)) {
      return ["linux-x86_64-appimage", "linux-x86_64"];
    }
    if (/_(aarch64|arm64)\.AppImage$/.test(name)) {
      return ["linux-aarch64-appimage", "linux-aarch64"];
    }
    return null;
  }
  if (name.endsWith("-setup.exe") && /_x64-setup\.exe$/.test(name)) {
    return ["windows-x86_64-nsis", "windows-x86_64"];
  }
  return null;
}

/** The notes for `version`, as one markdown list. Empty if the changelog has none. */
export function notesFor(changelog, version) {
  const entry = changelog.find((e) => e.version === version);
  return entry ? entry.notes.map((n) => `- ${n}`).join("\n") : "";
}

/**
 * @param files bundles as `{ name, signature }`; signature is null when unsigned.
 * @returns the manifest, or null when no bundle was signed.
 */
export function buildManifest({ version, baseUrl, files, notes, pubDate }) {
  const platforms = {};
  const base = baseUrl.replace(/\/+$/, "");
  for (const f of files) {
    if (!f.signature) continue;
    const keys = platformsFor(f.name);
    if (!keys) continue;
    for (const key of keys) {
      platforms[key] = {
        signature: f.signature,
        url: `${base}/${encodeURIComponent(f.name)}`,
      };
    }
  }
  if (Object.keys(platforms).length === 0) return null;
  return { version, notes, pub_date: pubDate, platforms };
}

function main([dir, version, baseUrl]) {
  if (!dir || !version || !baseUrl) {
    console.error("usage: updater-manifest.mjs <bundles-dir> <version> <download-base-url>");
    process.exit(2);
  }
  const names = readdirSync(dir);
  const files = names
    .filter((n) => platformsFor(n))
    .map((name) => {
      const sig = join(dir, `${name}.sig`);
      return {
        name,
        signature: existsSync(sig) ? readFileSync(sig, "utf8").trim() : null,
      };
    });
  const changelog = JSON.parse(
    readFileSync(new URL("../src/changelog.json", import.meta.url), "utf8")
  );
  const manifest = buildManifest({
    version,
    baseUrl,
    files,
    notes: notesFor(changelog, version),
    pubDate: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
  });
  const output = process.env.GITHUB_OUTPUT;
  if (!manifest) {
    console.log("No signed bundles: no latest.json, and in-app updates won't see this release.");
    if (output) appendFileSync(output, "written=false\n");
    return;
  }
  for (const f of files) {
    if (!f.signature) console.log(`::warning::${f.name} has no signature, so it isn't in latest.json`);
  }
  writeFileSync(join(dir, "latest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`latest.json: ${Object.keys(manifest.platforms).join(", ")}`);
  if (output) appendFileSync(output, "written=true\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
