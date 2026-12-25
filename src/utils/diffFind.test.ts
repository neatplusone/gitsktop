import { describe, expect, it } from "vitest";
import { findInRows } from "./diffFind";

describe("findInRows", () => {
  it("finds nothing for an empty query", () => {
    expect(findInRows([{ key: "a", text: "x" }], "").matches).toEqual([]);
  });

  it("orders matches by row, then position, ignoring case", () => {
    const { matches, marksByKey } = findInRows(
      [
        { key: "a", text: "Foo foo" },
        { key: "b", text: "bar" },
        { key: "c", text: "FOO" },
      ],
      "foo"
    );
    expect(matches).toEqual([
      { key: "a", mark: 0 },
      { key: "a", mark: 1 },
      { key: "c", mark: 0 },
    ]);
    expect(marksByKey.get("a")).toEqual([
      { start: 0, end: 3 },
      { start: 4, end: 7 },
    ]);
    expect(marksByKey.has("b")).toBe(false);
  });

  it("takes the query literally", () => {
    for (const q of ["a.b", "(", "[x", "a+", "\\", "-", "/"]) {
      const { matches } = findInRows([{ key: "k", text: `zz${q}zz axb` }], q);
      expect(matches).toHaveLength(1);
    }
  });

  it("keeps offsets right where lowercasing would change the length", () => {
    const { marksByKey } = findInRows([{ key: "k", text: "İİ needle" }], "needle");
    expect(marksByKey.get("k")).toEqual([{ start: 3, end: 9 }]);
  });
});
