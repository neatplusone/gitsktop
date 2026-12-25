import { afterEach, describe, expect, it } from "vitest";
import { armHooksOnce, clearHooksOnce, peekHooksOnce, subscribeHooksOnce, takeHooksOnce } from "./hooksOnce";

afterEach(() => clearHooksOnce());

describe("hooksOnce", () => {
  it("is spent by the matching operation only, and only once", () => {
    armHooksOnce({ path: "/r", fingerprint: "fp", op: "push" });
    expect(takeHooksOnce("/r", "commit")).toBeNull();
    expect(takeHooksOnce("/other", "push")).toBeNull();
    expect(takeHooksOnce("/r", "push")).toBe("fp");
    expect(takeHooksOnce("/r", "push")).toBeNull();
  });

  it("re-arming replaces the previous one and notifies", () => {
    let calls = 0;
    const off = subscribeHooksOnce(() => calls++);
    armHooksOnce({ path: "/a", fingerprint: "1", op: "commit" });
    armHooksOnce({ path: "/b", fingerprint: "2", op: "commit" });
    expect(peekHooksOnce()?.path).toBe("/b");
    clearHooksOnce();
    clearHooksOnce();
    off();
    expect(calls).toBe(3);
  });
});
