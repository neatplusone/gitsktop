import type { OperationKind } from "../types";

/**
 * How to say an in-progress git operation in a sentence.
 *
 * Present participles, because every use site reads as "this repository is
 * <label>" — a workspace card's tag, a sidebar row's tooltip. The banner in
 * `ConflictOperationBanner` has room for its own fuller wording and keeps it.
 *
 * Shared because the sidebar and the workspace overview must not disagree
 * about what a repository is doing; the list was written once in the overview
 * and then wanted in two more places.
 */
const OPERATION_LABELS: Record<string, string> = {
  merge: "merging",
  cherry_pick: "cherry-picking",
  revert: "reverting",
  rebase: "rebasing",
};

/** Falls back to the raw kind, so a future operation the backend learns about
 *  shows up as something rather than as nothing. */
export function operationLabel(kind: OperationKind | string): string {
  return OPERATION_LABELS[kind] ?? String(kind);
}
