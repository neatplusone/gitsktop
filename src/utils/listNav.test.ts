import { describe, expect, it } from "vitest";
import { flattenRows, isNavKey, nextPath, pathAtIndex } from "./listNav";

const row = (path: string) => ({ path });

describe("flattenRows", () => {
  it("follows section order, not the order of the status output", () => {
    expect(
      flattenRows({
        conflicted: [row("c")],
        staged: [row("s1"), row("s2")],
        stagedAndUnstaged: [row("b")],
        unstaged: [row("u")],
        untracked: [row("t")],
      })
    ).toEqual(["c", "s1", "s2", "b", "u", "t"]);
  });
});

describe("nextPath", () => {
  const order = ["a", "b", "c"];

  it("moves one row at a time", () => {
    expect(nextPath(order, "a", "ArrowDown")).toBe("b");
    expect(nextPath(order, "c", "ArrowUp")).toBe("b");
  });

  it("stops at the ends instead of wrapping", () => {
    expect(nextPath(order, "c", "ArrowDown")).toBe("c");
    expect(nextPath(order, "a", "ArrowUp")).toBe("a");
  });

  it("jumps with Home and End", () => {
    expect(nextPath(order, "b", "Home")).toBe("a");
    expect(nextPath(order, "b", "End")).toBe("c");
  });

  it("enters the list from the near end when nothing is current", () => {
    expect(nextPath(order, null, "ArrowDown")).toBe("a");
    expect(nextPath(order, null, "ArrowUp")).toBe("c");
    expect(nextPath(order, "gone", "ArrowDown")).toBe("a");
  });

  it("has nowhere to go in an empty list", () => {
    expect(nextPath([], "a", "End")).toBeNull();
  });
});

describe("pathAtIndex", () => {
  it("falls to the same index, then to the last row", () => {
    expect(pathAtIndex(["a", "c"], 1)).toBe("c");
    expect(pathAtIndex(["a"], 1)).toBe("a");
    expect(pathAtIndex([], 1)).toBeNull();
  });
});

describe("isNavKey", () => {
  it("leaves other keys alone", () => {
    expect(isNavKey("ArrowDown")).toBe(true);
    expect(isNavKey("ArrowLeft")).toBe(false);
    expect(isNavKey(" ")).toBe(false);
  });
});
