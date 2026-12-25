import { describe, expect, it } from "vitest";
import type { DiffHunk, DiffLine, FileDiff } from "../types";
import {
  EMPTY_SELECTION,
  countSelection,
  isLineSelected,
  lineKey,
  lineStagingBlocked,
  newlinePartners,
  selectableLines,
  setLine,
  setRange,
  stepLine,
  toHunkSelections,
} from "./lineSelection";

const ctx = (content: string): DiffLine => ({ kind: "context", content });
const add = (content: string, no_newline = false): DiffLine => ({
  kind: "add",
  content,
  no_newline,
});
const del = (content: string, no_newline = false): DiffLine => ({
  kind: "del",
  content,
  no_newline,
});

function hunk(lines: DiffLine[], old_lines = 5): DiffHunk {
  return {
    header: "@@",
    old_start: 1,
    old_lines,
    new_start: 1,
    new_lines: 5,
    lines,
  };
}

function file(hunks: DiffHunk[], is_binary = false): FileDiff {
  return { path: "f", old_path: null, status: "modified", hunks, is_binary };
}

const hunks = [
  hunk([ctx("a"), del("b"), add("B"), ctx("c")]),
  hunk([add("d"), ctx("e"), del("f")]),
];

describe("selectableLines", () => {
  it("lists changed lines across hunks and skips context", () => {
    expect(selectableLines(hunks)).toEqual([
      { hunk: 0, line: 1 },
      { hunk: 0, line: 2 },
      { hunk: 1, line: 0 },
      { hunk: 1, line: 2 },
    ]);
  });
});

describe("setRange", () => {
  it("covers both directions and crosses hunks", () => {
    const a = { hunk: 0, line: 2 };
    const b = { hunk: 1, line: 2 };
    const down = setRange(hunks, EMPTY_SELECTION, a, b, true);
    const up = setRange(hunks, EMPTY_SELECTION, b, a, true);
    expect([...down].sort()).toEqual(["0:2", "1:0", "1:2"]);
    expect([...up].sort()).toEqual(["0:2", "1:0", "1:2"]);
  });

  it("works from a base, so a drag can shrink back", () => {
    const base = setLine(hunks, EMPTY_SELECTION, { hunk: 0, line: 1 }, true);
    const far = setRange(hunks, base, { hunk: 0, line: 2 }, { hunk: 1, line: 2 }, true);
    const near = setRange(hunks, base, { hunk: 0, line: 2 }, { hunk: 0, line: 2 }, true);
    expect(far.size).toBe(4);
    expect([...near].sort()).toEqual(["0:1", "0:2"]);
  });

  it("can deselect", () => {
    const all = setRange(hunks, EMPTY_SELECTION, { hunk: 0, line: 1 }, { hunk: 1, line: 2 }, true);
    const less = setRange(hunks, all, { hunk: 0, line: 2 }, { hunk: 1, line: 0 }, false);
    expect([...less].sort()).toEqual(["0:1", "1:2"]);
  });

  it("ignores a position that isn't selectable", () => {
    expect(
      setRange(hunks, EMPTY_SELECTION, { hunk: 0, line: 0 }, { hunk: 0, line: 2 }, true)
    ).toBe(EMPTY_SELECTION);
  });
});

describe("a very large replacement", () => {
  // Counts reads rather than timing, so it can't flake on a slow machine. A scan
  // of the change block per selected line reads `kind` n² times: 1.6 billion here.
  const N = 40_000;
  function counted() {
    let reads = 0;
    const lines = Array.from({ length: N }, (_, i) => {
      const line = i < N / 2 ? del(`old ${i}`) : add(`new ${i}`);
      const { kind } = line;
      return Object.defineProperty(line, "kind", {
        get: () => {
          reads++;
          return kind;
        },
      }) as DiffLine;
    });
    return { h: [hunk(lines)], reads: () => reads };
  }

  it("selects in linear work", () => {
    const { h, reads } = counted();
    const sel = setRange(
      h,
      EMPTY_SELECTION,
      { hunk: 0, line: 0 },
      { hunk: 0, line: N - 1 },
      true
    );
    expect(sel.size).toBe(N);
    expect(reads()).toBeLessThan(10 * N);
  });

  it("still pairs a marked line at the end of the block", () => {
    const lines = [
      ...Array.from({ length: 2_000 }, (_, i) => del(`old ${i}`)),
      del("x", true),
      ...Array.from({ length: 2_000 }, (_, i) => add(`new ${i}`)),
      add("x"),
    ];
    const h = [hunk(lines)];
    const sel = setRange(h, EMPTY_SELECTION, { hunk: 0, line: 2_000 }, { hunk: 0, line: 2_000 }, true);
    expect([...sel].sort()).toEqual(["0:2000", "0:4001"]);
  });
});

describe("newline pairs", () => {
  const pair = [hunk([ctx("a"), del("x", true), add("x")])];

  it("finds the other half whichever side has the marker", () => {
    expect(newlinePartners(pair[0], 1)).toEqual([2]);
    expect(newlinePartners(pair[0], 2)).toEqual([1]);
    const other = hunk([del("x"), add("x", true)]);
    expect(newlinePartners(other, 0)).toEqual([1]);
  });

  it("selects and deselects both", () => {
    const on = setLine(pair, EMPTY_SELECTION, { hunk: 0, line: 1 }, true);
    expect([...on].sort()).toEqual(["0:1", "0:2"]);
    expect(setLine(pair, on, { hunk: 0, line: 2 }, false).size).toBe(0);
  });

  it("leaves lines alone when the text differs or both match on newline", () => {
    expect(newlinePartners(hunk([del("x", true), add("y")]), 0)).toEqual([]);
    expect(newlinePartners(hunk([del("x"), add("x")]), 0)).toEqual([]);
  });

  it("stays inside the change block", () => {
    expect(newlinePartners(hunk([del("x", true), ctx("m"), add("x")]), 0)).toEqual([]);
  });
});

describe("stepLine", () => {
  it("skips context and stops at the ends", () => {
    expect(stepLine(hunks, { hunk: 0, line: 2 }, 1)).toEqual({ hunk: 1, line: 0 });
    expect(stepLine(hunks, { hunk: 1, line: 2 }, 1)).toEqual({ hunk: 1, line: 2 });
    expect(stepLine(hunks, { hunk: 0, line: 1 }, -1)).toEqual({ hunk: 0, line: 1 });
  });
});

describe("toHunkSelections", () => {
  it("sends indices with the prefixed text shown, per hunk, in order", () => {
    let sel = setLine(hunks, EMPTY_SELECTION, { hunk: 1, line: 2 }, true);
    sel = setLine(hunks, sel, { hunk: 0, line: 2 }, true);
    sel = setLine(hunks, sel, { hunk: 1, line: 0 }, true);
    expect(toHunkSelections(hunks, sel)).toEqual([
      { hunk_index: 0, line_indices: [2], expected_lines: ["+B"] },
      { hunk_index: 1, line_indices: [0, 2], expected_lines: ["+d", "-f"] },
    ]);
  });

  it("drops a key that doesn't name a changed line", () => {
    expect(toHunkSelections(hunks, new Set([lineKey(0, 0), lineKey(5, 1)]))).toEqual([]);
  });

  it("keeps a deleted `-- x` readable as the backend will see it", () => {
    const h = [hunk([del("-- x")])];
    expect(toHunkSelections(h, new Set(["0:0"]))[0].expected_lines).toEqual(["--- x"]);
  });
});

describe("countSelection", () => {
  it("counts each side", () => {
    const sel = setRange(hunks, EMPTY_SELECTION, { hunk: 0, line: 1 }, { hunk: 1, line: 0 }, true);
    expect(countSelection(hunks, sel)).toEqual({ added: 2, removed: 1 });
    expect(isLineSelected(sel, { hunk: 0, line: 1 })).toBe(true);
    expect(isLineSelected(sel, { hunk: 1, line: 2 })).toBe(false);
  });
});

describe("lineStagingBlocked", () => {
  it("allows a normal text diff and an ordinary new file", () => {
    expect(lineStagingBlocked(file(hunks))).toBe(false);
    expect(lineStagingBlocked(file([hunk([add("a")], 0)]))).toBe(false);
  });

  it("blocks binary, truncated untracked, and submodule diffs", () => {
    expect(lineStagingBlocked(file([], true))).toBe(true);
    expect(
      lineStagingBlocked(file([hunk([add("a"), ctx("… (5 more lines)")], 0)]))
    ).toBe(true);
    expect(
      lineStagingBlocked(
        file([hunk([del("Subproject commit 0123abc"), add("Subproject commit 4567def")])])
      )
    ).toBe(true);
  });
});
