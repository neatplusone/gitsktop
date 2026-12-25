import { describe, expect, it } from "vitest";
import { describeGitError } from "./gitError";

describe("describeGitError", () => {
  it.each([
    [
      "index_lock",
      "git add -- a.txt failed: fatal: Unable to create '/r/.git/index.lock': File exists.\n\nAnother git process seems to be running in this repository",
    ],
    [
      "no_identity",
      "git commit failed: Author identity unknown\n\n*** Please tell me who you are.\n\nRun\n\n  git config --global user.email",
    ],
    [
      "no_identity",
      "git commit failed: fatal: unable to auto-detect email address (got 'alice@box.(none)')",
    ],
    [
      "hook_declined",
      "git push failed: remote: nope\n ! [remote rejected] main -> main (pre-receive hook declined)\nerror: failed to push some refs",
    ],
    [
      "unmerged",
      "git commit failed: error: Committing is not possible because you have unmerged files.\nhint: Fix them up in the work tree",
    ],
    [
      "local_overwrite",
      "git switch dev failed: error: Your local changes to the following files would be overwritten by checkout:\n\ta.txt\nPlease commit your changes or stash them before you switch branches.\nAborting",
    ],
    ["nothing_to_commit", "git commit failed: nothing to commit, working tree clean"],
    [
      "signing",
      "git commit failed: error: gpg failed to sign the data\nfatal: failed to write commit object",
    ],
    ["signing", "git commit failed: error: Signing failed: agent refused operation"],
    [
      "dubious_ownership",
      "git status failed: fatal: detected dubious ownership in repository at '/r'\nTo add an exception for this directory, call:",
    ],
    [
      "pathspec",
      "git restore failed: error: pathspec 'gone.txt' did not match any file(s) known to git",
    ],
    [
      "no_space",
      "git add failed: error: unable to write file: No space left on device",
    ],
    [
      "permission",
      "git add failed: error: open(\"a.txt\"): Permission denied\nfatal: adding files failed",
    ],
  ])("recognises %s", (kind, raw) => {
    expect(describeGitError(raw)?.kind).toBe(kind);
  });

  it("works without the command prefix too", () => {
    expect(describeGitError("fatal: detected dubious ownership in repository")?.kind).toBe(
      "dubious_ownership"
    );
  });

  it("never matches the command line quoted in front of the error", () => {
    expect(
      describeGitError(
        "git stash push -m nothing to commit index.lock File exists failed: fatal: bad revision"
      )
    ).toBeNull();
  });

  it("leaves an SSH refusal to the raw text", () => {
    expect(
      describeGitError(
        "git fetch failed: git@host: Permission denied (publickey).\nfatal: Could not read from remote repository."
      )
    ).toBeNull();
  });

  it("returns null for anything it doesn't know, including other languages", () => {
    expect(describeGitError("git merge failed: fatal: refusing to merge")).toBeNull();
    expect(
      describeGitError("git status failed: fatal: Kein Git-Repository")
    ).toBeNull();
  });

  describe("a commit that failed with no error from git", () => {
    const hookOutput = "git commit failed: lint: 3 problems\nsrc/a.ts:1 unused";

    it("is hedged as a hook", () => {
      const d = describeGitError(hookOutput, { op: "commit" });
      expect(d?.kind).toBe("probable_hook");
      expect(d?.title).toContain("probably");
    });

    it("covers a hook that printed nothing", () => {
      expect(describeGitError("git commit failed: ", { op: "commit" })?.kind).toBe(
        "probable_hook"
      );
    });

    it("isn't assumed for other operations", () => {
      expect(describeGitError(hookOutput, { op: "merge" })).toBeNull();
      expect(describeGitError(hookOutput)).toBeNull();
    });

    it("isn't assumed when git did report an error", () => {
      expect(
        describeGitError("git commit failed: fatal: cannot do a partial commit", {
          op: "commit",
        })
      ).toBeNull();
      expect(
        describeGitError("git commit failed: warning: x\nerror: y", { op: "commit" })
      ).toBeNull();
    });

    it("isn't assumed for a message that didn't come from git", () => {
      expect(describeGitError("Identity not found", { op: "commit" })).toBeNull();
    });
  });
});
