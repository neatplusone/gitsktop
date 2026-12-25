import { describe, expect, it } from "vitest";
import { checksSummary, createBlockedReason, prNoun } from "./pullRequest";

const form = {
  title: "Add thing",
  base: "main",
  head: "feat",
  localBranch: "feat",
};

describe("prNoun", () => {
  it("says merge request only on GitLab", () => {
    expect(prNoun("gitlab").short).toBe("MR");
    expect(prNoun("forgejo").short).toBe("PR");
    expect(prNoun(null).long).toBe("pull request");
  });
});

describe("checksSummary", () => {
  const c = (state: "failure" | "none", failed = 0) => ({
    state,
    total: 3,
    failed,
    sha: "a",
  });

  it("counts failures with the right grammar", () => {
    expect(checksSummary(c("failure", 1))).toBe("1 check failed");
    expect(checksSummary(c("failure", 2))).toBe("2 checks failed");
  });

  it("says nothing without checks and distinguishes none", () => {
    expect(checksSummary(null)).toBe("");
    expect(checksSummary(c("none"))).toBe("No checks reported");
  });
});

describe("createBlockedReason", () => {
  it("allows a complete form", () => {
    expect(createBlockedReason(form)).toBeNull();
  });

  it("refuses a detached HEAD and an unpushed branch", () => {
    expect(createBlockedReason({ ...form, localBranch: null })).toMatch(/detached/i);
    expect(createBlockedReason({ ...form, head: null })).toMatch(/push/i);
  });

  it("refuses the branch into itself, comparing the name on origin", () => {
    expect(createBlockedReason({ ...form, base: "feat" })).toMatch(/itself/);
    expect(
      createBlockedReason({ ...form, localBranch: "local", head: "main" })
    ).toMatch(/itself/);
  });

  it("refuses an empty title and an empty or malformed base", () => {
    expect(createBlockedReason({ ...form, title: "  " })).toMatch(/title/i);
    expect(createBlockedReason({ ...form, base: " " })).toMatch(/target/i);
    expect(createBlockedReason({ ...form, base: "bad..name" })).not.toBeNull();
  });
});
