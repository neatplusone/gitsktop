import { describe, expect, it } from "vitest";
import type { Workspace, WorkspaceRepo } from "../types";
import { findRepoEntry, resolveEditor } from "./effectiveEditor";

function ws(id: string, repos: Partial<WorkspaceRepo>[]): Workspace {
  return { id, repositories: repos } as unknown as Workspace;
}

describe("resolveEditor", () => {
  const prefs = { external_editor: "code" };

  it("prefers the repository's override", () => {
    expect(resolveEditor(prefs, { external_editor: "vim" })).toBe("vim");
  });

  it("inherits with no override, no entry, or a blank one", () => {
    expect(resolveEditor(prefs, { external_editor: null })).toBe("code");
    expect(resolveEditor(prefs, {})).toBe("code");
    expect(resolveEditor(prefs, null)).toBe("code");
    expect(resolveEditor(prefs, { external_editor: "   " })).toBe("code");
  });

  it("is null when neither is set", () => {
    expect(resolveEditor({ external_editor: null }, null)).toBeNull();
    expect(resolveEditor({ external_editor: "" }, null)).toBeNull();
  });
});

describe("findRepoEntry", () => {
  const a = { path: "/r", external_editor: "a" };
  const b = { path: "/r", external_editor: "b" };
  const all = [ws("one", [a]), ws("two", [b]), ws("three", [])];

  it("prefers the active workspace's membership", () => {
    expect(findRepoEntry(all, "two", "/r")).toBe(b);
  });

  it("falls back to the first membership", () => {
    expect(findRepoEntry(all, "three", "/r")).toBe(a);
    expect(findRepoEntry(all, null, "/r")).toBe(a);
  });

  it("finds nothing for an unknown or absent path", () => {
    expect(findRepoEntry(all, "one", "/other")).toBeNull();
    expect(findRepoEntry(all, "one", null)).toBeNull();
  });
});
