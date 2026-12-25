import { describe, expect, it } from "vitest";
import type { GitProbeStatus, LfsStatus } from "../types";
import {
  lfsBannerMode,
  lfsBlockedReason,
  lfsInstallHint,
  lfsTrackCommands,
  needsUnstagedConsent,
} from "./lfs";

const probe = (over: Partial<GitProbeStatus>): GitProbeStatus => ({
  ok: true,
  version: "git version 2.43.0",
  reason: null,
  version_parts: [2, 43, 0],
  too_old: false,
  min_version: "2.23",
  unsupported: [],
  git_lfs_version: "git-lfs/3.6.1",
  ...over,
});

const lfs = (over: Partial<LfsStatus>): LfsStatus => ({
  installed: true,
  version: "git-lfs/3.6.1",
  uses_lfs: true,
  hooks_installed: true,
  filter_configured: true,
  mismatch: "none",
  patterns: [],
  ...over,
});

describe("lfsBlockedReason", () => {
  it("blocks only when git runs and git-lfs doesn't", () => {
    expect(lfsBlockedReason(probe({ git_lfs_version: null }))).toMatch(/isn't installed/);
    expect(lfsBlockedReason(probe({}))).toBeNull();
    expect(lfsBlockedReason(null)).toBeNull();
    expect(lfsBlockedReason(probe({ ok: false, git_lfs_version: null }))).toBeNull();
  });
});

describe("lfsBannerMode", () => {
  it("says nothing in a repository that doesn't use LFS", () => {
    expect(lfsBannerMode(lfs({ uses_lfs: false }), "missing")).toBeNull();
    expect(lfsBannerMode(null, "missing")).toBeNull();
  });
  it("prefers the missing tool over the setup it would need", () => {
    expect(lfsBannerMode(lfs({ mismatch: "attributes_without_setup" }), "x")).toBe("missing");
  });
  it("offers setup on a mismatch, and only then", () => {
    expect(lfsBannerMode(lfs({ mismatch: "attributes_without_setup" }), null)).toBe("setup");
    expect(lfsBannerMode(lfs({}), null)).toBeNull();
  });
});

describe("lfsInstallHint", () => {
  it("names the distro's package manager and never privilege tooling beyond sudo", () => {
    expect(lfsInstallHint("debian")).toContain("apt install git-lfs");
    expect(lfsInstallHint("unknown")).toContain("git-lfs.com");
    expect(lfsInstallHint("fedora")).not.toContain("pkexec");
  });
});

describe("needsUnstagedConsent", () => {
  it("covers both the files and .gitattributes", () => {
    const clean = { path: "a", unstaged: false };
    expect(needsUnstagedConsent({ files: [clean], attributes_unstaged: false })).toBe(false);
    expect(needsUnstagedConsent({ files: [clean], attributes_unstaged: true })).toBe(true);
    expect(
      needsUnstagedConsent({ files: [{ path: "b", unstaged: true }], attributes_unstaged: false })
    ).toBe(true);
  });
});

describe("lfsTrackCommands", () => {
  it("is local only and quotes what needs it", () => {
    const cmds = lfsTrackCommands(["a/b.bin", "it's big.bin"]);
    expect(cmds[0]).toBe("git lfs install --local");
    expect(cmds[1]).toBe(`git lfs track --filename -- a/b.bin 'it'\\''s big.bin'`);
    expect(cmds.join("\n")).not.toContain("--global");
  });
});
