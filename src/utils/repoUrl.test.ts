import { describe, expect, it } from "vitest";
import {
  deriveRepoHost,
  deriveRepoName,
  looksLikeRepoUrl,
  parseUrlList,
} from "./repoUrl";

describe("deriveRepoName", () => {
  it("handles the shapes people paste", () => {
    expect(deriveRepoName("https://github.com/owner/repo.git")).toBe("repo");
    expect(deriveRepoName("https://github.com/owner/repo")).toBe("repo");
    expect(deriveRepoName("git@github.com:owner/repo.git")).toBe("repo");
    expect(deriveRepoName("ssh://git@host:2222/owner/repo.git")).toBe("repo");
    expect(deriveRepoName("repo")).toBe("repo");
  });

  it("ignores a trailing slash", () => {
    expect(deriveRepoName("https://host/owner/repo/")).toBe("repo");
  });

  it("does not mistake a port or userinfo colon for the separator", () => {
    // `git@host:owner/repo.git` puts the owner after a colon, so the parser
    // takes whichever of ':' and '/' comes last — which is also what keeps a
    // token-bearing URL from being cut in the middle.
    expect(deriveRepoName("https://oauth2:tok@host/owner/repo.git")).toBe(
      "repo"
    );
  });

  it("is empty for blank input", () => {
    expect(deriveRepoName("")).toBe("");
    expect(deriveRepoName("   ")).toBe("");
  });

  it("strips characters a folder name should not carry", () => {
    expect(deriveRepoName("https://host/o/my repo")).toBe("myrepo");
  });

  it("strips .git case-insensitively", () => {
    expect(deriveRepoName("https://host/o/repo.GIT")).toBe("repo");
  });
});

describe("deriveRepoHost", () => {
  it("reads the host from a URL git understands", () => {
    expect(deriveRepoHost("https://github.com/o/r.git")).toBe("github.com");
    expect(deriveRepoHost("git@github.com:o/r.git")).toBe("github.com");
  });

  it("falls back rather than throwing", () => {
    expect(deriveRepoHost("nonsense")).toBe("remote");
    expect(deriveRepoHost("")).toBe("remote");
  });
});

describe("looksLikeRepoUrl", () => {
  it("accepts the four transports with a path", () => {
    expect(looksLikeRepoUrl("https://host/o/r.git")).toBe(true);
    expect(looksLikeRepoUrl("http://host/o/r")).toBe(true);
    expect(looksLikeRepoUrl("git://host/o/r")).toBe(true);
    expect(looksLikeRepoUrl("ssh://host/o/r")).toBe(true);
    expect(looksLikeRepoUrl("git@host:o/r.git")).toBe(true);
  });

  it("rejects a shorthand that would need a host guessed", () => {
    // Silently picking github.com would surprise a user on a self-hosted
    // forge, which is the whole premise of the app.
    expect(looksLikeRepoUrl("repo")).toBe(false);
    expect(looksLikeRepoUrl("owner/repo")).toBe(false);
  });

  it("rejects a host with no path", () => {
    expect(looksLikeRepoUrl("https://host")).toBe(false);
    expect(looksLikeRepoUrl("https://host/")).toBe(false);
  });

  it("rejects blank input", () => {
    expect(looksLikeRepoUrl("")).toBe(false);
    expect(looksLikeRepoUrl("   ")).toBe(false);
  });
});

describe("parseUrlList", () => {
  it("numbers lines from the original text, not from the kept entries", () => {
    const out = parseUrlList("\n# a comment\nhttps://host/o/r.git\n");
    expect(out).toHaveLength(1);
    expect(out[0].lineNo).toBe(3);
  });

  it("keeps only the first of a repeated URL", () => {
    // A slip-paste must not enqueue the same clone twice.
    const out = parseUrlList(
      ["https://host/o/r.git", "https://host/o/r.git"].join("\n")
    );
    expect(out).toHaveLength(1);
  });

  it("keeps invalid lines so the UI can show what is wrong", () => {
    const out = parseUrlList("owner/repo");
    expect(out).toHaveLength(1);
    expect(out[0].valid).toBe(false);
    expect(out[0].name).toBe("");
  });

  it("handles CRLF", () => {
    const out = parseUrlList("https://host/o/a.git\r\nhttps://host/o/b.git");
    expect(out.map((e) => e.name)).toEqual(["a", "b"]);
  });

  it("is empty for an empty paste", () => {
    expect(parseUrlList("")).toEqual([]);
    expect(parseUrlList("\n\n  \n")).toEqual([]);
  });
});
