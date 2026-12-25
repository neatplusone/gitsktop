import { describe, expect, it } from "vitest";
import { fuzzyMatch } from "./fuzzy";

const score = (text: string, query: string) => fuzzyMatch(text, query)?.score;

describe("fuzzyMatch", () => {
  it("matches an ordered subsequence and reports where", () => {
    const m = fuzzyMatch("feature/login", "flog")!;
    expect(m.positions).toEqual([0, 8, 9, 10]);
    expect(m.positions).toEqual([...m.positions].sort((a, b) => a - b));
  });

  it("returns null when a query character has no home", () => {
    expect(fuzzyMatch("main", "z")).toBeNull();
    // Order matters: the characters are there but not in this sequence.
    expect(fuzzyMatch("main", "nm")).toBeNull();
  });

  it("matches an empty query neutrally", () => {
    expect(fuzzyMatch("main", "")).toEqual({ score: 0, positions: [] });
  });

  it("is case-insensitive but reports indices into the original text", () => {
    const m = fuzzyMatch("Feature/Login", "FL")!;
    expect(m.positions).toEqual([0, 8]);
  });

  it("ranks a leading match above a mid-string one", () => {
    // The documented example: "mn" should put `main` above `dev/mono`.
    expect(score("main", "mn")!).toBeGreaterThan(score("dev/mono", "mn")!);
  });

  it("rewards the start of a path segment", () => {
    expect(score("dev/mono", "m")!).toBeGreaterThan(score("summon", "m")!);
  });

  it("weighs a segment start above a consecutive run", () => {
    // Worth stating plainly, because it is a tuning choice and not obviously
    // right: the separator bonus is 3 and the consecutive bonus is 2, so
    // "f-e-a-t" outranks "feat/x" for the query "feat". In ref names a
    // segment-initial letter really does carry more meaning than adjacency —
    // "fl" finding `feature/login` is usually what was meant. But it also
    // means an exact prefix can lose to a hyphenated name, which is the sort
    // of thing only a daily-driver pass can judge. Asserted as-is so a
    // deliberate retune shows up as a failing test rather than a silent
    // reordering of everyone's branch list.
    expect(score("f-e-a-t", "feat")!).toBeGreaterThan(score("feat/x", "feat")!);
  });

  it("prefers the tighter of two matches", () => {
    expect(score("abc", "ac")!).toBeGreaterThan(score("axxxxc", "ac")!);
  });

  it("caps the gap penalty so a long name is not ruled out", () => {
    // The penalty stops at three characters of gap; without the cap, a long
    // branch name would score below a short irrelevant one on every query.
    const near = score("axxc", "ac")!;
    const far = score("a" + "x".repeat(200) + "c", "ac")!;
    expect(near - far).toBeLessThan(0.2);
  });

  it("stays linear on a long string", () => {
    const started = performance.now();
    expect(fuzzyMatch("a".repeat(50_000) + "b", "ab")).not.toBeNull();
    expect(performance.now() - started).toBeLessThan(100);
  });

  it("matches a query as long as the text", () => {
    const m = fuzzyMatch("main", "main")!;
    expect(m.positions).toEqual([0, 1, 2, 3]);
  });

  it("returns null for an empty text and a non-empty query", () => {
    expect(fuzzyMatch("", "a")).toBeNull();
  });
});
