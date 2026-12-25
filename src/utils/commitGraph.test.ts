import { describe, expect, it } from "vitest";
import { assignLanes, type GraphCommit } from "./commitGraph";

/** Build commits in git-log order from a compact "sha: parents" spec. */
function history(spec: Array<[string, string[]]>): GraphCommit[] {
  return spec.map(([sha, parents]) => ({ sha, parents }));
}

describe("assignLanes", () => {
  it("keeps a linear history in a single lane", () => {
    const rows = assignLanes(
      history([
        ["c", ["b"]],
        ["b", ["a"]],
        ["a", []],
      ])
    );
    expect(rows.map((r) => r.lane)).toEqual([0, 0, 0]);
    expect(rows.map((r) => r.width)).toEqual([1, 1, 1]);
    expect(rows.every((r) => r.through.length === 0)).toBe(true);
    expect(rows.every((r) => r.branchOut.length === 0)).toBe(true);

    // The newest commit has nothing above it; the root has nothing below.
    expect(rows.map((r) => r.lineUp)).toEqual([false, true, true]);
    expect(rows.map((r) => r.lineDown)).toEqual([true, true, false]);
    expect(rows.map((r) => r.terminal)).toEqual([false, false, true]);
  });

  it("gives a merge's second parent its own lane", () => {
    //   m        merge of `b` (mainline) and `f` (topic)
    //   |\
    //   b f
    //   |/
    //   a
    const rows = assignLanes(
      history([
        ["m", ["b", "f"]],
        ["b", ["a"]],
        ["f", ["a"]],
        ["a", []],
      ])
    );
    const [m, b, f, a] = rows;

    expect(m.lane).toBe(0);
    expect(m.branchOut).toEqual([1]); // the topic peels off to the right
    expect(m.lineDown).toBe(true); // the mainline continues straight
    expect(m.width).toBe(2);

    // First parent keeps the mainline; the topic sits beside it and the
    // topic's lane passes `b` by.
    expect(b.lane).toBe(0);
    expect(b.through).toEqual([1]);
    expect(f.lane).toBe(1);

    // The topic rejoins at its OWN row, not at the root: `f`'s parent is
    // already waiting in lane 0, so `f` draws one diagonal down-left.
    expect(f.branchOut).toEqual([0]);
    expect(f.lineDown).toBe(false);

    // By the time we reach the root there is a single line left.
    expect(a.lane).toBe(0);
    expect(a.lineUp).toBe(true);
    expect(a.terminal).toBe(true);
    expect(a.width).toBe(1);
  });

  it("reuses a freed lane instead of growing the gutter", () => {
    // Two topics that never overlap in time should share column 1.
    const rows = assignLanes(
      history([
        ["m2", ["c", "y"]],
        ["y", ["c"]],
        ["c", ["m1"]],
        ["m1", ["a", "x"]],
        ["x", ["a"]],
        ["a", []],
      ])
    );
    expect(Math.max(...rows.map((r) => r.width))).toBe(2);
  });

  it("handles an octopus merge", () => {
    const rows = assignLanes(
      history([
        ["o", ["a", "x", "y", "z"]],
        ["x", ["a"]],
        ["y", ["a"]],
        ["z", ["a"]],
        ["a", []],
      ])
    );
    const [o, x, y, z, a] = rows;

    // Three extra parents, three extra lanes leaving the node.
    expect(o.branchOut).toEqual([1, 2, 3]);
    expect(o.lineDown).toBe(true);
    expect(o.width).toBe(4);

    // Each topic rejoins the mainline at its own row.
    expect([x.lane, y.lane, z.lane]).toEqual([1, 2, 3]);
    for (const r of [x, y, z]) {
      expect(r.branchOut).toEqual([0]);
      expect(r.lineDown).toBe(false);
    }

    // So the root is a single node again.
    expect(a.lane).toBe(0);
    expect(a.width).toBe(1);
  });

  it("treats the oldest loaded commit as continuing, not as a root", () => {
    // `a`'s parent is outside the loaded window. It is not a root, so it
    // must not be drawn as one — the line continues off the bottom.
    const rows = assignLanes(history([["a", ["older-not-loaded"]]]));
    expect(rows[0].terminal).toBe(false);
    expect(rows[0].lineDown).toBe(true);
  });

  it("rejoins a second tip at its own row, never at the shared parent", () => {
    // Two independent tips sharing a parent. The second tip's line comes
    // back to lane 0 where IT sits rather than piling onto `a` from above —
    // the invariant that makes a "merge in" case unreachable.
    const rows = assignLanes(
      history([
        ["t1", ["a"]],
        ["t2", ["a"]],
        ["a", []],
      ])
    );
    const [t1, t2, a] = rows;
    expect(t1.lane).toBe(0);
    expect(t1.lineUp).toBe(false); // nothing newer points at a tip
    expect(t2.lane).toBe(1);
    expect(t2.branchOut).toEqual([0]);
    expect(t2.lineDown).toBe(false);
    expect(a.lane).toBe(0);
    expect(a.lineUp).toBe(true);
    expect(a.width).toBe(1);
  });

  it("caps the gutter width on a pathological history", () => {
    const parents = Array.from({ length: 20 }, (_, i) => `p${i}`);
    const spec: Array<[string, string[]]> = [["big", parents]];
    for (const p of parents) spec.push([p, []]);
    const rows = assignLanes(history(spec), 5);
    expect(Math.max(...rows.map((r) => r.width))).toBeLessThanOrEqual(5);
  });

  it("returns one row per commit, in order, and survives an empty history", () => {
    const commits = history([
      ["c", ["b"]],
      ["b", ["a"]],
      ["a", []],
    ]);
    expect(assignLanes(commits)).toHaveLength(commits.length);
    expect(assignLanes([])).toEqual([]);
  });
});
