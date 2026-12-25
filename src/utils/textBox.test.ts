import { describe, expect, it } from "vitest";
import { clampNumeric, keyIntent, type KeyLike } from "./textBox";

/** A keydown as React hands it over, with composition state in nativeEvent. */
function key(k: string, extra: Partial<KeyLike> = {}): KeyLike {
  return { key: k, nativeEvent: { isComposing: false }, ...extra };
}

describe("keyIntent", () => {
  it("reads a plain Enter as submit and Escape as cancel", () => {
    expect(keyIntent(key("Enter"))).toBe("submit");
    expect(keyIntent(key("Escape"))).toBe("cancel");
  });

  it("ignores keys that mean neither", () => {
    for (const k of ["a", "Tab", "ArrowDown", " ", "Backspace"]) {
      expect(keyIntent(key(k))).toBeNull();
    }
  });

  it("never submits or cancels mid-composition", () => {
    // The Enter that accepts an IME candidate, and the Escape that dismisses
    // the candidate popup. Acting on either is the bug this exists to stop.
    const composing = { nativeEvent: { isComposing: true } };
    expect(keyIntent(key("Enter", composing))).toBeNull();
    expect(keyIntent(key("Escape", composing))).toBeNull();
  });

  it("honours the legacy keyCode 229 composition signal", () => {
    // Older WebKit reports composition only this way.
    expect(
      keyIntent(key("Enter", { nativeEvent: { keyCode: 229 } }))
    ).toBeNull();
  });

  it("reads composition off a native event with no nativeEvent wrapper", () => {
    expect(keyIntent({ key: "Enter", isComposing: true })).toBeNull();
    expect(keyIntent({ key: "Enter", isComposing: false })).toBe("submit");
  });

  it("leaves a modified Enter to whoever bound the shortcut", () => {
    // Ctrl/Cmd+Enter is the commit shortcut; Shift+Enter is newline.
    expect(keyIntent(key("Enter", { ctrlKey: true }))).toBeNull();
    expect(keyIntent(key("Enter", { metaKey: true }))).toBeNull();
    expect(keyIntent(key("Enter", { altKey: true }))).toBeNull();
    expect(keyIntent(key("Enter", { shiftKey: true }))).toBeNull();
  });

  it("still cancels on a modified Escape", () => {
    // No shortcut in the app binds a modified Escape, and a user holding a
    // modifier from a previous chord still means to back out.
    expect(keyIntent(key("Escape", { shiftKey: true }))).toBe("cancel");
  });

  it("does not treat Enter as submit in a multiline field", () => {
    expect(keyIntent(key("Enter"), { multiline: true })).toBeNull();
    // Escape must still back out of a textarea.
    expect(keyIntent(key("Escape"), { multiline: true })).toBe("cancel");
  });
});

describe("clampNumeric", () => {
  it("clamps into range", () => {
    expect(clampNumeric("14", 8, 32)).toBe(14);
    expect(clampNumeric("2", 8, 32)).toBe(8);
    expect(clampNumeric("99", 8, 32)).toBe(32);
  });

  it("returns null rather than a floor for a value that is not one yet", () => {
    // The distinction that made small sizes typable: an empty or junk box is
    // not a request to store the minimum.
    expect(clampNumeric("", 8, 32)).toBeNull();
    expect(clampNumeric("   ", 8, 32)).toBeNull();
    expect(clampNumeric("abc", 8, 32)).toBeNull();
    expect(clampNumeric("1e", 8, 32)).toBeNull();
    expect(clampNumeric("Infinity", 8, 32)).toBeNull();
    expect(clampNumeric("NaN", 8, 32)).toBeNull();
  });

  it("rounds, tolerates surrounding space, and accepts a negative below min", () => {
    expect(clampNumeric(" 12.6 ", 8, 32)).toBe(13);
    expect(clampNumeric("-5", 8, 32)).toBe(8);
  });
});
