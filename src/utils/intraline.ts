/// Intra-line diff emphasis: for paired del/add lines, find the changed
/// span so the renderer can highlight the actual edit instead of the whole
/// line. Prefix/suffix trimming (not a full LCS) — exact for the dominant
/// single-edit-per-line case and never worse than no highlight.

import type { DiffLine } from "../types";

export interface IntraRange {
  /** Changed span as [start, end) into the line's content. start === end
   * means "the counterpart line inserted/removed text here" — nothing to
   * paint on this side. */
  start: number;
  end: number;
}

/** Lines longer than this skip emphasis — prefix/suffix scans are O(n) but
 * highlighting inside minified one-liners is noise anyway. */
const MAX_EMPHASIS_LINE_LEN = 1024;

function pairRanges(a: string, b: string): [IntraRange, IntraRange] | null {
  if (a.length > MAX_EMPHASIS_LINE_LEN || b.length > MAX_EMPHASIS_LINE_LEN) {
    return null;
  }
  const min = Math.min(a.length, b.length);
  let prefix = 0;
  while (prefix < min && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < min - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }
  // Too little in common → these aren't really "the same line edited";
  // whole-line colouring already tells that story.
  //
  // Zero shared characters is the obvious case, but one is nearly as bad and
  // was slipping through: "alpha" → "beta" happens to share a trailing "a",
  // so the emphasis covered "alph" → "bet" and announced a precise edit where
  // there was a wholesale replacement. Highlighting four fifths of a line is
  // worse than highlighting none of it, and this function's own contract is
  // "never worse than no highlight".
  //
  // The floor only applies once there is a line long enough for a single
  // shared character to be a coincidence. Short lines — "a1" → "a2",
  // "ab" → "ac" — keep their one-character commonality, because there it is
  // the edit, not an accident.
  const common = prefix + suffix;
  const longEnoughToBeCoincidence = a.length > 3 || b.length > 3;
  if (common === 0 || (common < 2 && longEnoughToBeCoincidence)) return null;
  const ra: IntraRange = { start: prefix, end: a.length - suffix };
  const rb: IntraRange = { start: prefix, end: b.length - suffix };
  // Identical lines (can happen with whitespace-mode diffs) → nothing.
  if (ra.start >= ra.end && rb.start >= rb.end) return null;
  return [ra, rb];
}

/**
 * Per-line emphasis ranges for one hunk. Pairing rule: within a hunk, a run
 * of consecutive `del` lines immediately followed by a run of `add` lines
 * pairs index-wise (i-th del ↔ i-th add) — the shape `git diff` emits for
 * modified regions. Unpaired lines and context get `null`.
 */
export function computeIntraLineRanges(
  lines: DiffLine[]
): (IntraRange | null)[] {
  const out: (IntraRange | null)[] = new Array(lines.length).fill(null);
  let i = 0;
  while (i < lines.length) {
    if (lines[i].kind !== "del") {
      i++;
      continue;
    }
    const delStart = i;
    while (i < lines.length && lines[i].kind === "del") i++;
    const addStart = i;
    while (i < lines.length && lines[i].kind === "add") i++;
    const pairs = Math.min(addStart - delStart, i - addStart);
    for (let k = 0; k < pairs; k++) {
      const d = delStart + k;
      const a = addStart + k;
      const ranges = pairRanges(lines[d].content, lines[a].content);
      if (ranges) {
        out[d] = ranges[0];
        out[a] = ranges[1];
      }
    }
  }
  return out;
}

/**
 * Detect a line-ending flip: a paired del/add whose contents are identical
 * except one side carries the trailing `\r` (the diff parser preserves it —
 * lines split on `\n` only). Returns the direction of the change, or null.
 * One matching pair is enough: mixed-ending files still warrant the banner.
 */
export function detectEolFlip(
  lines: DiffLine[]
): "lf-to-crlf" | "crlf-to-lf" | null {
  let i = 0;
  while (i < lines.length) {
    if (lines[i].kind !== "del") {
      i++;
      continue;
    }
    const delStart = i;
    while (i < lines.length && lines[i].kind === "del") i++;
    const addStart = i;
    while (i < lines.length && lines[i].kind === "add") i++;
    const pairs = Math.min(addStart - delStart, i - addStart);
    for (let k = 0; k < pairs; k++) {
      const d = lines[delStart + k].content;
      const a = lines[addStart + k].content;
      const dCr = d.endsWith("\r");
      const aCr = a.endsWith("\r");
      if (dCr === aCr) continue;
      const dStripped = dCr ? d.slice(0, -1) : d;
      const aStripped = aCr ? a.slice(0, -1) : a;
      if (dStripped === aStripped) {
        return aCr ? "lf-to-crlf" : "crlf-to-lf";
      }
    }
  }
  return null;
}

/** Bidirectional Unicode control characters (trojan-source vectors) plus
 * the invisible LRM/RLM/ALM marks. Presence anywhere in a diff warrants a
 * review warning — they can make rendered code read differently than it
 * executes. Escapes only: LRE-RLO U+202A-202E, isolates U+2066-2069,
 * LRM/RLM U+200E/200F, ALM U+061C. */
export const BIDI_CONTROL_RE =
  /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/;
