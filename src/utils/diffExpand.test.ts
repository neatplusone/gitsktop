import { describe, expect, it } from "vitest";
import type { DiffHunk, DiffLine } from "../types";
import { blobLines, blobMatchesHunks, computeGaps, revealGap } from "./diffExpand";

const hunk = (
  old_start: number,
  old_lines: number,
  new_start: number,
  new_lines: number,
  lines: DiffLine[] = []
): DiffHunk => ({ header: "@@", old_start, old_lines, new_start, new_lines, lines });

describe("computeGaps", () => {
  it("finds the lines before, between and after hunks", () => {
    expect(computeGaps([hunk(5, 2, 5, 3), hunk(20, 1, 21, 1)])).toEqual([
      { index: 0, position: "leading", firstLine: 1, firstOldLine: 1, count: 4 },
      { index: 1, position: "between", firstLine: 8, firstOldLine: 7, count: 13 },
      { index: 2, position: "trailing", firstLine: 22, firstOldLine: 21, count: null },
    ]);
  });

  it("has no gap where hunks touch or start the file", () => {
    expect(computeGaps([hunk(1, 2, 1, 2), hunk(3, 1, 3, 1)]).map((g) => g.position)).toEqual([
      "trailing",
    ]);
  });

  it("reads a zero-length side as the line before the hunk", () => {
    // @@ -5,0 +6,2 @@ inserts after old line 5; lines 1-5 are hidden.
    const gaps = computeGaps([hunk(5, 0, 6, 2), hunk(10, 1, 12, 1)]);
    expect(gaps[0]).toMatchObject({ firstLine: 1, count: 5 });
    expect(gaps[1]).toMatchObject({ firstLine: 8, count: 4 });
  });

  it("drops a gap whose sides disagree, rather than guessing", () => {
    expect(computeGaps([hunk(5, 1, 9, 1)]).map((g) => g.position)).toEqual(["trailing"]);
  });

  it("has no tail once the new side reaches end of file", () => {
    const last = hunk(1, 1, 1, 1, [{ kind: "add", content: "x", no_newline: true }]);
    expect(computeGaps([last])).toEqual([]);
    const oldOnly = hunk(1, 1, 1, 1, [{ kind: "del", content: "x", no_newline: true }]);
    expect(computeGaps([oldOnly])).toHaveLength(1);
  });

  it("has nothing for a diff with no hunks", () => {
    expect(computeGaps([])).toEqual([]);
  });
});

describe("blobLines", () => {
  it("treats a final newline as ending a line", () => {
    expect(blobLines("a\nb\n")).toEqual(["a", "b"]);
    expect(blobLines("a\nb")).toEqual(["a", "b"]);
    expect(blobLines("a\n\n")).toEqual(["a", ""]);
  });
});

describe("blobMatchesHunks", () => {
  const h = hunk(2, 2, 2, 2, [
    { kind: "context", content: "two" },
    { kind: "del", content: "gone" },
    { kind: "add", content: "three" },
  ]);

  it("accepts the file the hunks came from", () => {
    expect(blobMatchesHunks([h], ["one", "two", "three"], false)).toBe(true);
  });

  it("refuses a file that has moved or shrunk", () => {
    expect(blobMatchesHunks([h], ["zero", "one", "two", "three"], false)).toBe(false);
    expect(blobMatchesHunks([h], ["one"], false)).toBe(false);
  });

  it("ignores a carriage return the diff may have normalised", () => {
    expect(blobMatchesHunks([h], ["one", "two\r", "three\r"], false)).toBe(true);
  });

  it("ignores whitespace only when the diff did", () => {
    const lines = ["one", "  two", "three"];
    expect(blobMatchesHunks([h], lines, false)).toBe(false);
    expect(blobMatchesHunks([h], lines, true)).toBe(true);
  });
});

describe("revealGap", () => {
  const lines = Array.from({ length: 10 }, (_, i) => `l${i + 1}`);
  const gap = { index: 1, position: "between" as const, firstLine: 3, firstOldLine: 2, count: 5 };
  const nos = (rows: { lineNo: number }[]) => rows.map((r) => r.lineNo);

  it("numbers each revealed row on both sides", () => {
    const b = revealGap(gap, { top: 1, bottom: 1 }, lines);
    expect(b.top[0]).toMatchObject({ lineNo: 3, oldLineNo: 2 });
    expect(b.bottom[0]).toMatchObject({ lineNo: 7, oldLineNo: 6 });
  });

  it("reveals from each edge towards the middle", () => {
    const b = revealGap(gap, { top: 1, bottom: 2 }, lines);
    expect(nos(b.top)).toEqual([3]);
    expect(nos(b.bottom)).toEqual([6, 7]);
    expect(b.hidden).toBe(2);
    expect(b.bottom[0].content).toBe("l6");
  });

  it("never shows a line twice when the edges meet", () => {
    const b = revealGap(gap, { top: 4, bottom: 4 }, lines);
    expect([...nos(b.top), ...nos(b.bottom)]).toEqual([3, 4, 5, 6, 7]);
    expect(b.hidden).toBe(0);
  });

  it("shows nothing until the file has been read", () => {
    expect(revealGap(gap, { top: 2, bottom: 0 }, null)).toEqual({
      gap,
      top: [],
      bottom: [],
      hidden: 5,
    });
  });

  it("learns the tail's length from the file", () => {
    const tail = { index: 2, position: "trailing" as const, firstLine: 9, firstOldLine: 9, count: null };
    expect(revealGap(tail, undefined, null).hidden).toBeNull();
    const b = revealGap(tail, { top: Infinity, bottom: 0 }, lines);
    expect(nos(b.top)).toEqual([9, 10]);
    expect(b.hidden).toBe(0);
    expect(revealGap({ ...tail, firstLine: 11 }, undefined, lines).hidden).toBe(0);
  });
});
