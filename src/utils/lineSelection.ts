import type { DiffHunk, DiffLine, FileDiff, HunkLineSelection } from "../types";

/** One selected diff line, as `hunk:line`. */
export type LineSelection = ReadonlySet<string>;

export const EMPTY_SELECTION: LineSelection = new Set<string>();

export interface LinePos {
  hunk: number;
  line: number;
}

export function lineKey(hunk: number, line: number): string {
  return `${hunk}:${line}`;
}

function parseKey(key: string): LinePos {
  const [hunk, line] = key.split(":").map(Number);
  return { hunk, line };
}

export function isSelectableLine(line: DiffLine): boolean {
  return line.kind === "add" || line.kind === "del";
}

/** Whether this diff's lines can be picked at all. The backend refuses these
 * too; this only avoids offering a gutter that can't succeed. A new file's
 * hunk has no real context, so a context line there is the display cap's
 * "… (n more lines)", and the indices stop partway through the file. */
export function lineStagingBlocked(file: FileDiff): boolean {
  if (file.is_binary) return true;
  return file.hunks.some(
    (h) =>
      (h.old_lines === 0 && h.lines.some((l) => l.kind === "context")) ||
      h.lines.some((l) => /^Subproject commit [0-9a-f]+/.test(l.content))
  );
}

/** Every selectable line in display order. */
export function selectableLines(hunks: DiffHunk[]): LinePos[] {
  const out: LinePos[] = [];
  hunks.forEach((h, hunk) =>
    h.lines.forEach((l, line) => {
      if (isSelectableLine(l)) out.push({ hunk, line });
    })
  );
  return out;
}

/** The other half of a `-x` / `+x` pair differing only in the final newline.
 * Selecting one alone would delete or duplicate the line, so the two move
 * together. Mirrors `check_newline_pairs` in `git_cli.rs`. */
export function newlinePartners(hunk: DiffHunk, index: number): number[] {
  return partnersOf(hunk).get(index) ?? [];
}

const NO_PARTNERS: ReadonlyMap<number, number[]> = new Map();
const partnerCache = new WeakMap<DiffHunk, ReadonlyMap<number, number[]>>();

/** Every pair in a hunk, worked out once. A pair needs a line with the
 * no-newline marker, and a real diff has at most two of those per hunk, so a
 * 20,000-line replacement costs one walk rather than a block scan per line,
 * which is what made selecting it freeze the window. */
function partnersOf(hunk: DiffHunk): ReadonlyMap<number, number[]> {
  const cached = partnerCache.get(hunk);
  if (cached) return cached;
  let found: Map<number, number[]> | null = null;
  const { lines } = hunk;
  for (let start = 0; start < lines.length; ) {
    if (lines[start].kind === "context") {
      start++;
      continue;
    }
    let end = start;
    const marked: number[] = [];
    for (; end < lines.length && lines[end].kind !== "context"; end++) {
      if (lines[end].no_newline) marked.push(end);
    }
    for (const m of marked) {
      for (let i = start; i < end; i++) {
        if (
          lines[i].kind !== lines[m].kind &&
          lines[i].content === lines[m].content &&
          !lines[i].no_newline
        ) {
          found ??= new Map();
          found.set(m, [...(found.get(m) ?? []), i]);
          found.set(i, [...(found.get(i) ?? []), m].sort((a, b) => a - b));
        }
      }
    }
    start = end;
  }
  const result = found ?? NO_PARTNERS;
  partnerCache.set(hunk, result);
  return result;
}

/** Mutates `sel`, so a range can copy once rather than once per line. */
function applyLine(
  hunks: DiffHunk[],
  sel: Set<string>,
  pos: LinePos,
  on: boolean
): void {
  const keys = [
    pos.line,
    ...newlinePartners(hunks[pos.hunk], pos.line),
  ].map((line) => lineKey(pos.hunk, line));
  for (const key of keys) {
    if (on) sel.add(key);
    else sel.delete(key);
  }
}

export function isLineSelected(sel: LineSelection, pos: LinePos): boolean {
  return sel.has(lineKey(pos.hunk, pos.line));
}

/** Set one line, and its newline partner, on or off. */
export function setLine(
  hunks: DiffHunk[],
  sel: LineSelection,
  pos: LinePos,
  on: boolean
): LineSelection {
  const next = new Set(sel);
  applyLine(hunks, next, pos, on);
  return next;
}

/** `base` with every selectable line from `anchor` to `target` set on or off.
 * Taking a base rather than the current selection is what lets a drag shrink
 * back over lines it passed. */
export function setRange(
  hunks: DiffHunk[],
  base: LineSelection,
  anchor: LinePos,
  target: LinePos,
  on: boolean
): LineSelection {
  const order = selectableLines(hunks);
  const at = (p: LinePos) =>
    order.findIndex((o) => o.hunk === p.hunk && o.line === p.line);
  const a = at(anchor);
  const b = at(target);
  if (a < 0 || b < 0) return base;
  const next = new Set(base);
  for (let i = Math.min(a, b); i <= Math.max(a, b); i++) {
    applyLine(hunks, next, order[i], on);
  }
  return next;
}

/** The selectable line `delta` steps from `from`, staying put at either end. */
export function stepLine(
  hunks: DiffHunk[],
  from: LinePos,
  delta: number
): LinePos {
  const order = selectableLines(hunks);
  const at = order.findIndex((o) => o.hunk === from.hunk && o.line === from.line);
  if (at < 0) return from;
  return order[Math.min(Math.max(at + delta, 0), order.length - 1)];
}

export interface SelectionCounts {
  added: number;
  removed: number;
}

export function countSelection(
  hunks: DiffHunk[],
  sel: LineSelection
): SelectionCounts {
  const counts = { added: 0, removed: 0 };
  for (const key of sel) {
    const { hunk, line } = parseKey(key);
    const l = hunks[hunk]?.lines[line];
    if (l?.kind === "add") counts.added++;
    else if (l?.kind === "del") counts.removed++;
  }
  return counts;
}

/** What the backend needs: indices, plus the text shown at each so it can
 * refuse if the file has moved since. */
export function toHunkSelections(
  hunks: DiffHunk[],
  sel: LineSelection
): HunkLineSelection[] {
  const out: HunkLineSelection[] = [];
  hunks.forEach((h, hunk_index) => {
    const line_indices: number[] = [];
    const expected_lines: string[] = [];
    h.lines.forEach((l, li) => {
      if (!sel.has(lineKey(hunk_index, li)) || !isSelectableLine(l)) return;
      line_indices.push(li);
      expected_lines.push(`${l.kind === "add" ? "+" : "-"}${l.content}`);
    });
    if (line_indices.length > 0) {
      out.push({ hunk_index, line_indices, expected_lines });
    }
  });
  return out;
}
