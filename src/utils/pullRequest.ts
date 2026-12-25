import type { PrChecks, ProviderKind } from "../types";
import { validateRefName } from "./refName";

/** What this forge calls them. */
export function prNoun(kind: ProviderKind | null | undefined): {
  short: string;
  long: string;
} {
  return kind === "gitlab"
    ? { short: "MR", long: "merge request" }
    : { short: "PR", long: "pull request" };
}

/** One line for a tooltip. Empty when there is nothing to say. */
export function checksSummary(checks: PrChecks | null): string {
  if (!checks) return "";
  switch (checks.state) {
    case "none":
      return "No checks reported";
    case "pending":
      return "Checks running";
    case "success":
      return "Checks passed";
    case "failure":
      return checks.failed === 1
        ? "1 check failed"
        : `${checks.failed} checks failed`;
    case "unknown":
      return "Checks could not be fully read";
  }
}

export interface CreateFormInput {
  title: string;
  base: string;
  /** Name on origin; null when the branch isn't pushed. */
  head: string | null;
  localBranch: string | null;
}

/** Why Create is disabled, or null when it isn't. */
export function createBlockedReason(input: CreateFormInput): string | null {
  if (!input.localBranch) {
    return "Check out a branch first. A detached HEAD has nothing to propose.";
  }
  if (!input.head) return "This branch isn't on origin yet. Push it first.";
  const base = input.base.trim();
  if (!base) return "Choose a target branch.";
  const invalid = validateRefName(base, "branch");
  if (invalid) return invalid;
  if (base === input.head) {
    return `"${base}" can't be merged into itself. Choose another target branch.`;
  }
  if (!input.title.trim()) return "A title is required.";
  return null;
}
