import { describe, expect, it } from "vitest";
import { shellShortcut } from "./appShortcuts";

const k = (key: string, extra: Partial<{ shiftKey: boolean; altKey: boolean; metaKey: boolean; ctrlKey: boolean }> = {}) => ({
  key,
  ctrlKey: true,
  shiftKey: false,
  altKey: false,
  metaKey: false,
  ...extra,
});

describe("shellShortcut", () => {
  it("maps each combination", () => {
    expect(shellShortcut(k("="))).toBe("zoom-in");
    expect(shellShortcut(k("+", { shiftKey: true }))).toBe("zoom-in");
    expect(shellShortcut(k("-"))).toBe("zoom-out");
    expect(shellShortcut(k("0"))).toBe("zoom-reset");
    expect(shellShortcut(k("t"))).toBe("repo-list");
    expect(shellShortcut(k("b"))).toBe("branches");
    expect(shellShortcut(k("g"))).toBe("summary");
    expect(shellShortcut(k("9"))).toBe("pane-grow");
    expect(shellShortcut(k("8"))).toBe("pane-shrink");
  });

  it("leaves Ctrl+Shift+T to Fetch", () => {
    expect(shellShortcut(k("T", { shiftKey: true }))).toBeNull();
  });

  it("leaves the tab shortcuts, plain keys and other modifiers alone", () => {
    expect(shellShortcut(k("1"))).toBeNull();
    expect(shellShortcut(k("2"))).toBeNull();
    expect(shellShortcut(k("t", { ctrlKey: false }))).toBeNull();
    expect(shellShortcut(k("t", { altKey: true }))).toBeNull();
    expect(shellShortcut(k("t", { metaKey: true }))).toBeNull();
  });
});
