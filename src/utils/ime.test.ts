import { describe, expect, it } from "vitest";
import { isComposingEvent } from "./ime";

describe("isComposingEvent", () => {
  it("reads composition off React's synthetic event", () => {
    expect(isComposingEvent({ nativeEvent: { isComposing: true } })).toBe(true);
    expect(isComposingEvent({ nativeEvent: { isComposing: false } })).toBe(
      false
    );
  });

  it("reads composition off a native event with no wrapper", () => {
    // A listener added with addEventListener gets the native event directly.
    expect(isComposingEvent({ isComposing: true })).toBe(true);
    expect(isComposingEvent({ isComposing: false })).toBe(false);
  });

  it("honours the legacy keyCode 229 signal", () => {
    // Older WebKit reports composition only this way, which is why the check
    // is not simply `isComposing`.
    expect(isComposingEvent({ nativeEvent: { keyCode: 229 } })).toBe(true);
    expect(isComposingEvent({ keyCode: 229 })).toBe(true);
  });

  it("is false for an ordinary keypress", () => {
    expect(isComposingEvent({ nativeEvent: { keyCode: 13 } })).toBe(false);
    expect(isComposingEvent({})).toBe(false);
    expect(isComposingEvent({ nativeEvent: {} })).toBe(false);
  });

  it("requires isComposing to be exactly true, not merely truthy", () => {
    // Guards against a host that reports a string or a number here: a loose
    // check would swallow every keypress and make the field unusable.
    expect(isComposingEvent({ isComposing: 1 as unknown as boolean })).toBe(
      false
    );
  });
});
