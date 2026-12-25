import { describe, expect, it } from "vitest";
import { pairHunkLines } from "./diffSplit";

const kinds = (...k: string[]) => k.map((kind) => ({ kind }));

describe("pairHunkLines", () => {
  it("puts context on both sides", () => {
    expect(pairHunkLines(kinds("context"))).toEqual([{ left: 0, right: 0 }]);
  });

  it("pairs a change run in order, the longer side against blanks", () => {
    expect(pairHunkLines(kinds("del", "del", "add", "context", "add"))).toEqual([
      { left: 0, right: 2 },
      { left: 1, right: null },
      { left: 3, right: 3 },
      { left: null, right: 4 },
    ]);
  });

  it("pairs an add written before its del, as it's the same run", () => {
    expect(pairHunkLines(kinds("add", "del"))).toEqual([{ left: 1, right: 0 }]);
  });

  it("reaches every changed line exactly once", () => {
    const lines = kinds("context", "del", "add", "add", "context", "del");
    const seen = pairHunkLines(lines).flatMap((p) =>
      p.left === p.right ? [p.left] : [p.left, p.right]
    );
    expect(seen.filter((n) => n !== null).sort()).toEqual([0, 1, 2, 3, 4, 5]);
  });
});
