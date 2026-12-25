/**
 * Keyboard order for the changes list. Pure, so the decisions that gate a
 * stage or a preview are testable without a DOM.
 *
 * The order comes from the sections as drawn, not from the flat filtered list:
 * status order and section order differ, and Down has to mean the row below.
 */
export interface ChangeBuckets<T> {
  conflicted: T[];
  staged: T[];
  stagedAndUnstaged: T[];
  unstaged: T[];
  untracked: T[];
}

export function flattenRows<T extends { path: string }>(
  buckets: ChangeBuckets<T>
): string[] {
  return [
    ...buckets.conflicted,
    ...buckets.staged,
    ...buckets.stagedAndUnstaged,
    ...buckets.unstaged,
    ...buckets.untracked,
  ].map((c) => c.path);
}

export type NavKey = "ArrowUp" | "ArrowDown" | "Home" | "End";

export function isNavKey(key: string): key is NavKey {
  return key === "ArrowUp" || key === "ArrowDown" || key === "Home" || key === "End";
}

/** Where a key lands. Stops at the ends rather than wrapping, and a current
 *  row that has gone counts as not being anywhere yet. */
export function nextPath(
  order: string[],
  current: string | null,
  key: NavKey
): string | null {
  if (order.length === 0) return null;
  if (key === "Home") return order[0]!;
  if (key === "End") return order[order.length - 1]!;
  const at = current === null ? -1 : order.indexOf(current);
  if (at < 0) return key === "ArrowDown" ? order[0]! : order[order.length - 1]!;
  const next = key === "ArrowDown" ? at + 1 : at - 1;
  return order[Math.min(Math.max(next, 0), order.length - 1)]!;
}

/** The row now at `index`, or the last one when the list got shorter. This is
 *  where focus falls when its row was filtered or discarded away. */
export function pathAtIndex(order: string[], index: number): string | null {
  if (order.length === 0) return null;
  return order[Math.min(Math.max(index, 0), order.length - 1)]!;
}
