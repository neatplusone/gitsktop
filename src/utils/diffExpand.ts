// Context revealed between hunks. Everything here is display only and has its
// own row type on purpose: `file.hunks` is never spliced, because line selection
// and hunk staging address lines by index into exactly what git produced, and a
// revealed row among them would shift every index after it.
import type { DiffHunk } from "../types";
import { hunkPositions } from "./diffTokens";

export const EXPAND_STEP = 20;

/** The lines git left out in front of hunk `index`; `hunks.length` is the tail. */
export interface DiffGap {
  index: number;
  position: "leading" | "between" | "trailing";
  /** First hidden line, numbered on the new side. */
  firstLine: number;
  /** The same line, numbered on the old side. */
  firstOldLine: number;
  /** Null for the tail: the hunks don't say where the file ends. */
  count: number | null;
}

export interface GapReveal {
  /** Revealed from the top of the gap, under the hunk above. */
  top: number;
  /** Revealed from the bottom of the gap, over the hunk below. */
  bottom: number;
}

export interface ExpandedRow {
  /** New-side line number. */
  lineNo: number;
  /** Old-side line number. They differ by what the hunks above added or removed. */
  oldLineNo: number;
  content: string;
}

/** A hunk's real extent on one side. With zero lines on that side git writes the
 * line *before* the hunk as its start (`@@ -5,0 +6,2 @@`). */
function span(start: number, count: number): { first: number; end: number } {
  const first = count === 0 ? start + 1 : start;
  return { first, end: first + count };
}

export function computeGaps(hunks: DiffHunk[]): DiffGap[] {
  if (hunks.length === 0) return [];
  const gaps: DiffGap[] = [];
  let oldNext = 1;
  let newNext = 1;
  hunks.forEach((hunk, index) => {
    const oldSpan = span(hunk.old_start, hunk.old_lines);
    const newSpan = span(hunk.new_start, hunk.new_lines);
    const count = newSpan.first - newNext;
    // Unchanged lines are the same count on both sides. If they aren't, these
    // numbers can't be trusted to say which lines are hidden.
    if (count > 0 && oldSpan.first - oldNext === count) {
      gaps.push({
        index,
        position: index === 0 ? "leading" : "between",
        firstLine: newNext,
        firstOldLine: oldNext,
        count,
      });
    }
    oldNext = oldSpan.end;
    newNext = newSpan.end;
  });
  const last = hunks[hunks.length - 1];
  const reachesEof = last.lines.some((l) => l.no_newline && l.kind !== "del");
  if (!reachesEof) {
    gaps.push({ index: hunks.length, position: "trailing", firstLine: newNext, firstOldLine: oldNext, count: null });
  }
  return gaps;
}

/** A blob's lines. The final newline ends a line rather than starting one. */
export function blobLines(text: string): string[] {
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** Whether a blob is the file these hunks were cut from. A diff refreshes on its
 * own schedule and the file can move underneath it, and a revealed line is only
 * honest if it's what really sits at that number. A carriage return is ignored
 * because the diff may have normalised it, all whitespace under `-w`. */
export function blobMatchesHunks(
  hunks: DiffHunk[],
  lines: readonly string[],
  ignoreWhitespace: boolean
): boolean {
  const norm = (s: string) => (ignoreWhitespace ? s.replace(/\s+/g, "") : s.replace(/\r$/, ""));
  return hunks.every((hunk) => {
    const positions = hunkPositions(hunk);
    return hunk.lines.every((line, i) => {
      const pos = positions[i];
      if (!pos || pos.side !== "new") return true;
      const actual = lines[pos.lineNo - 1];
      return actual !== undefined && norm(actual) === norm(line.content);
    });
  });
}

export interface GapBlock {
  gap: DiffGap;
  top: ExpandedRow[];
  bottom: ExpandedRow[];
  /** Lines still hidden; null when the tail's length isn't known yet. */
  hidden: number | null;
}

/** What a gap shows, given how far it's been opened. `lines` is null until read,
 * and then nothing is revealed yet whatever was asked for. */
export function revealGap(
  gap: DiffGap,
  reveal: GapReveal | undefined,
  lines: readonly string[] | null
): GapBlock {
  if (!lines) return { gap, top: [], bottom: [], hidden: gap.count };
  const available = lines.length - (gap.firstLine - 1);
  const count = Math.max(0, gap.count === null ? available : Math.min(gap.count, available));
  const topCount = Math.min(reveal?.top ?? 0, count);
  const bottomCount = Math.min(reveal?.bottom ?? 0, count - topCount);
  const row = (lineNo: number): ExpandedRow => ({
    lineNo,
    oldLineNo: gap.firstOldLine + (lineNo - gap.firstLine),
    content: lines[lineNo - 1],
  });
  const end = gap.firstLine + count;
  return {
    gap,
    top: Array.from({ length: topCount }, (_, i) => row(gap.firstLine + i)),
    bottom: Array.from({ length: bottomCount }, (_, i) => row(end - bottomCount + i)),
    hidden: count - topCount - bottomCount,
  };
}
