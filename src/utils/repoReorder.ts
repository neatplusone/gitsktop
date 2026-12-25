import type { CheckoutRow } from "./nestCheckouts";

export type DropPos = "before" | "after";

/** `dragId` moved directly before or after `targetId`. */
export function moveBefore(
  ids: string[],
  dragId: string,
  targetId: string,
  pos: DropPos
): string[] {
  if (dragId === targetId) return ids;
  const without = ids.filter((id) => id !== dragId);
  const targetIdx = without.indexOf(targetId);
  if (targetIdx < 0) return ids;
  const idx = targetIdx + (pos === "after" ? 1 : 0);
  return [...without.slice(0, idx), dragId, ...without.slice(idx)];
}

export interface RepoDrop {
  /** The row to insert beside, in stored order. */
  anchor: string;
  pos: DropPos;
  /** The row the insertion line is drawn on. Differs from `anchor` when the
   *  line sits under a parent's last worktree. */
  lineRow: string;
}

/**
 * Where a dragged repository lands when held over a row, or null if it can't.
 *
 * The list is shown pinned-first with worktrees nested under their parent, and
 * neither of those is stored order, so a drop has to be one that display order
 * can actually show. Anything else would snap back on the next render.
 *
 * `rows` must be the unfiltered list: a filter that hides a parent promotes its
 * worktrees to the top level, where these rules can't see whose they are.
 */
export function resolveRepoDrop<T extends { path: string; pinned: boolean }>(
  rows: CheckoutRow<T>[],
  draggedPath: string,
  overPath: string,
  pos: DropPos
): RepoDrop | null {
  if (draggedPath === overPath) return null;
  const dragIdx = rows.findIndex((r) => r.repo.path === draggedPath);
  const overIdx = rows.findIndex((r) => r.repo.path === overPath);
  if (dragIdx < 0 || overIdx < 0) return null;

  const parentIdx = (i: number) => {
    while (rows[i]!.depth > 0) i--;
    return i;
  };
  const dragged = rows[dragIdx]!;
  const over = rows[overIdx]!;

  // The sort runs before nesting, so a pinned worktree stays ahead of its
  // unpinned siblings no matter what order they are stored in.
  if (dragged.depth > 0) {
    if (over.depth === 0 || parentIdx(dragIdx) !== parentIdx(overIdx)) return null;
    if (over.repo.pinned !== dragged.repo.pinned) return null;
    return { anchor: overPath, pos, lineRow: overPath };
  }

  // A parent and its worktrees are one block to a top-level row. Always anchor
  // on the parent: worktrees can sit anywhere in stored order, so being beside
  // one says nothing about where the row ends up.
  const parent = rows[parentIdx(overIdx)]!;
  if (parent.repo.path === draggedPath) return null;
  if (parent.repo.pinned !== dragged.repo.pinned) return null;
  if (over === parent && pos === "before") {
    return { anchor: parent.repo.path, pos, lineRow: parent.repo.path };
  }
  let last = parentIdx(overIdx);
  while (rows[last + 1]?.depth) last++;
  return {
    anchor: parent.repo.path,
    pos: "after",
    lineRow: rows[last]!.repo.path,
  };
}
