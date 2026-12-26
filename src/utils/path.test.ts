import { describe, expect, it } from "vitest";
import { basename, dirname, joinRepoPath, toForwardSlashes } from "./path";

describe("dirname", () => {
  it.each([
    ["/home/me/repo", "/home/me"],
    ["/home/me/repo/", "/home/me"],
    ["/repo", "/"],
    ["C:\\Users\\Me\\repo", "C:\\Users\\Me"],
    ["C:\\repo", "C:\\"],
  ])("%s is in %s", (path, dir) => expect(dirname(path)).toBe(dir));
});

describe("joinRepoPath", () => {
  it("joins with a forward slash on a POSIX repo path", () => {
    expect(joinRepoPath("/home/me/repo", "src/main.rs")).toBe(
      "/home/me/repo/src/main.rs"
    );
  });

  it("uses backslashes for a Windows repo path", () => {
    // The bug this function exists for: git's porcelain always reports
    // forward slashes, so the naive join produced
    // `C:\Users\me\repo/src/main.rs`. Win32 tolerates it, so the file still
    // opened — but that string is also what "Copy file path" puts on the
    // clipboard, and it does not work pasted into PowerShell.
    expect(joinRepoPath("C:\\Users\\me\\repo", "src/main.rs")).toBe(
      "C:\\Users\\me\\repo\\src\\main.rs"
    );
  });

  it("recognises a UNC path as Windows", () => {
    expect(joinRepoPath("\\\\server\\share\\repo", "a/b.txt")).toBe(
      "\\\\server\\share\\repo\\a\\b.txt"
    );
  });

  it("recognises a drive letter with a forward slash", () => {
    expect(joinRepoPath("C:/Users/me/repo", "src/main.rs")).toBe(
      "C:/Users/me/repo\\src\\main.rs"
    );
  });

  it("does not double the separator when the repo path ends in one", () => {
    expect(joinRepoPath("/home/me/repo/", "a.txt")).toBe("/home/me/repo/a.txt");
    expect(joinRepoPath("C:\\repo\\", "a.txt")).toBe("C:\\repo\\a.txt");
  });

  it("returns the relative path when there is no repo path", () => {
    expect(joinRepoPath("", "src/main.rs")).toBe("src/main.rs");
  });

  it("keeps spaces and unicode intact", () => {
    // Worktrees are registered by exact string equality against the config,
    // so any normalisation here silently costs the per-worktree identity.
    expect(joinRepoPath("/home/me/my repo", "src/übung.rs")).toBe(
      "/home/me/my repo/src/übung.rs"
    );
  });
});

describe("basename", () => {
  it("takes the last segment for either separator", () => {
    expect(basename("/home/me/repo")).toBe("repo");
    expect(basename("C:\\Users\\me\\repo")).toBe("repo");
  });

  it("ignores trailing separators", () => {
    expect(basename("/a/b/")).toBe("b");
    expect(basename("C:\\a\\b\\")).toBe("b");
  });

  it("handles a Windows path read on Linux and vice versa", () => {
    expect(basename("C:/Users/me/repo")).toBe("repo");
    expect(basename("/home/me\\odd")).toBe("odd");
  });

  it("returns the input when there is no separator", () => {
    expect(basename("repo")).toBe("repo");
  });

  it("is empty only for empty input", () => {
    expect(basename("")).toBe("");
    expect(basename("/")).toBe("");
  });
});

describe("toForwardSlashes", () => {
  it("normalises every backslash", () => {
    expect(toForwardSlashes("C:\\a\\b")).toBe("C:/a/b");
    expect(toForwardSlashes("/a/b")).toBe("/a/b");
  });
});
