import { describe, expect, it } from "vitest";
import type { CheckoutInfo } from "../types";
import { nestCheckouts } from "./nestCheckouts";
import { moveBefore, resolveRepoDrop } from "./repoReorder";
import type { DropPos } from "./repoReorder";

const main = (common_dir: string): CheckoutInfo => ({ common_dir, linked: false });
const linked = (common_dir: string): CheckoutInfo => ({ common_dir, linked: true });

/** Stored order, with `*` marking a pinned repository. */
const parse = (stored: string[]) =>
  stored.map((s) => ({ path: s.replace("*", ""), pinned: s.endsWith("*") }));

/** The Sidebar's pipeline: pinned first, then worktrees under their parent. */
const display = (
  repos: { path: string; pinned: boolean }[],
  infos: Record<string, CheckoutInfo>
) =>
  nestCheckouts(
    repos.slice().sort((a, b) => Number(b.pinned) - Number(a.pinned)),
    infos
  );

/** Apply a drop the way the Sidebar does and return the order it would show. */
function drop(
  stored: string[],
  infos: Record<string, CheckoutInfo>,
  dragged: string,
  over: string,
  pos: DropPos
) {
  const repos = parse(stored);
  const target = resolveRepoDrop(display(repos, infos), dragged, over, pos);
  if (!target) return null;
  const next = moveBefore(
    repos.map((r) => r.path),
    dragged,
    target.anchor,
    target.pos
  );
  const byPath = new Map(repos.map((r) => [r.path, r]));
  return display(
    next.map((p) => byPath.get(p)!),
    infos
  ).map((r) => r.repo.path);
}

describe("moveBefore", () => {
  it("places the item beside the target", () => {
    expect(moveBefore(["a", "b", "c"], "c", "a", "before")).toEqual(["c", "a", "b"]);
    expect(moveBefore(["a", "b", "c"], "a", "b", "after")).toEqual(["b", "a", "c"]);
  });

  it("returns the list unchanged for itself or an unknown target", () => {
    expect(moveBefore(["a", "b"], "a", "a", "before")).toEqual(["a", "b"]);
    expect(moveBefore(["a", "b"], "a", "x", "before")).toEqual(["a", "b"]);
  });
});

describe("resolveRepoDrop", () => {
  it("reorders plain rows", () => {
    expect(drop(["a", "b", "c"], {}, "c", "a", "before")).toEqual(["c", "a", "b"]);
    expect(drop(["a", "b", "c"], {}, "a", "b", "after")).toEqual(["b", "a", "c"]);
  });

  it("refuses a drop on the row itself", () => {
    expect(drop(["a", "b"], {}, "a", "a", "after")).toBeNull();
  });

  it("refuses to cross the pin boundary either way", () => {
    expect(drop(["a", "b*"], {}, "a", "b", "before")).toBeNull();
    expect(drop(["a", "b*"], {}, "b", "a", "after")).toBeNull();
  });

  it("reorders among unpinned rows stored around a pinned one", () => {
    expect(drop(["a", "p*", "b", "c"], {}, "c", "a", "before")).toEqual([
      "p",
      "c",
      "a",
      "b",
    ]);
  });

  describe("with worktrees", () => {
    const infos = {
      a: main("a/.git"),
      w1: linked("a/.git"),
      w2: linked("a/.git"),
    };

    it("lands after the whole block, with worktrees stored far from their parent", () => {
      const stored = ["a", "b", "c", "w1"];
      expect(drop(stored, infos, "c", "w1", "after")).toEqual(["a", "w1", "c", "b"]);
      expect(drop(stored, infos, "c", "w1", "before")).toEqual(["a", "w1", "c", "b"]);
      expect(drop(stored, infos, "c", "a", "after")).toEqual(["a", "w1", "c", "b"]);
    });

    it("draws the line under the last worktree but anchors on the parent", () => {
      const repos = parse(["a", "w1", "w2", "b"]);
      expect(resolveRepoDrop(display(repos, infos), "b", "a", "after")).toEqual({
        anchor: "a",
        pos: "after",
        lineRow: "w2",
      });
    });

    it("carries worktrees along when their parent moves", () => {
      expect(drop(["a", "w1", "b"], infos, "a", "b", "after")).toEqual(["b", "a", "w1"]);
    });

    it("refuses a parent dropped on its own worktree", () => {
      expect(drop(["a", "w1", "b"], infos, "a", "w1", "after")).toBeNull();
    });

    it("moves a worktree among its siblings only", () => {
      expect(drop(["a", "w1", "w2"], infos, "w2", "w1", "before")).toEqual([
        "a",
        "w2",
        "w1",
      ]);
      expect(drop(["a", "w1", "b"], infos, "w1", "b", "after")).toBeNull();
      expect(drop(["a", "w1", "b"], infos, "w1", "a", "before")).toBeNull();
    });

    it("refuses a worktree moved under another parent", () => {
      const two = { ...infos, b: main("b/.git"), bw: linked("b/.git") };
      expect(drop(["a", "w1", "b", "bw"], two, "w1", "bw", "after")).toBeNull();
    });

    it("refuses siblings across a pin boundary", () => {
      expect(drop(["a", "w1*", "w2"], infos, "w2", "w1", "before")).toBeNull();
    });

    it("compares a top-level drag against the parent, not the hovered worktree", () => {
      expect(drop(["a", "w1*", "b"], infos, "b", "w1", "after")).toEqual(["a", "w1", "b"]);
      expect(drop(["a*", "w1", "b"], infos, "b", "w1", "after")).toBeNull();
    });
  });
});
