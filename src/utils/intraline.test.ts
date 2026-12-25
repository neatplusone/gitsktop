import { describe, expect, it } from "vitest";
import type { DiffLine } from "../types";
import {
  BIDI_CONTROL_RE,
  computeIntraLineRanges,
  detectEolFlip,
} from "./intraline";

const del = (content: string): DiffLine => ({ kind: "del", content });
const add = (content: string): DiffLine => ({ kind: "add", content });
const ctx = (content: string): DiffLine => ({ kind: "context", content });

/** The highlighted substring on each side, or null where nothing is painted. */
function spans(lines: DiffLine[]): (string | null)[] {
  return computeIntraLineRanges(lines).map((r, i) =>
    r ? lines[i].content.slice(r.start, r.end) : null
  );
}

describe("computeIntraLineRanges", () => {
  it("isolates a single changed word", () => {
    expect(spans([del("let a = 1;"), add("let a = 2;")])).toEqual(["1", "2"]);
  });

  it("marks an insertion as empty on the side it is missing from", () => {
    // start === end means "the counterpart inserted text here" — nothing to
    // paint on this side, but the range still exists so the renderer can
    // place a caret.
    const r = computeIntraLineRanges([del("abc"), add("abcd")]);
    expect(r[0]).toEqual({ start: 3, end: 3 });
    expect(r[1]).toEqual({ start: 3, end: 4 });
  });

  it("never lets the prefix and suffix scans overlap", () => {
    // "aaa" → "aaaaa" is the case where a naive suffix scan walks back past
    // the prefix and produces a negative-length range.
    const r = computeIntraLineRanges([del("aaa"), add("aaaaa")])!;
    for (const range of r) {
      if (range) expect(range.end).toBeGreaterThanOrEqual(range.start);
    }
    expect(spans([del("aaa"), add("aaaaa")])[1]).toBe("aa");
  });

  it("gives up when the lines share nothing", () => {
    // Whole-line colouring already tells that story; highlighting everything
    // is just noise.
    expect(spans([del("one"), add("two")])).toEqual([null, null]);
  });

  it("gives up when the only thing shared is a coincidence", () => {
    // "alpha" and "beta" share a trailing "a", which used to produce an
    // emphasis of "alph" → "bet" — announcing a precise edit where there was
    // a wholesale replacement. Highlighting four fifths of a line is worse
    // than highlighting none of it.
    expect(spans([del("alpha"), add("beta")])).toEqual([null, null]);
  });

  it("still highlights a one-character edit in a short line", () => {
    // The floor must not reach these: here the single shared character *is*
    // the edit, not an accident.
    expect(spans([del("a1"), add("a2")])).toEqual(["1", "2"]);
    expect(spans([del("ab"), add("ac")])).toEqual(["b", "c"]);
    expect(spans([del("abc"), add("abd")])).toEqual(["c", "d"]);
  });

  it("keeps highlighting a real single-token edit in a long line", () => {
    expect(
      spans([del("const timeout = 30;"), add("const timeout = 60;")])
    ).toEqual(["3", "6"]);
    expect(spans([del("int x = f(a);"), add("int x = g(a);")])).toEqual([
      "f",
      "g",
    ]);
  });

  it("skips a minified one-liner rather than highlighting inside it", () => {
    const long = "x".repeat(2000);
    expect(spans([del(long + "a"), add(long + "b")])).toEqual([null, null]);
  });

  it("pairs a run of deletions with the run of additions after it", () => {
    expect(
      spans([del("a1"), del("b1"), add("a2"), add("b2")])
    ).toEqual(["1", "1", "2", "2"]);
  });

  it("leaves the unpaired remainder of an uneven run alone", () => {
    const out = spans([del("a1"), del("b1"), del("c1"), add("a2")]);
    expect(out[0]).toBe("1");
    expect(out[1]).toBeNull();
    expect(out[2]).toBeNull();
  });

  it("does not pair across context lines", () => {
    expect(spans([del("a1"), ctx("---"), add("a2")])).toEqual([
      null,
      null,
      null,
    ]);
  });

  it("returns one entry per line, all null for a hunk with no edits", () => {
    const lines = [ctx("a"), ctx("b")];
    expect(computeIntraLineRanges(lines)).toEqual([null, null]);
    expect(computeIntraLineRanges([])).toEqual([]);
  });
});

describe("detectEolFlip", () => {
  it("names the direction of a line-ending change", () => {
    expect(detectEolFlip([del("code"), add("code\r")])).toBe("lf-to-crlf");
    expect(detectEolFlip([del("code\r"), add("code")])).toBe("crlf-to-lf");
  });

  it("is null when the content changed too", () => {
    expect(detectEolFlip([del("one"), add("two\r")])).toBeNull();
  });

  it("is null when both sides carry the same ending", () => {
    expect(detectEolFlip([del("a\r"), add("b\r")])).toBeNull();
    expect(detectEolFlip([del("a"), add("b")])).toBeNull();
  });

  it("one matching pair is enough, since a mixed-ending file still counts", () => {
    expect(
      detectEolFlip([del("a"), del("b"), add("a"), add("b\r")])
    ).toBe("lf-to-crlf");
  });

  it("is null for an empty hunk", () => {
    expect(detectEolFlip([])).toBeNull();
  });
});

describe("BIDI_CONTROL_RE", () => {
  it("catches the trojan-source overrides and the invisible marks", () => {
    // These can make rendered code read differently than it executes, which
    // is the entire point of warning about them.
    for (const ch of [
      "‪", "‫", "‬", "‭", "‮",
      "⁦", "⁧", "⁨", "⁩",
      "‎", "‏", "؜",
    ]) {
      expect(BIDI_CONTROL_RE.test(`const a = "${ch}";`)).toBe(true);
    }
  });

  it("does not fire on ordinary text, including non-Latin scripts", () => {
    for (const s of [
      'const a = "hello";',
      "const a = \"日本語\";",
      'const a = "العربية";',
      "",
    ]) {
      expect(BIDI_CONTROL_RE.test(s)).toBe(false);
    }
  });

  it("has no global flag, so `test` is not stateful", () => {
    // A /g regex reused across calls advances lastIndex and starts
    // alternating true/false, which is how this class of warning silently
    // stops firing on every other file.
    expect(BIDI_CONTROL_RE.global).toBe(false);
    const s = "a‮b";
    expect(BIDI_CONTROL_RE.test(s)).toBe(true);
    expect(BIDI_CONTROL_RE.test(s)).toBe(true);
  });
});
