import { describe, expect, it } from "vitest";
import type { CheckoutInfo } from "../types";
import { nestCheckouts } from "./nestCheckouts";

const repo = (path: string) => ({ path });
const main = (common_dir: string): CheckoutInfo => ({
  common_dir,
  linked: false,
});
const linked = (common_dir: string): CheckoutInfo => ({
  common_dir,
  linked: true,
});

/** `path@depth` for each row, which is the whole output in one string. */
const shape = <T extends { path: string }>(
  rows: { repo: T; depth: number }[]
) => rows.map((r) => `${r.repo.path}@${r.depth}`);

describe("nestCheckouts", () => {
  it("puts a worktree under its main checkout", () => {
    const rows = nestCheckouts([repo("/a"), repo("/a-review")], {
      "/a": main("/a/.git"),
      "/a-review": linked("/a/.git"),
    });
    expect(shape(rows)).toEqual(["/a@0", "/a-review@1"]);
    expect(rows[0].hasChildren).toBe(true);
    expect(rows[1].hasChildren).toBe(false);
  });

  it("keeps the top level in the order it was given", () => {
    // The caller has already filtered and sorted — pinned first, then the
    // workspace's own order. Nesting must not disturb that.
    const rows = nestCheckouts(
      [repo("/z"), repo("/a"), repo("/a-wt"), repo("/m")],
      {
        "/z": main("/z/.git"),
        "/a": main("/a/.git"),
        "/a-wt": linked("/a/.git"),
        "/m": main("/m/.git"),
      }
    );
    expect(shape(rows)).toEqual(["/z@0", "/a@0", "/a-wt@1", "/m@0"]);
  });

  it("moves a worktree next to its parent even from far away in the list", () => {
    const rows = nestCheckouts(
      [repo("/a"), repo("/z"), repo("/m"), repo("/a-wt")],
      {
        "/a": main("/a/.git"),
        "/z": main("/z/.git"),
        "/m": main("/m/.git"),
        "/a-wt": linked("/a/.git"),
      }
    );
    expect(shape(rows)).toEqual(["/a@0", "/a-wt@1", "/z@0", "/m@0"]);
  });

  it("nests several worktrees in their given order", () => {
    const rows = nestCheckouts(
      [repo("/a"), repo("/wt1"), repo("/wt2")],
      {
        "/a": main("/a/.git"),
        "/wt1": linked("/a/.git"),
        "/wt2": linked("/a/.git"),
      }
    );
    expect(shape(rows)).toEqual(["/a@0", "/wt1@1", "/wt2@1"]);
  });

  it("leaves a worktree at the top level when its parent is not in the list", () => {
    // Either the main checkout was never added to the workspace, or the filter
    // just hid it. Inventing a parent row would show a repository the user
    // did not add.
    const rows = nestCheckouts([repo("/a-wt")], {
      "/a-wt": linked("/a/.git"),
    });
    expect(shape(rows)).toEqual(["/a-wt@0"]);
  });

  it("never nests one repository under another", () => {
    const rows = nestCheckouts([repo("/a"), repo("/b")], {
      "/a": main("/a/.git"),
      "/b": main("/b/.git"),
    });
    expect(shape(rows)).toEqual(["/a@0", "/b@0"]);
  });

  it("leaves rows alone when nothing is known about them", () => {
    // Before the probe lands, and for a path that could not be read.
    expect(shape(nestCheckouts([repo("/a"), repo("/b")], {}))).toEqual([
      "/a@0",
      "/b@0",
    ]);
    expect(
      shape(nestCheckouts([repo("/a")], { "/a": null }))
    ).toEqual(["/a@0"]);
  });

  it("flattens a worktree of a worktree, because git does", () => {
    // Every checkout of one repository shares the same common dir, however it
    // was created, so there is no second level to represent.
    const rows = nestCheckouts(
      [repo("/a"), repo("/wt"), repo("/wt-of-wt")],
      {
        "/a": main("/a/.git"),
        "/wt": linked("/a/.git"),
        "/wt-of-wt": linked("/a/.git"),
      }
    );
    expect(shape(rows)).toEqual(["/a@0", "/wt@1", "/wt-of-wt@1"]);
  });

  it("returns every row exactly once, whatever the shape", () => {
    const input = [repo("/a"), repo("/wt"), repo("/b"), repo("/orphan-wt")];
    const rows = nestCheckouts(input, {
      "/a": main("/a/.git"),
      "/wt": linked("/a/.git"),
      "/b": main("/b/.git"),
      "/orphan-wt": linked("/gone/.git"),
    });
    expect(rows).toHaveLength(input.length);
    expect(new Set(rows.map((r) => r.repo.path)).size).toBe(input.length);
  });

  it("survives an empty list", () => {
    expect(nestCheckouts([], {})).toEqual([]);
  });
});
