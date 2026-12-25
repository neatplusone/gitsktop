import type { BranchCompare } from "../types";

/** The sentences that explain an unusual comparison. Empty for a plain one. */
export function compareNotices(
  c: BranchCompare,
  base: string,
  head: string
): string[] {
  const notes: string[] = [];
  if (c.base_sha === c.head_sha) {
    notes.push(`${base} and ${head} point at the same commit.`);
  } else if (c.merge_base === null) {
    notes.push(
      `${base} and ${head} have unrelated histories, so there's no merge base and no diff to show.`
    );
  } else if (c.ahead_total === 0) {
    notes.push(`${head} has nothing that ${base} doesn't.`);
  }
  if (c.ahead.length < c.ahead_total) {
    notes.push(`Showing the newest ${c.ahead.length} of ${c.ahead_total} commits ahead.`);
  }
  if (c.behind.length < c.behind_total) {
    notes.push(`Showing the newest ${c.behind.length} of ${c.behind_total} commits behind.`);
  }
  return notes;
}

/** Keep the open file across a reload if it's still in the diff. */
export function pickCompareFile(
  paths: string[],
  current: string | null
): string | null {
  return current !== null && paths.includes(current) ? current : (paths[0] ?? null);
}
