/**
 * When to ask a forge about pull requests. Pure because this decides how much of
 * someone's API quota the app spends, and because a wrong answer is invisible
 * until a forge starts refusing.
 */

/** First wait while checks are pending. */
export const CHECKS_POLL_INITIAL_MS = 60_000;
/** The backoff's ceiling. */
export const CHECKS_POLL_MAX_MS = 5 * 60_000;
/** Alt-tabbing is common, so a focus refresh waits at least this long. */
export const FOCUS_REFRESH_GAP_MS = 60_000;

export function nextChecksDelay(delayMs: number): number {
  return Math.min(delayMs * 2, CHECKS_POLL_MAX_MS);
}

export interface PollInput {
  hasPr: boolean;
  repoActive: boolean;
  windowFocused: boolean;
  /** Last known state, null if checks have not been read. */
  state: string | null;
}

/** Only `pending` can change by waiting, so every other state stops the polling. */
export function shouldPollChecks(input: PollInput): boolean {
  return (
    input.hasPr &&
    input.repoActive &&
    input.windowFocused &&
    input.state === "pending"
  );
}

export function focusRefreshDue(
  fetchedAt: number | null,
  now: number
): boolean {
  return fetchedAt === null || now - fetchedAt >= FOCUS_REFRESH_GAP_MS;
}

export function isCoolingDown(retryAfter: number | null, now: number): boolean {
  return retryAfter !== null && retryAfter > now;
}

/** The wait before the next poll: the backoff, or the forge's word if longer. */
export function pollDelay(
  delayMs: number,
  retryAfter: number | null,
  now: number
): number {
  return retryAfter === null
    ? delayMs
    : Math.max(delayMs, retryAfter - now);
}
