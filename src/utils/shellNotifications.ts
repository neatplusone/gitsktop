/**
 * When a desktop notification is worth sending. Pure so the "don't nag" rules can
 * be tested. Both kinds fire only while unfocused: anyone looking at the window
 * can already see the result.
 */
export interface ChecksSnapshot {
  /** Identifies what the checks are about, so a branch switch isn't a transition. */
  key: string;
  state: string | null;
}

export interface Notice {
  title: string;
  body: string;
}

export function checksNotice(
  prev: ChecksSnapshot | null,
  next: ChecksSnapshot,
  focused: boolean,
  label: string
): Notice | null {
  if (focused || !prev || prev.key !== next.key) return null;
  if (prev.state !== "pending" || next.state === "pending" || next.state === null) {
    return null;
  }
  return next.state === "success"
    ? { title: "Checks passed", body: label }
    : next.state === "failure"
      ? { title: "Checks failed", body: label }
      : null;
}

/** Below this, an operation is over before you've looked away. */
export const LONG_OP_MS = 15_000;

export function longOpNotice(
  op: string,
  elapsedMs: number,
  focused: boolean,
  failed: boolean,
  repoName: string
): Notice | null {
  if (focused || elapsedMs < LONG_OP_MS) return null;
  const verb = op.charAt(0).toUpperCase() + op.slice(1);
  return failed
    ? { title: `${verb} failed`, body: repoName }
    : { title: `${verb} finished`, body: repoName };
}
