// Dragging commits in the history list. Everything here only decides what a drop
// *means*: each one opens the dialog the context menu opens, and that dialog is
// what asks, so a drag can never rewrite history on its own.
import type { CommitSummary } from "../types";

export const COMMIT_DRAG_MIME = "application/x-gitsktop-commits";

export type CommitDropZone = "before" | "on" | "after";

/** The middle of a row means "onto" it; its edges mean "between". */
export function commitDropZone(y: number, top: number, height: number): CommitDropZone {
  const at = (y - top) / height;
  if (at < 0.25) return "before";
  if (at > 0.75) return "after";
  return "on";
}

export type CommitDrop =
  /** `commits` is oldest first, as the dialogs take them. */
  | { kind: "squash"; commits: CommitSummary[] }
  /** `commits` is the whole affected run; `order` is that run after the move. */
  | { kind: "reorder"; commits: CommitSummary[]; order: CommitSummary[] }
  | { kind: "refused"; reason: string };

/** Whether a drag can start or land. The filtered list is a subsequence, so what
 * looks adjacent in it needn't be, and a position in it isn't a position in the
 * history (the same reason repository rows refuse drops while filtered). */
export function commitDragBlocked(filter: string, operationInProgress: boolean): string | null {
  if (filter.trim() !== "") return "Clear the search to drag commits.";
  if (operationInProgress) return "Finish the operation in progress first.";
  return null;
}

/** Git's log can interleave branches by date, so a row's neighbour is only its
 * parent if the parent link says so. */
function isLinearRun(run: readonly CommitSummary[]): boolean {
  return run.every(
    (c, i) => c.parents.length === 1 && (i === run.length - 1 || c.parents[0] === run[i + 1].sha)
  );
}

/**
 * What dropping `dragged` on a row means. `rows` must be the unfiltered list,
 * newest first, as displayed.
 */
export function resolveCommitDrop(
  rows: readonly CommitSummary[],
  dragged: readonly string[],
  targetSha: string,
  zone: CommitDropZone
): CommitDrop | null {
  const moving = new Set(dragged);
  const targetIdx = rows.findIndex((c) => c.sha === targetSha);
  if (targetIdx < 0 || moving.size === 0) return null;
  if (!rows.some((c) => moving.has(c.sha))) return null;

  if (zone === "on") {
    if (moving.has(targetSha)) return null;
    const picked = rows.filter((c) => moving.has(c.sha) || c.sha === targetSha);
    const oldest = picked[picked.length - 1];
    if (picked.some((c) => c.parents.length > 1)) {
      return { kind: "refused", reason: "Merge commits can't be squashed." };
    }
    if (oldest.parents.length === 0) {
      return { kind: "refused", reason: "The first commit of a repository can't be squashed." };
    }
    // Same interleaving as reorder: side by side in a date-ordered log proves nothing.
    const span = rows.slice(
      rows.findIndex((c) => c.sha === picked[0].sha),
      rows.findIndex((c) => c.sha === oldest.sha) + 1
    );
    if (!isLinearRun(span)) {
      return {
        kind: "refused",
        reason: "These commits aren't a straight line of history, so they can't be squashed.",
      };
    }
    return { kind: "squash", commits: picked.slice().reverse() };
  }

  const movingIdx = rows.flatMap((c, i) => (moving.has(c.sha) ? [i] : []));
  // Insertion point in display order, counted before the moved rows come out.
  const insertAt = zone === "before" ? targetIdx : targetIdx + 1;
  const lo = Math.min(movingIdx[0], insertAt);
  const hi = Math.max(movingIdx[movingIdx.length - 1], insertAt - 1);
  const run = rows.slice(lo, hi + 1);
  const kept = run.filter((c) => !moving.has(c.sha));
  const keptBefore = rows.slice(lo, insertAt).filter((c) => !moving.has(c.sha)).length;
  const moved = run.filter((c) => moving.has(c.sha));
  const next = [...kept.slice(0, keptBefore), ...moved, ...kept.slice(keptBefore)];
  if (next.every((c, i) => c.sha === run[i].sha)) return null;
  if (!isLinearRun(run)) {
    return {
      kind: "refused",
      reason: run.some((c) => c.parents.length > 1)
        ? "Commits can't be reordered across a merge."
        : run.some((c) => c.parents.length === 0)
          ? "The first commit of a repository can't be reordered."
          : "These commits aren't a straight line of history, so they can't be reordered.",
    };
  }
  return { kind: "reorder", commits: run.slice().reverse(), order: next.slice().reverse() };
}

// The drag in progress. `dataTransfer` can't be read during dragover, and the
// branch list that takes a drop lives in the toolbar, far from the commit list.
export interface ActiveCommitDrag {
  repoPath: string;
  commits: CommitSummary[];
}

let active: ActiveCommitDrag | null = null;
let branchDropHandler: ((branch: string, drag: ActiveCommitDrag) => void) | null = null;

export const commitDrag = {
  begin(drag: ActiveCommitDrag) {
    active = drag;
  },
  end() {
    active = null;
  },
  current: () => active,
  /** CommitList owns the cherry-pick dialog, so it takes branch drops. */
  onBranchDrop(handler: typeof branchDropHandler) {
    branchDropHandler = handler;
    return () => {
      if (branchDropHandler === handler) branchDropHandler = null;
    };
  },
  dropOnBranch(branch: string) {
    if (active) branchDropHandler?.(branch, active);
    active = null;
  },
};
