import { describe, expect, it } from "vitest";
import {
  CHECKS_POLL_INITIAL_MS,
  CHECKS_POLL_MAX_MS,
  focusRefreshDue,
  isCoolingDown,
  nextChecksDelay,
  pollDelay,
  shouldPollChecks,
} from "./prPolling";

const ready = {
  hasPr: true,
  repoActive: true,
  windowFocused: true,
  state: "pending",
};

describe("nextChecksDelay", () => {
  it("doubles up to five minutes and stays there", () => {
    const seen: number[] = [];
    let d = CHECKS_POLL_INITIAL_MS;
    for (let i = 0; i < 5; i++) {
      seen.push(d);
      d = nextChecksDelay(d);
    }
    expect(seen).toEqual([60_000, 120_000, 240_000, 300_000, 300_000]);
    expect(d).toBe(CHECKS_POLL_MAX_MS);
  });
});

describe("shouldPollChecks", () => {
  it("polls only with a PR, an active repo, a focused window and pending", () => {
    expect(shouldPollChecks(ready)).toBe(true);
    expect(shouldPollChecks({ ...ready, hasPr: false })).toBe(false);
    expect(shouldPollChecks({ ...ready, repoActive: false })).toBe(false);
    expect(shouldPollChecks({ ...ready, windowFocused: false })).toBe(false);
  });

  it.each(["success", "failure", "none", "unknown"])("stops on %s", (state) => {
    expect(shouldPollChecks({ ...ready, state })).toBe(false);
  });

  it("does not poll before checks were read", () => {
    expect(shouldPollChecks({ ...ready, state: null })).toBe(false);
  });
});

describe("focusRefreshDue", () => {
  it("is due with no earlier fetch and from 60s after one", () => {
    expect(focusRefreshDue(null, 5)).toBe(true);
    expect(focusRefreshDue(1000, 60_999)).toBe(false);
    expect(focusRefreshDue(1000, 61_000)).toBe(true);
  });
});

describe("rate limits", () => {
  it("cools down until retryAfter", () => {
    expect(isCoolingDown(null, 10)).toBe(false);
    expect(isCoolingDown(11, 10)).toBe(true);
    expect(isCoolingDown(10, 10)).toBe(false);
  });

  it("waits for whichever is longer", () => {
    expect(pollDelay(60_000, null, 0)).toBe(60_000);
    expect(pollDelay(60_000, 90_000, 0)).toBe(90_000);
    expect(pollDelay(60_000, 30_000, 0)).toBe(60_000);
  });
});
