import { appErrorMessage } from "../api";
import type { StashEntry } from "../types";

/**
 * Written by `git_cli::left_stash_message` when "Leave on branch" parks a dirty
 * tree. A Rust test pins the format. A renamed stash loses it and so isn't
 * offered back, which is right: renaming is the user taking it over.
 */
const LEFT_STASH_MARKER = "Gitsktop: changes left on ";

/** Stashes "Leave on branch" made for `branch`, newest first. The Bring flow's
 *  stashes say something else, since those changes went with the user. */
export function findLeftStashes(
  stashes: StashEntry[],
  branch: string
): StashEntry[] {
  const marker = `${LEFT_STASH_MARKER}${branch} (`;
  return stashes
    .filter((s) => s.branch === branch && s.message.includes(marker))
    .sort((a, b) => a.idx - b.idx);
}

/**
 * What the toolbar last saw. `branch` is `undefined` until a status for this
 * repository has been read, and `null` on a detached HEAD.
 */
export interface BranchWatch {
  repo: string | null;
  branch: string | null | undefined;
}

/**
 * Tell a branch change from a repository change.
 *
 * On a switch, children's effects run before RepoProvider's reset, so the first
 * render for the new repository still carries the old one's status. That value
 * must not be recorded as this repository's branch, or the real answer would
 * look like a branch switch and offer a stash nobody just came back to.
 */
export function advanceBranchWatch(
  prev: BranchWatch,
  repo: string | null,
  branch: string | null | undefined
): { next: BranchWatch; arrivedOn: string | null } {
  if (prev.repo !== repo) {
    return { next: { repo, branch: undefined }, arrivedOn: null };
  }
  // No status right now says nothing about where HEAD is.
  if (branch === undefined || branch === prev.branch) {
    return { next: prev, arrivedOn: null };
  }
  const arrivedOn = prev.branch !== undefined && branch !== null ? branch : null;
  return { next: { repo, branch }, arrivedOn };
}

/** A conflicted apply or pop isn't data loss, since git keeps the entry, but
 *  git's own text doesn't say so. */
export function friendlyStashError(e: unknown): string {
  const msg = appErrorMessage(e);
  if (/conflict/i.test(msg)) {
    return "Some stashed changes conflict with your working tree. The conflicts are now in your files (see the Changes list) and the stash entry was kept as a backup.";
  }
  return msg;
}
