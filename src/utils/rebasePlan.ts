import type { TodoAction } from "../types";

/**
 * The decisions behind the interactive-rebase todo editor, as pure functions.
 *
 * Same split as `commitGraph` and `textBox`: the dialog is a thin shell, and
 * the part that gates a **destructive** button lives here where it can be
 * tested without standing up four contexts. Getting `planProblem` wrong either
 * blocks a legal rewrite or lets an illegal one reach git, and only one of
 * those is visible.
 */

/** Actions that need a message supplied up front. */
export const NEEDS_MESSAGE: readonly TodoAction[] = ["reword", "squash"];

/** Actions that fold a commit into the one before it. */
export const MELDS: readonly TodoAction[] = ["squash", "fixup"];

export interface PlanRow {
  action: TodoAction;
  /** The message typed for `reword` / `squash`. Ignored for other actions. */
  message: string;
  /** For the error text, so it names the commit rather than a row number. */
  shortSha: string;
}

export interface PlanSummary {
  /** Not dropped. */
  kept: number;
  /** Folded into the commit before them. */
  melded: number;
  dropped: number;
  /** How many commits the range will hold afterwards. */
  resulting: number;
  /** True when the rebase will stop part-way on purpose. */
  stops: boolean;
}

export function planSummary(rows: PlanRow[]): PlanSummary {
  const dropped = rows.filter((r) => r.action === "drop").length;
  const melded = rows.filter((r) => MELDS.includes(r.action)).length;
  const kept = rows.length - dropped;
  return {
    kept,
    melded,
    dropped,
    // A melded commit is kept — its changes survive — but it stops being a
    // commit of its own, so it does not count toward the result.
    resulting: kept - melded,
    stops: rows.some((r) => r.action === "edit"),
  };
}

/**
 * Why this plan cannot run, or `null` if it can.
 *
 * The backend refuses all of these too. Doing it here as well is what makes
 * the button dead rather than the operation failing after a click, which for
 * a history rewrite is the difference between a typo and a scare.
 */
export function planProblem(
  rows: PlanRow[],
  /** Whether the oldest commit in the selection is the start of history. It
   *  has no commit before it, so nothing can meld into it. */
  oldestIsRoot: boolean
): string | null {
  if (rows.length === 0) return "Nothing selected.";

  const { kept } = planSummary(rows);
  if (kept === 0) {
    return "That drops every commit. Reset the branch instead if that is what you want.";
  }

  const missing = rows.find(
    (r) => NEEDS_MESSAGE.includes(r.action) && !r.message.trim()
  );
  if (missing) {
    const what = missing.action === "reword" ? "Reword" : "Squash";
    return `${what} needs a message (${missing.shortSha}).`;
  }

  if (oldestIsRoot && MELDS.includes(rows[0].action)) {
    return "The oldest commit here is the start of history — there is nothing above it to meld into.";
  }

  return null;
}

/**
 * The equivalent `git rebase -i` todo, for hint mode.
 *
 * Written in git's own vocabulary rather than the `fixup`-plus-amend form
 * actually run. That is not a fudge: the two produce identical history, and
 * this is the version worth learning. The reason the real one differs is that
 * git gives an editor no way to know which of several commits it is being run
 * for, so messages cannot be fed to `reword` and `squash` that way.
 */
export function todoPreview(
  rows: Array<PlanRow & { subject: string }>
): string {
  return rows
    .map((r) => `${r.action} ${r.shortSha} ${r.subject}`)
    .join("\n");
}
