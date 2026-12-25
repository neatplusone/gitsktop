import { describe, expect, it } from "vitest";
import type { RepoHooksStatus } from "../types";
import { foreignHooks, hooksHeadline, hooksSource } from "./hooksSummary";

const base: RepoHooksStatus = {
  mode: "ask",
  hooks_dir: "/r/.git/hooks",
  hooks_path: null,
  fsmonitor: null,
  active: [],
  users_own_hooks: false,
  uses_lfs: false,
  oversize: false,
  fingerprint: "fp",
  allowed: false,
  lapsed: false,
  blocked: false,
};

describe("hooksSummary", () => {
  it("leaves out stock LFS hooks and the user's own", () => {
    const s = {
      ...base,
      active: [
        { name: "pre-commit", size: 10, lfs_stock: false },
        { name: "pre-push", size: 10, lfs_stock: true },
      ],
    };
    expect(foreignHooks(s)).toEqual(["pre-commit"]);
    expect(foreignHooks({ ...s, users_own_hooks: true })).toEqual([]);
  });

  it("says where hooks come from", () => {
    expect(hooksSource(base)).toBe("in .git/hooks");
    expect(
      hooksSource({ ...base, hooks_path: { value: ".beads/hooks", scope: "local", origin: "" } })
    ).toBe("from .beads/hooks via core.hooksPath (the repository's config)");
  });

  it("headlines blocked hooks, a lapse, and fsmonitor, and is quiet otherwise", () => {
    const hooks = [
      { name: "pre-commit", size: 1, lfs_stock: false },
      { name: "commit-msg", size: 1, lfs_stock: false },
    ];
    expect(hooksHeadline({ ...base, active: hooks })).toBeNull();
    expect(hooksHeadline({ ...base, active: hooks, blocked: true })).toBe(
      "2 hooks blocked: pre-commit, commit-msg"
    );
    expect(hooksHeadline({ ...base, mode: "off", active: hooks, blocked: true })).toBe(
      "2 hooks not running: pre-commit, commit-msg"
    );
    expect(hooksHeadline({ ...base, active: hooks, blocked: true, lapsed: true })).toMatch(/changed/);
    expect(
      hooksHeadline({ ...base, blocked: true, fsmonitor: { value: "x", scope: "local", origin: "" } })
    ).toMatch(/fsmonitor/);
  });
});
