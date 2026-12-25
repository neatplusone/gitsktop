import { describe, expect, it } from "vitest";
import { isUpstreamGoneError } from "./upstreamGone";

describe("isUpstreamGoneError", () => {
  it("recognises git's message", () => {
    expect(
      isUpstreamGoneError(
        "git pull failed: Your configuration specifies to merge with the ref 'refs/heads/topic'\nfrom the remote, but no such ref was fetched."
      )
    ).toBe(true);
  });
  it("ignores other pull failures", () => {
    expect(isUpstreamGoneError("fatal: Need to specify how to reconcile divergent branches.")).toBe(false);
    expect(isUpstreamGoneError("could not read from remote repository")).toBe(false);
  });
});
