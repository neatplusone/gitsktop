/** Which repository rows are picked for a multi-row action. Pure, so the click
 *  rules can be tested without a sidebar. */
export interface RepoSelection {
  paths: string[];
  /** Where a Shift+click range starts. */
  anchor: string | null;
}

export const NO_SELECTION: RepoSelection = { paths: [], anchor: null };

/**
 * The selection after a Ctrl/Cmd or Shift click.
 *
 * The open repository is highlighted like a selected row, so the first
 * Ctrl+click on another row picks both, as a file manager would. `rows` is what
 * is on screen, in order; anything else is dropped, so an action never reaches a
 * repository the user can't see.
 */
export function clickSelect(
  sel: RepoSelection,
  rows: string[],
  active: string | null,
  clicked: string,
  range: boolean
): RepoSelection {
  const visible = sel.paths.filter((p) => rows.includes(p));
  const openRow = active !== null && rows.includes(active) ? active : null;

  if (range) {
    const from =
      sel.anchor !== null && rows.includes(sel.anchor) ? sel.anchor : openRow ?? clicked;
    const [a, b] = [rows.indexOf(from), rows.indexOf(clicked)].sort((x, y) => x - y);
    return { paths: rows.slice(a, b! + 1), anchor: from };
  }

  const base = visible.length === 0 && openRow && openRow !== clicked ? [openRow] : visible;
  const next = base.includes(clicked)
    ? base.filter((p) => p !== clicked)
    : [...base, clicked];
  // Row order, not click order: the moved repositories keep their arrangement.
  return { paths: rows.filter((p) => next.includes(p)), anchor: clicked };
}
