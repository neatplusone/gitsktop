import { describe, expect, it } from "vitest";
import type { BranchCompare, CommitSummary } from "../types";
import { compareNotices, pickCompareFile } from "./branchCompare";

const commit = {} as CommitSummary;

function cmp(extra: Partial<BranchCompare> = {}): BranchCompare {
  return {
    base_sha: "b",
    head_sha: "h",
    merge_base: "m",
    ahead: [commit],
    behind: [],
    ahead_total: 1,
    behind_total: 0,
    diff: { sha: "h", files: [] },
    ...extra,
  };
}

describe("compareNotices", () => {
  it("has nothing to say about an ordinary comparison", () => {
    expect(compareNotices(cmp(), "main", "topic")).toEqual([]);
  });

  it("says when both are the same commit", () => {
    const notes = compareNotices(
      cmp({ base_sha: "x", head_sha: "x", merge_base: "x", ahead: [], ahead_total: 0 }),
      "main",
      "topic"
    );
    expect(notes).toEqual(["main and topic point at the same commit."]);
  });

  it("says when there's no merge base", () => {
    expect(compareNotices(cmp({ merge_base: null }), "main", "x")[0]).toContain("unrelated");
  });

  it("says when head has nothing new", () => {
    expect(compareNotices(cmp({ ahead: [], ahead_total: 0 }), "main", "x")).toEqual([
      "x has nothing that main doesn't.",
    ]);
  });

  it("says when a list was cut short, on either side", () => {
    const notes = compareNotices(
      cmp({ ahead_total: 900, behind: [commit], behind_total: 2 }),
      "main",
      "x"
    );
    expect(notes).toEqual([
      "Showing the newest 1 of 900 commits ahead.",
      "Showing the newest 1 of 2 commits behind.",
    ]);
  });
});

describe("pickCompareFile", () => {
  it("keeps the open file, else takes the first", () => {
    expect(pickCompareFile(["a", "b"], "b")).toBe("b");
    expect(pickCompareFile(["a", "b"], "gone")).toBe("a");
    expect(pickCompareFile(["a"], null)).toBe("a");
    expect(pickCompareFile([], "a")).toBeNull();
  });
});
