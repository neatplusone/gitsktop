import { describe, expect, it } from "vitest";
import { parseConventionalCommit } from "./conventionalCommits";

describe("parseConventionalCommit", () => {
  it("reads type, scope, bang and subject", () => {
    const c = parseConventionalCommit("feat(api)!: add the thing")!;
    expect(c.type).toBe("feat");
    expect(c.scope).toBe("api");
    expect(c.breaking).toBe(true);
    expect(c.subject).toBe("add the thing");
    expect(c.prefixes).toEqual([]);
  });

  it("works without a scope or a bang", () => {
    const c = parseConventionalCommit("fix: a thing")!;
    expect(c.scope).toBeNull();
    expect(c.breaking).toBe(false);
  });

  it("lowercases the type but keeps the original for rendering", () => {
    const c = parseConventionalCommit("Feat: thing")!;
    expect(c.type).toBe("feat");
    expect(c.rawType).toBe("Feat");
  });

  it("reads a BREAKING CHANGE trailer out of the body", () => {
    const c = parseConventionalCommit("feat: thing", "BREAKING CHANGE: no more")!;
    expect(c.breaking).toBe(true);
    const hyphen = parseConventionalCommit("feat: thing", "BREAKING-CHANGE: x")!;
    expect(hyphen.breaking).toBe(true);
  });

  it("only reads the trailer at the start of a line", () => {
    const c = parseConventionalCommit("feat: thing", "see BREAKING CHANGE: no")!;
    expect(c.breaking).toBe(false);
  });

  it("carries autosquash markers in order", () => {
    const c = parseConventionalCommit("fixup! squash! feat(x): thing")!;
    expect(c.prefixes).toEqual(["fixup!", "squash!"]);
    expect(c.type).toBe("feat");
  });

  it("returns null for a type the convention does not define", () => {
    // The setting is on by default, so a repo that has never heard of the
    // convention must see no change at all. Without this, ordinary English
    // subjects get their first word lifted out of the message into a badge.
    for (const s of ["Note: see #12", "WIP: rework the parser", "TODO: later"]) {
      expect(parseConventionalCommit(s)).toBeNull();
    }
  });

  it("matches a defined type case-insensitively, prose or not", () => {
    // The deliberate trade: "Revert: something" written as English prose does
    // get badged. Plenty of people write `Feat:` and `Fix:` capitalised while
    // genuinely following the convention, and refusing those is the worse and
    // more common failure.
    expect(parseConventionalCommit("Revert: something")?.type).toBe("revert");
    expect(parseConventionalCommit("Fix: the login page")?.type).toBe("fix");
    expect(parseConventionalCommit("FEAT: shout")?.type).toBe("feat");
  });

  it("returns null for a message that is not conventional at all", () => {
    for (const s of [
      "just a message",
      "feat:no space after the colon",
      "feat: ",
      "",
      ": subject",
      "feat(unclosed: subject",
    ]) {
      expect(parseConventionalCommit(s)).toBeNull();
    }
  });

  it("stays linear on a pathological subject", () => {
    // The reason this is a plain RegExp and not a regex dependency: the
    // autosquash repetition is bounded and the scope is a negated class
    // rather than a lazy `.+?`, so there is no nested quantifier to blow up.
    const evil = "fixup! ".repeat(200) + "(".repeat(2000) + "x";
    const started = performance.now();
    expect(parseConventionalCommit(evil)).toBeNull();
    expect(performance.now() - started).toBeLessThan(100);
  });

  it("bounds the type and scope lengths", () => {
    expect(parseConventionalCommit(`${"a".repeat(40)}: x`)).toBeNull();
    expect(parseConventionalCommit(`feat(${"a".repeat(100)}): x`)).toBeNull();
  });

  it("trims the subject and tolerates leading space in the summary", () => {
    const c = parseConventionalCommit("  feat: padded  ")!;
    expect(c.subject).toBe("padded");
  });
});
