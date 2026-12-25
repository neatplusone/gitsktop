import { describe, expect, it } from "vitest";
import { buildManifest, notesFor, platformsFor } from "./updater-manifest.mjs";

const base = "https://forge.example/o/r/releases/download/v1.2.3";
const manifest = (files) =>
  buildManifest({ version: "1.2.3", baseUrl: base, files, notes: "n", pubDate: "d" });

describe("platformsFor", () => {
  it("maps the bundles Tauri names", () => {
    expect(platformsFor("Gitsktop_1.2.3_amd64.AppImage")).toContain("linux-x86_64-appimage");
    expect(platformsFor("Gitsktop_1.2.3_aarch64.AppImage")).toContain("linux-aarch64-appimage");
    expect(platformsFor("Gitsktop_1.2.3_x64-setup.exe")).toContain("windows-x86_64-nsis");
  });

  it("never offers an update to a deb or rpm install", () => {
    expect(platformsFor("gitsktop_1.2.3_amd64.deb")).toBeNull();
    expect(platformsFor("gitsktop-1.2.3-1.x86_64.rpm")).toBeNull();
  });
});

describe("buildManifest", () => {
  it("writes nothing when nothing was signed, as without the secret", () => {
    expect(manifest([{ name: "Gitsktop_1.2.3_amd64.AppImage", signature: null }])).toBeNull();
    expect(manifest([])).toBeNull();
  });

  it("lists signed bundles under both keys, with an absolute URL", () => {
    const m = manifest([{ name: "Gitsktop_1.2.3_amd64.AppImage", signature: "SIG" }]);
    const want = { signature: "SIG", url: `${base}/Gitsktop_1.2.3_amd64.AppImage` };
    expect(m.platforms["linux-x86_64-appimage"]).toEqual(want);
    expect(m.platforms["linux-x86_64"]).toEqual(want);
    expect(m.version).toBe("1.2.3");
  });

  it("leaves out an unsigned bundle rather than publishing a bad entry", () => {
    const m = manifest([
      { name: "Gitsktop_1.2.3_amd64.AppImage", signature: "SIG" },
      { name: "Gitsktop_1.2.3_x64-setup.exe", signature: null },
    ]);
    expect(m.platforms["windows-x86_64"]).toBeUndefined();
  });

  it("escapes a name in the URL", () => {
    const m = manifest([{ name: "Git sktop_1.2.3_amd64.AppImage", signature: "S" }]);
    expect(m.platforms["linux-x86_64"].url).toContain("Git%20sktop");
  });
});

describe("notesFor", () => {
  it("is a markdown list, or empty for an unknown version", () => {
    const log = [{ version: "1.0.0", date: "d", notes: ["a", "b"] }];
    expect(notesFor(log, "1.0.0")).toBe("- a\n- b");
    expect(notesFor(log, "9.9.9")).toBe("");
  });
});
