// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CurrentPr, PrEnvelope } from "../types";

const { api, repo, workspace } = vi.hoisted(() => ({
  api: { getCurrentPr: vi.fn(), getPrChecks: vi.fn() },
  repo: {
    status: {
      current_branch: "feat",
      upstream: "origin/feat",
      detached_head: false,
    } as unknown,
    networkOp: null as string | null,
    autoFetchTick: 0,
  },
  workspace: { activeRepoPath: "/a" as string | null },
}));

vi.mock("../api", () => ({ api }));
vi.mock("./PreferencesContext", () => ({
  usePreferences: () => ({ prefs: { notifications_enabled: false } }),
}));
vi.mock("./RepoContext", () => ({ useRepo: () => repo }));
vi.mock("./WorkspaceContext", () => ({ useWorkspaces: () => workspace }));

import {
  PullRequestProvider,
  usePullRequests,
  type PrEntry,
} from "./PullRequestContext";

const pr = {
  number: 7,
  title: "T",
  url: null,
  state: "open",
  draft: false,
  head_ref: "feat",
  base_ref: "main",
  head_sha: "abcdef1",
  author: null,
  is_fork: false,
};

function ok(state: string): PrEnvelope<CurrentPr> {
  return {
    status: "ok",
    retry_after_secs: null,
    message: null,
    data: {
      provider_kind: "github",
      pr,
      checks: { state, total: 1, failed: 0, sha: "abcdef1" },
    } as CurrentPr,
  };
}

function checks(state: string) {
  return {
    status: "ok",
    retry_after_secs: null,
    message: null,
    data: { state, total: 1, failed: 0, sha: "abcdef1" },
  };
}

let seen: PrEntry;
function Probe() {
  seen = usePullRequests().active;
  return null;
}

// A fresh element each time: React skips a rerender of an identical one.
const tree = () => (
  <PullRequestProvider>
    <Probe />
  </PullRequestProvider>
);

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  api.getCurrentPr.mockReset();
  api.getPrChecks.mockReset();
  repo.networkOp = null;
  repo.autoFetchTick = 0;
  repo.status = {
    current_branch: "feat",
    upstream: "origin/feat",
    detached_head: false,
  };
  workspace.activeRepoPath = "/a";
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("PullRequestProvider", () => {
  it("backs off 60s, 2m, 4m, 5m and stops when terminal", async () => {
    api.getCurrentPr.mockResolvedValue(ok("pending"));
    api.getPrChecks.mockResolvedValue(checks("pending"));
    render(tree());
    await advance(250);
    expect(seen.current?.number).toBe(7);

    await advance(59_999);
    expect(api.getPrChecks).toHaveBeenCalledTimes(0);
    await advance(1);
    expect(api.getPrChecks).toHaveBeenCalledTimes(1);
    await advance(120_000);
    expect(api.getPrChecks).toHaveBeenCalledTimes(2);
    await advance(240_000);
    expect(api.getPrChecks).toHaveBeenCalledTimes(3);
    await advance(299_999);
    expect(api.getPrChecks).toHaveBeenCalledTimes(3);
    await advance(1);
    expect(api.getPrChecks).toHaveBeenCalledTimes(4);
    await advance(300_000);
    expect(api.getPrChecks).toHaveBeenCalledTimes(5);

    api.getPrChecks.mockResolvedValue(checks("success"));
    await advance(300_000);
    expect(api.getPrChecks).toHaveBeenCalledTimes(6);
    expect(seen.checks?.state).toBe("success");
    await advance(3_600_000);
    expect(api.getPrChecks).toHaveBeenCalledTimes(6);
  });

  it("doesn't poll a terminal state at all", async () => {
    api.getCurrentPr.mockResolvedValue(ok("success"));
    render(tree());
    await advance(3_600_000);
    expect(api.getPrChecks).not.toHaveBeenCalled();
  });

  it("stops polling on blur, and resumes on focus", async () => {
    api.getCurrentPr.mockResolvedValue(ok("pending"));
    api.getPrChecks.mockResolvedValue(checks("pending"));
    render(tree());
    await advance(250);
    act(() => void window.dispatchEvent(new Event("blur")));
    await advance(3_600_000);
    expect(api.getPrChecks).not.toHaveBeenCalled();

    act(() => void window.dispatchEvent(new Event("focus")));
    await advance(60_000);
    expect(api.getPrChecks).toHaveBeenCalledTimes(1);
  });

  it("refreshes on focus no more than once a minute", async () => {
    api.getCurrentPr.mockResolvedValue(ok("success"));
    render(tree());
    await advance(250);
    expect(api.getCurrentPr).toHaveBeenCalledTimes(1);

    await advance(30_000);
    await act(async () => void window.dispatchEvent(new Event("focus")));
    expect(api.getCurrentPr).toHaveBeenCalledTimes(1);

    await advance(30_000);
    await act(async () => void window.dispatchEvent(new Event("focus")));
    expect(api.getCurrentPr).toHaveBeenCalledTimes(2);
  });

  it("sends nothing during a Retry-After, then resumes", async () => {
    api.getCurrentPr.mockResolvedValue({
      status: "rate-limited",
      data: null,
      retry_after_secs: 600,
      message: null,
    });
    render(tree());
    await advance(250);
    expect(seen.status).toBe("rate-limited");

    await advance(120_000);
    await act(async () => void window.dispatchEvent(new Event("focus")));
    expect(api.getCurrentPr).toHaveBeenCalledTimes(1);

    await advance(480_000);
    api.getCurrentPr.mockResolvedValue(ok("success"));
    await act(async () => void window.dispatchEvent(new Event("focus")));
    expect(api.getCurrentPr).toHaveBeenCalledTimes(2);
  });

  it("holds a pending poll for a longer Retry-After", async () => {
    api.getCurrentPr.mockResolvedValue(ok("pending"));
    api.getPrChecks.mockResolvedValueOnce({
      status: "rate-limited",
      data: null,
      retry_after_secs: 900,
      message: null,
    });
    api.getPrChecks.mockResolvedValue(checks("pending"));
    render(tree());
    await advance(250);
    await advance(60_000);
    expect(api.getPrChecks).toHaveBeenCalledTimes(1);
    await advance(899_000);
    expect(api.getPrChecks).toHaveBeenCalledTimes(1);
    await advance(1_000);
    expect(api.getPrChecks).toHaveBeenCalledTimes(2);
  });

  it("drops the old PR the moment the branch changes", async () => {
    api.getCurrentPr.mockResolvedValue(ok("success"));
    const { rerender } = render(tree());
    await advance(250);
    expect(seen.current?.number).toBe(7);

    let release: (v: unknown) => void = () => {};
    api.getCurrentPr.mockReturnValue(new Promise((r) => (release = r)));
    repo.status = {
      current_branch: "other",
      upstream: null,
      detached_head: false,
    };
    rerender(tree());
    await advance(250);
    expect(seen.current).toBeNull();
    await act(async () => release(ok("success")));
  });

  it("never polls a repository once it is inactive", async () => {
    api.getCurrentPr.mockResolvedValue(ok("pending"));
    api.getPrChecks.mockResolvedValue(checks("pending"));
    const { rerender } = render(tree());
    await advance(250);

    workspace.activeRepoPath = null;
    rerender(tree());
    await advance(3_600_000);
    expect(api.getPrChecks).not.toHaveBeenCalled();
  });

  it("refreshes after the auto-fetch tick and after a push", async () => {
    api.getCurrentPr.mockResolvedValue(ok("success"));
    const { rerender } = render(tree());
    await advance(250);
    expect(api.getCurrentPr).toHaveBeenCalledTimes(1);

    repo.autoFetchTick = 1;
    rerender(tree());
    await advance(0);
    expect(api.getCurrentPr).toHaveBeenCalledTimes(2);

    repo.networkOp = "push";
    rerender(tree());
    await advance(0);
    expect(api.getCurrentPr).toHaveBeenCalledTimes(2);
    repo.networkOp = null;
    rerender(tree());
    await advance(0);
    expect(api.getCurrentPr).toHaveBeenCalledTimes(3);
  });

  it("keeps a known PR through an error", async () => {
    api.getCurrentPr.mockResolvedValue(ok("success"));
    render(tree());
    await advance(250);
    api.getCurrentPr.mockRejectedValue("nope");
    await advance(60_000);
    await act(async () => void window.dispatchEvent(new Event("focus")));
    expect(seen.status).toBe("error");
    expect(seen.current?.number).toBe(7);
  });
});
