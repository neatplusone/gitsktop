import { describe, expect, it } from "vitest";
import { checksNotice, longOpNotice, LONG_OP_MS } from "./shellNotifications";

const s = (state: string | null, key = "repo#1@abc") => ({ key, state });

describe("checksNotice", () => {
  it("fires when pending resolves while unfocused", () => {
    expect(checksNotice(s("pending"), s("success"), false, "PR")?.title).toBe("Checks passed");
    expect(checksNotice(s("pending"), s("failure"), false, "PR")?.title).toBe("Checks failed");
  });
  it("is quiet while focused", () => {
    expect(checksNotice(s("pending"), s("failure"), true, "PR")).toBeNull();
  });
  it("needs a real transition", () => {
    expect(checksNotice(null, s("failure"), false, "PR")).toBeNull();
    expect(checksNotice(s("failure"), s("failure"), false, "PR")).toBeNull();
    expect(checksNotice(s("pending"), s("pending"), false, "PR")).toBeNull();
    expect(checksNotice(s("pending"), s(null), false, "PR")).toBeNull();
  });
  it("doesn't mistake a switch to another branch or a new push for a result", () => {
    expect(checksNotice(s("pending"), s("success", "other"), false, "PR")).toBeNull();
  });
});

describe("longOpNotice", () => {
  it("fires for a long operation finishing while unfocused", () => {
    expect(longOpNotice("push", LONG_OP_MS, false, false, "r")?.title).toBe("Push finished");
    expect(longOpNotice("pull", LONG_OP_MS, false, true, "r")?.title).toBe("Pull failed");
  });
  it("is quiet for short ones and while focused", () => {
    expect(longOpNotice("push", LONG_OP_MS - 1, false, false, "r")).toBeNull();
    expect(longOpNotice("push", LONG_OP_MS, true, false, "r")).toBeNull();
  });
});
