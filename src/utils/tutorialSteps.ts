/**
 * The tutorial's steps, worked out from what's really in the repository. It's only
 * a read of the state, so doing a step from a terminal counts, and undoing one
 * moves the panel back.
 */
import type { TutorialState } from "../types";

export const PRACTICE_FILE = "practice.txt";

export interface TutorialStep {
  title: string;
  detail: string;
  done: boolean;
}

export function tutorialSteps(s: TutorialState): TutorialStep[] {
  const merged = s.main_has_practice_file;
  const committedOnBranch = merged || s.branch_has_practice_file;
  const branched = merged || s.has_other_branch;
  const committed = branched || s.commits_on_main >= 2;
  const edited = committed || s.dirty;
  return [
    {
      title: "Change a file",
      detail: "Open README.md in this folder, change a line and save it. It appears under Changes.",
      done: edited,
    },
    {
      title: "Commit it",
      detail: "Tick the file, write a summary (Ctrl+G jumps there) and press Commit.",
      done: committed,
    },
    {
      title: "Create a branch",
      detail: "Press Ctrl+Shift+N and name it anything you like. New work goes there from now on.",
      done: branched,
    },
    {
      title: "Commit on your branch",
      detail: `Create a file called ${PRACTICE_FILE} in this folder, then commit it on the new branch.`,
      done: committedOnBranch,
    },
    {
      title: "Merge it back",
      detail: "Press Ctrl+B and switch to main, then use Branch → Merge into current branch… and pick your branch.",
      done: merged,
    },
  ];
}

/** Index of the first unfinished step, or null when all are done. */
export function currentStep(steps: TutorialStep[]): number | null {
  const i = steps.findIndex((s) => !s.done);
  return i === -1 ? null : i;
}
