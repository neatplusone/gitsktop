import { describe, expect, it } from "vitest";
import type { StashEntry } from "../types";
import {
  advanceBranchWatch,
  findLeftStashes,
  friendlyStashError,
  type BranchWatch,
} from "./leftStash";

function stash(idx: number, branch: string | null, message: string): StashEntry {
  return { idx, sha: `s${idx}`, label: `stash@{${idx}}`, message, branch, created_at: null };
}

const left = (idx: number, from: string, to = "other") =>
  stash(idx, from, `On ${from}: Gitsktop: changes left on ${from} (switched to ${to})`);

describe("findLeftStashes", () => {
  it("finds this branch's stash", () => {
    expect(findLeftStashes([left(0, "feat")], "feat").map((s) => s.sha)).toEqual(["s0"]);
  });

  it("ignores another branch's", () => {
    expect(findLeftStashes([left(0, "dev")], "feat")).toEqual([]);
  });

  it("doesn't take one branch name for a prefix of another", () => {
    expect(findLeftStashes([left(0, "feat-2")], "feat")).toEqual([]);
  });

  it("excludes the Bring flow's stashes", () => {
    const bring = stash(0, "feat", "On feat: Gitsktop: carrying changes from feat to dev");
    expect(findLeftStashes([bring], "feat")).toEqual([]);
  });

  it("excludes ordinary and renamed stashes", () => {
    expect(findLeftStashes([stash(0, "feat", "On feat: wip")], "feat")).toEqual([]);
    expect(findLeftStashes([stash(1, "feat", "my parked work")], "feat")).toEqual([]);
  });

  it("puts the newest first", () => {
    const out = findLeftStashes([left(3, "feat"), left(1, "feat")], "feat");
    expect(out.map((s) => s.idx)).toEqual([1, 3]);
  });
});

describe("advanceBranchWatch", () => {
  const seen = (repo: string, branch: string | null): BranchWatch => ({ repo, branch });

  it("reports a branch change in the same repository", () => {
    expect(advanceBranchWatch(seen("/a", "main"), "/a", "feat").arrivedOn).toBe("feat");
  });

  it("stays quiet when nothing changed", () => {
    expect(advanceBranchWatch(seen("/a", "main"), "/a", "main").arrivedOn).toBeNull();
  });

  it("doesn't mistake a repository switch for a branch switch", () => {
    // /a's status is still on screen in the first render for /b.
    let step = advanceBranchWatch(seen("/a", "main"), "/b", "main");
    expect(step.arrivedOn).toBeNull();
    // RepoProvider's reset blanks it, then /b's own answer lands.
    step = advanceBranchWatch(step.next, "/b", undefined);
    expect(step.arrivedOn).toBeNull();
    step = advanceBranchWatch(step.next, "/b", "dev");
    expect(step.arrivedOn).toBeNull();
    expect(advanceBranchWatch(step.next, "/b", "feat").arrivedOn).toBe("feat");
  });

  it("doesn't offer anything on arriving at a detached HEAD", () => {
    expect(advanceBranchWatch(seen("/a", "main"), "/a", null).arrivedOn).toBeNull();
  });

  it("does offer on the way back from one", () => {
    const step = advanceBranchWatch(seen("/a", "main"), "/a", null);
    expect(advanceBranchWatch(step.next, "/a", "main").arrivedOn).toBe("main");
  });

  it("survives a status blip without forgetting the branch", () => {
    const step = advanceBranchWatch(seen("/a", "main"), "/a", undefined);
    expect(step.next.branch).toBe("main");
    expect(advanceBranchWatch(step.next, "/a", "main").arrivedOn).toBeNull();
  });
});

describe("friendlyStashError", () => {
  it("says the stash was kept when it conflicted", () => {
    expect(friendlyStashError("CONFLICT (content): a.txt")).toContain("kept as a backup");
  });

  it("passes anything else through", () => {
    expect(friendlyStashError("That stash no longer exists")).toBe(
      "That stash no longer exists"
    );
  });
});
