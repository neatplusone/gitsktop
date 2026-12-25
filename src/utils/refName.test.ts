import { describe, expect, it } from "vitest";
import { sanitizeRefName, validateRefName } from "./refName";

const ok = (v: string) => expect(validateRefName(v, "branch")).toBeNull();
const bad = (v: string) => expect(validateRefName(v, "branch")).not.toBeNull();

describe("validateRefName", () => {
  it("accepts the shapes people actually use", () => {
    for (const v of [
      "main",
      "feature/thing",
      "release/v1.2.0",
      "alice/fix-42",
      "a",
      "user/JIRA-123_the-thing",
    ]) {
      ok(v);
    }
  });

  it("rejects an empty or whitespace-only name", () => {
    bad("");
    bad("   ");
  });

  it("rejects every character git rejects", () => {
    // The failure this replaced: typing "feat/my thing" closed the dialog
    // and surfaced a raw backend error a moment later.
    for (const v of [
      "feat/my thing",
      "a~b",
      "a^b",
      "a:b",
      "a?b",
      "a*b",
      "a[b",
      "a\\b",
      "a\tb",
    ]) {
      bad(v);
    }
  });

  it("rejects the edge shapes git refuses", () => {
    bad("-leading-dash");
    bad(".leading-dot");
    bad("a..b");
    bad("trailing/");
    bad("thing.lock");
    bad("/leading-slash");
    bad("double//slash");
    bad("trailing.");
  });

  it("reports a duplicate only when the caller supplies the list", () => {
    expect(validateRefName("main", "branch", ["main"])).toContain("exists");
    expect(validateRefName("main", "branch", ["other"])).toBeNull();
    expect(validateRefName("main", "branch")).toBeNull();
  });

  it("compares duplicates against the trimmed name", () => {
    expect(validateRefName("  main  ", "branch", ["main"])).toContain("exists");
  });

  it("words the message for the kind it was given", () => {
    expect(validateRefName("", "tag")).toContain("Tag");
    expect(validateRefName("", "branch")).toContain("Branch");
  });
});

describe("sanitizeRefName", () => {
  it("repairs a pasted title into something git accepts", () => {
    const s = sanitizeRefName("  Fix: the thing (again)  ");
    expect(validateRefName(s, "branch")).toBeNull();
  });

  it("collapses each rejected run to a single dash", () => {
    expect(sanitizeRefName("a~~~b")).toBe("a-b");
    expect(sanitizeRefName("a   b")).toBe("a-b");
  });

  it("trims the separators git will not accept at the edges", () => {
    expect(sanitizeRefName("--a--")).toBe("a");
    expect(sanitizeRefName("/a/")).toBe("a");
    expect(sanitizeRefName(".a.")).toBe("a");
  });

  it("keeps a slash that is a real path separator", () => {
    expect(sanitizeRefName("feature/thing")).toBe("feature/thing");
    expect(sanitizeRefName("feature//thing")).toBe("feature/thing");
  });

  it("strips a .lock suffix", () => {
    expect(sanitizeRefName("thing.lock")).toBe("thing");
  });

  it("produces a name the validator accepts, for a range of junk", () => {
    // The contract that matters: whatever it returns is usable, or empty.
    for (const raw of [
      "JIRA-123: Do the thing!",
      "***",
      "a..b",
      "  ",
      "feat(scope): subject",
    ]) {
      const s = sanitizeRefName(raw);
      if (s) expect(validateRefName(s, "branch")).toBeNull();
    }
  });
});
