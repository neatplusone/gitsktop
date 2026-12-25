/** One row of a side-by-side diff, as indices into the hunk's `lines`. Indices,
 * not copies: a split row selects through the same `hunk:line` key as a unified
 * one, so nothing downstream can tell which mode the user picked a line in. */
export interface SplitPair {
  left: number | null;
  right: number | null;
}

/** Context sits on both sides; a run of changes pairs removals with additions in
 * order, and the longer side runs on against blanks. */
export function pairHunkLines(lines: readonly { kind: string }[]): SplitPair[] {
  const pairs: SplitPair[] = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i].kind === "context") {
      pairs.push({ left: i, right: i });
      i++;
      continue;
    }
    const dels: number[] = [];
    const adds: number[] = [];
    for (; i < lines.length && lines[i].kind !== "context"; i++) {
      (lines[i].kind === "del" ? dels : adds).push(i);
    }
    for (let n = 0; n < Math.max(dels.length, adds.length); n++) {
      pairs.push({ left: dels[n] ?? null, right: adds[n] ?? null });
    }
  }
  return pairs;
}
