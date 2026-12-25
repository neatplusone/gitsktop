import type { CheckoutInfo } from "../types";

/**
 * Nest a repository's linked worktrees under its main checkout.
 *
 * Two rows are checkouts of the same repository when their `common_dir`
 * matches. The main checkout is the one that is not linked; every linked one
 * becomes its child, rendered immediately after it and indented.
 *
 * **Indent, not group.** Grouping would reorder the list — pinned repos would
 * stop being at the top, and the order someone arranged their workspace in
 * would be replaced by an order git chose. Indenting leaves the top level
 * exactly as it was and only moves the worktrees, which had no meaningful
 * place of their own.
 */
export interface CheckoutRow<T> {
  repo: T;
  /** 0 for a top-level row, 1 for a worktree under its parent. */
  depth: number;
  /** True when this row has worktrees nested under it. */
  hasChildren: boolean;
}

export function nestCheckouts<T extends { path: string }>(
  /** Already filtered and sorted. Nesting composes on top rather than
   *  replacing either. */
  repos: T[],
  infos: Record<string, CheckoutInfo | null | undefined>
): CheckoutRow<T>[] {
  // Only checkouts present in *this* list can be parents. A worktree whose
  // main checkout was never added to the workspace, or which the filter just
  // hid, has nothing to nest under and stays where it is — inventing a parent
  // row would show a repository the user did not add.
  const parentByCommon = new Map<string, string>();
  for (const r of repos) {
    const info = infos[r.path];
    if (info && !info.linked) parentByCommon.set(info.common_dir, r.path);
  }

  const children = new Map<string, T[]>();
  const top: T[] = [];
  for (const r of repos) {
    const info = infos[r.path];
    const parent =
      info && info.linked ? parentByCommon.get(info.common_dir) : undefined;
    if (parent && parent !== r.path) {
      const list = children.get(parent);
      if (list) list.push(r);
      else children.set(parent, [r]);
    } else {
      top.push(r);
    }
  }

  const out: CheckoutRow<T>[] = [];
  for (const r of top) {
    const kids = children.get(r.path) ?? [];
    out.push({ repo: r, depth: 0, hasChildren: kids.length > 0 });
    // A pinned worktree does not float to the top on its own: it stays with
    // its parent. Pinning orders the top level, and a child adrift from the
    // repository it belongs to would say less than it does in place.
    for (const c of kids) out.push({ repo: c, depth: 1, hasChildren: false });
  }
  return out;
}
