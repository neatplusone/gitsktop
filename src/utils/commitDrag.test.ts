import { afterEach, describe, expect, it, vi } from "vitest";
import type { CommitSummary } from "../types";
import {
  commitDrag,
  commitDragBlocked,
  commitDropZone,
  resolveCommitDrop,
} from "./commitDrag";

const c = (sha: string, parents: string[]): CommitSummary =>
  ({ sha, short_sha: sha, parents, message: sha, body: "" }) as unknown as CommitSummary;
// Newest first: e is the tip, a is the root.
const rows = [c("e", ["d"]), c("d", ["c"]), c("c", ["b"]), c("b", ["a"]), c("a", [])];
const shas = (l: CommitSummary[]) => l.map((x) => x.sha).join("");

describe("commitDropZone", () => {
  it("splits a row into edges and middle", () => {
    expect(commitDropZone(101, 100, 40)).toBe("before");
    expect(commitDropZone(120, 100, 40)).toBe("on");
    expect(commitDropZone(139, 100, 40)).toBe("after");
  });
});

describe("commitDragBlocked", () => {
  it("refuses while filtered or mid-operation", () => {
    expect(commitDragBlocked("fix", false)).toMatch(/search/);
    expect(commitDragBlocked("", true)).toMatch(/operation/);
    expect(commitDragBlocked("  ", false)).toBeNull();
  });
});

describe("squash drops", () => {
  it("passes the commits oldest first, including a non-adjacent pair", () => {
    const d = resolveCommitDrop(rows, ["e"], "c", "on");
    expect(d?.kind).toBe("squash");
    expect(d?.kind === "squash" && shas(d.commits)).toBe("ce");
  });

  it("refuses neighbours that are on different branches", () => {
    const forked = [c("m", ["f"]), c("o", ["t"]), c("f", ["t"]), c("t", ["r"])];
    const drop = resolveCommitDrop(forked, ["m"], "o", "on");
    expect(drop?.kind).toBe("refused");
  });

  it("does nothing when dropped on itself", () => {
    expect(resolveCommitDrop(rows, ["c"], "c", "on")).toBeNull();
    expect(resolveCommitDrop(rows, ["c", "d"], "d", "on")).toBeNull();
  });

  it("refuses the root and merges with a reason", () => {
    expect(resolveCommitDrop(rows, ["b"], "a", "on")?.kind).toBe("refused");
    const merged = [c("m", ["x", "y"]), c("x", ["w"]), c("w", ["v"])];
    expect(resolveCommitDrop(merged, ["m"], "x", "on")?.kind).toBe("refused");
  });
});

describe("reorder drops", () => {
  const reorder = (d: ReturnType<typeof resolveCommitDrop>) =>
    d?.kind === "reorder" ? [shas(d.commits), shas(d.order)] : d?.kind ?? null;

  it("moves a commit older, reporting the run oldest first", () => {
    // Display e d c b -> d c e b, so oldest-first run c d e -> e c d.
    expect(reorder(resolveCommitDrop(rows, ["e"], "c", "after"))).toEqual(["cde", "ecd"]);
  });

  it("moves a commit newer", () => {
    expect(reorder(resolveCommitDrop(rows, ["c"], "e", "before"))).toEqual(["cde", "dec"]);
  });

  it("moves a selection together", () => {
    expect(reorder(resolveCommitDrop(rows, ["e", "d"], "b", "after"))).toEqual([
      "bcde",
      "debc",
    ]);
  });

  it("is a no-op next to its own position", () => {
    expect(resolveCommitDrop(rows, ["d"], "e", "after")).toBeNull();
    expect(resolveCommitDrop(rows, ["d"], "c", "before")).toBeNull();
    expect(resolveCommitDrop(rows, ["d"], "d", "before")).toBeNull();
  });

  it("refuses the root, a merge, and rows that only look adjacent", () => {
    expect(resolveCommitDrop(rows, ["a"], "b", "before")?.kind).toBe("refused");
    const merged = [c("t", ["m"]), c("m", ["x", "y"]), c("x", ["w"]), c("w", ["v"])];
    expect(resolveCommitDrop(merged, ["t"], "x", "after")?.kind).toBe("refused");
    // Date order interleaved q between p and its real parent.
    const inter = [c("p", ["r"]), c("q", ["z"]), c("r", ["s"])];
    expect(resolveCommitDrop(inter, ["p"], "q", "after")?.kind).toBe("refused");
  });
});

describe("the drag store", () => {
  afterEach(() => commitDrag.end());

  it("hands a branch drop to the list, once", () => {
    const handler = vi.fn();
    const off = commitDrag.onBranchDrop(handler);
    commitDrag.begin({ repoPath: "/r", commits: [rows[0]] });
    commitDrag.dropOnBranch("main");
    commitDrag.dropOnBranch("main");
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0][0]).toBe("main");
    expect(commitDrag.current()).toBeNull();
    off();
  });
});
