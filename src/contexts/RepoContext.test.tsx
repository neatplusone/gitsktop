// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommitSummary, RepoStatus, WorkingChange } from "../types";

// Every other api call answers with something harmless; these tests only care
// about history.
const { apiMock, showError, workspace } = vi.hoisted(() => {
  const overrides: Record<string, unknown> = {};
  return {
    apiMock: new Proxy(overrides, {
      get: (t, k: string) => t[k] ?? (async () => []),
      set: (t, k: string, v) => {
        t[k] = v;
        return true;
      },
    }) as Record<string, unknown>,
    showError: vi.fn(),
    workspace: { activeRepoPath: "/a" as string | null },
  };
});

vi.mock("../api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api")>()),
  api: apiMock,
}));
vi.mock("./WorkspaceContext", () => ({
  useWorkspaces: () => ({ activeRepoPath: workspace.activeRepoPath }),
}));
vi.mock("./PreferencesContext", () => ({
  usePreferences: () => ({ prefs: { hide_whitespace_in_diffs: false } }),
}));
vi.mock("./ToastContext", () => ({
  useToast: () => ({ showError }),
}));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => ({
    onFocusChanged: async () => () => {},
  }),
}));

import { RepoProvider, useRepo } from "./RepoContext";

function commit(sha: string): CommitSummary {
  return { sha, parents: [] } as unknown as CommitSummary;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let repo: ReturnType<typeof useRepo>;
function Probe() {
  repo = useRepo();
  return null;
}
const tree = () => (
  <RepoProvider>
    <Probe />
  </RepoProvider>
);

/** One pending `listCommits` per call, in call order, per repository. */
let listCalls: Record<string, Deferred<CommitSummary[]>[]>;

/** Let the promise chains behind a resolved call run to the end. */
const settle = () => act(async () => {});

beforeEach(() => {
  listCalls = {};
  showError.mockClear();
  workspace.activeRepoPath = "/a";
  apiMock.listCommits = (path: string) => {
    const d = deferred<CommitSummary[]>();
    (listCalls[path] ??= []).push(d);
    return d.promise;
  };
  apiMock.countCommits = async () => 1;
  apiMock.getCommitDiff = async () => ({ files: [] });
});

afterEach(cleanup);

describe("a force push to a repository that was deleted", () => {
  const notFound =
    "git push --force-with-lease failed: remote: Repository not found.\nfatal: repository 'https://github.com/o/r.git/' not found";
  const target = { host: "github.com", owner: "o", name: "r", can_create: true };

  beforeEach(() => {
    // The push's closing refresh waits on this, so it can't stay pending here.
    apiMock.listCommits = async () => [];
    apiMock.getRepoStatus = async () => ({ current_branch: "main", upstream: "origin/main" });
    apiMock.pushRemoteName = async () => "origin";
    apiMock.push = async () => {
      throw new Error(notFound);
    };
    apiMock.lsRemoteSha = vi.fn(async () => null);
  });
  afterEach(() => {
    delete apiMock.getRepoStatus;
    delete apiMock.pushRemoteName;
    delete apiMock.push;
    delete apiMock.lsRemoteSha;
    delete apiMock.resolveMissingRemote;
  });

  it("says so, rather than reporting a dropped connection", async () => {
    const resolve = vi.fn(async () => target);
    apiMock.resolveMissingRemote = resolve;
    render(tree());
    await settle();
    await act(async () => {
      await repo.doForcePush();
    });
    expect(resolve).toHaveBeenCalledWith("/a", "main", false);
    expect(repo.networkError?.remoteMissing).toEqual(target);
    expect(repo.networkError?.state).toBeUndefined();
    expect(apiMock.lsRemoteSha).not.toHaveBeenCalled();
  });

  it("falls back to reconciling when there is no single destination to name", async () => {
    apiMock.resolveMissingRemote = async () => null;
    render(tree());
    await settle();
    await act(async () => {
      await repo.doForcePush();
    });
    expect(repo.networkError?.remoteMissing).toBeUndefined();
    expect(repo.networkError?.state).toBe("indeterminate");
    expect(repo.networkError?.force).toBe(true);
  });
});

describe("history reads", () => {
  it("drops a late answer from the repository that was left", async () => {
    const view = render(tree());
    workspace.activeRepoPath = "/b";
    view.rerender(tree());
    await act(async () => listCalls["/b"]![0]!.resolve([commit("bbb")]));
    await settle();
    expect(repo.commits.map((c) => c.sha)).toEqual(["bbb"]);

    await act(async () => listCalls["/a"]![0]!.resolve([commit("aaa")]));
    await settle();
    expect(repo.commits.map((c) => c.sha)).toEqual(["bbb"]);
    expect(repo.selectedSha).toBe("bbb");
  });

  it("does not let a late failure wipe the repository now open", async () => {
    const view = render(tree());
    workspace.activeRepoPath = "/b";
    view.rerender(tree());
    await act(async () => listCalls["/b"]![0]!.resolve([commit("bbb")]));
    await settle();

    await act(async () => listCalls["/a"]![0]!.reject("boom"));
    await settle();
    expect(repo.commits.map((c) => c.sha)).toEqual(["bbb"]);
    expect(repo.commitsError).toBeNull();
    expect(repo.repoMissing).toBe(false);
  });

  it("keeps the spinner up until the current read finishes", async () => {
    const view = render(tree());
    workspace.activeRepoPath = "/b";
    view.rerender(tree());
    await act(async () => listCalls["/a"]![0]!.resolve([commit("aaa")]));
    await settle();
    expect(repo.loadingCommits).toBe(true);
    expect(repo.commits).toEqual([]);

    await act(async () => listCalls["/b"]![0]!.resolve([commit("bbb")]));
    await settle();
    expect(repo.loadingCommits).toBe(false);
  });

  it("clears the spinner when the repo closes with a read in flight", async () => {
    const view = render(tree());
    expect(repo.loadingCommits).toBe(true);
    workspace.activeRepoPath = null;
    view.rerender(tree());
    await settle();
    expect(repo.loadingCommits).toBe(false);
  });
});

describe("history errors", () => {
  it("survives a sibling refresh succeeding, instead of reading as no commits", async () => {
    render(tree());
    await act(async () => listCalls["/a"]![0]!.reject("git log failed"));
    await settle();
    expect(repo.commitsError).toBe("git log failed");

    await act(async () => {
      await repo.refreshChanges();
      await repo.refreshBranches();
    });
    expect(repo.commitsError).toBe("git log failed");
  });

  it("is not raised by a sibling failing, so a loaded list stays", async () => {
    apiMock.listBranches = async () => {
      throw "branches failed";
    };
    render(tree());
    await act(async () => listCalls["/a"]![0]!.resolve([commit("aaa")]));
    await settle();
    expect(repo.error).toBe("branches failed");
    expect(repo.commitsError).toBeNull();
    expect(repo.commits).toHaveLength(1);
    apiMock.listBranches = async () => [];
  });

  it("is cleared by a retry that works", async () => {
    render(tree());
    await act(async () => listCalls["/a"]![0]!.reject("boom"));
    await settle();
    expect(repo.commitsError).toBe("boom");

    await act(async () => {
      void repo.refreshCommits();
    });
    await act(async () => listCalls["/a"]![1]!.resolve([commit("aaa")]));
    await settle();
    expect(repo.commitsError).toBeNull();
    expect(repo.commits).toHaveLength(1);
  });

  it("does not follow the user to another repository", async () => {
    const view = render(tree());
    await act(async () => listCalls["/a"]![0]!.reject("boom"));
    await settle();
    workspace.activeRepoPath = "/b";
    view.rerender(tree());
    await settle();
    expect(repo.commitsError).toBeNull();
  });

  it("reports a commit diff failure separately from the list", async () => {
    apiMock.getCommitDiff = async () => {
      throw "bad object";
    };
    render(tree());
    await act(async () => listCalls["/a"]![0]!.resolve([commit("aaa")]));
    await settle();
    expect(repo.diffError).toContain("bad object");
    expect(repo.commitsError).toBeNull();
    expect(repo.commits).toHaveLength(1);
  });
});

describe("loading more", () => {
  it("discards a page from the repository that was left", async () => {
    const view = render(tree());
    await act(async () => listCalls["/a"]![0]!.resolve([commit("aaa")]));
    await settle();
    await act(async () => {
      void repo.loadMoreCommits();
    });

    workspace.activeRepoPath = "/b";
    view.rerender(tree());
    await act(async () => listCalls["/b"]![0]!.resolve([commit("bbb")]));
    await settle();
    await act(async () => listCalls["/a"]![1]!.resolve([commit("aaa"), commit("old")]));
    await settle();
    expect(repo.commits.map((c) => c.sha)).toEqual(["bbb"]);
    expect(repo.loadingMoreCommits).toBe(false);
  });

  it("keeps the loaded rows and toasts when a page fails", async () => {
    render(tree());
    await act(async () => listCalls["/a"]![0]!.resolve([commit("aaa")]));
    await settle();
    await act(async () => {
      void repo.loadMoreCommits();
    });
    await act(async () => listCalls["/a"]![1]!.reject("boom"));
    await settle();
    expect(repo.commits).toHaveLength(1);
    expect(repo.commitsError).toBeNull();
    expect(showError).toHaveBeenCalledOnce();
  });
});

describe("late answers from the repository that was left", () => {
  const change = (path: string) => ({ path, kind: "unstaged" }) as unknown as WorkingChange;

  afterEach(() => {
    apiMock.listWorkingChanges = async () => [];
    apiMock.getRepoStatus = async () => [];
  });

  it("don't overwrite this repository's changes, even when they fail", async () => {
    const calls: Record<string, Deferred<WorkingChange[]>> = {};
    apiMock.listWorkingChanges = (path: string) => {
      const d = deferred<WorkingChange[]>();
      calls[path] = d;
      return d.promise;
    };
    const view = render(tree());
    workspace.activeRepoPath = "/b";
    view.rerender(tree());
    await act(async () => calls["/b"]!.resolve([change("b.txt")]));
    await settle();

    await act(async () => calls["/a"]!.resolve([change("a.txt")]));
    await settle();
    expect(repo.changes.map((c) => c.path)).toEqual(["b.txt"]);
    expect(repo.loadingChanges).toBe(false);
  });

  it("don't overwrite this repository's status", async () => {
    const calls: Record<string, Deferred<RepoStatus>> = {};
    apiMock.getRepoStatus = (path: string) => {
      const d = deferred<RepoStatus>();
      calls[path] = d;
      return d.promise;
    };
    const view = render(tree());
    workspace.activeRepoPath = "/b";
    view.rerender(tree());
    await act(async () =>
      calls["/b"]!.resolve({ current_branch: "b" } as RepoStatus)
    );
    await act(async () => calls["/a"]!.reject("boom"));
    await settle();
    expect(repo.status?.current_branch).toBe("b");
    expect(repo.error).toBeNull();
  });

  it("can't be started by a stale callback, which would supersede the current read", async () => {
    let reads = 0;
    apiMock.listWorkingChanges = async () => {
      reads++;
      return [];
    };
    const view = render(tree());
    await settle();
    const fromA = repo.refreshChanges;
    workspace.activeRepoPath = "/b";
    view.rerender(tree());
    await settle();
    const before = reads;
    await act(async () => fromA());
    expect(reads).toBe(before);
  });
});

describe("the view of a repository", () => {
  const change = (path: string) => ({ path, kind: "unstaged" }) as unknown as WorkingChange;
  const go = async (view: ReturnType<typeof render>, path: string, shas: string[]) => {
    workspace.activeRepoPath = path;
    view.rerender(tree());
    const pendingReads = listCalls[path]!;
    await act(async () => pendingReads[pendingReads.length - 1]!.resolve(shas.map(commit)));
    await settle();
  };

  beforeEach(() => {
    apiMock.listWorkingChanges = async (path: string) =>
      path === "/a" ? [change("a.txt")] : [];
    apiMock.getCommitDiff = async () => ({
      files: [{ path: "one" }, { path: "two" }],
    });
    apiMock.getRangeDiff = async () => ({ files: [{ path: "r1" }, { path: "r2" }] });
  });

  afterEach(() => {
    apiMock.listWorkingChanges = async () => [];
  });

  it("comes back: commit, file, change and filters", async () => {
    const view = render(tree());
    await act(async () => listCalls["/a"]![0]!.resolve(["a1", "a2"].map(commit)));
    await settle();
    act(() => {
      repo.selectCommit("a2");
      repo.setCommitFilter("needle");
      repo.setChangesFilter("hay");
      repo.selectChange(change("a.txt"));
    });
    await settle();
    act(() => repo.selectFile("two"));

    await go(view, "/b", ["b1"]);
    expect(repo.selectedSha).toBe("b1");
    expect(repo.commitFilter).toBe("");
    expect(repo.selectedChange).toBeNull();
    expect(repo.selectedFilePath).toBe("one");

    await go(view, "/a", ["a1", "a2"]);
    expect(repo.selectedSha).toBe("a2");
    expect(repo.selectedFilePath).toBe("two");
    expect(repo.commitFilter).toBe("needle");
    expect(repo.changesFilter).toBe("hay");
    expect(repo.selectedChange?.path).toBe("a.txt");
  });

  it("isn't lost by leaving again before the reads came back", async () => {
    const view = render(tree());
    await act(async () => listCalls["/a"]![0]!.resolve(["a1", "a2"].map(commit)));
    await settle();
    act(() => repo.selectCommit("a2"));
    await go(view, "/b", ["b1"]);

    workspace.activeRepoPath = "/a";
    view.rerender(tree());
    await settle();
    await go(view, "/b", ["b1"]);
    await go(view, "/a", ["a1", "a2"]);
    expect(repo.selectedSha).toBe("a2");
  });

  it("falls back to the newest commit when the saved one is gone", async () => {
    const view = render(tree());
    await act(async () => listCalls["/a"]![0]!.resolve(["a1", "a2"].map(commit)));
    await settle();
    act(() => repo.selectCommit("a2"));
    await go(view, "/b", ["b1"]);
    await go(view, "/a", ["a9"]);
    expect(repo.selectedSha).toBe("a9");
  });

  it("doesn't let a range follow the user to another repository", async () => {
    const view = render(tree());
    await act(async () => listCalls["/a"]![0]!.resolve(["a1", "a2"].map(commit)));
    await settle();
    act(() => repo.selectCommitRange({ from: "a2", to: "a1", count: 2 }));
    await settle();
    await go(view, "/b", ["b1"]);
    expect(repo.selectedRange).toBeNull();
    expect(repo.selectedSha).toBe("b1");
  });

  it("restores a range only if both ends are still there", async () => {
    const view = render(tree());
    await act(async () => listCalls["/a"]![0]!.resolve(["a1", "a2"].map(commit)));
    await settle();
    act(() => repo.selectCommitRange({ from: "a2", to: "a1", count: 2 }));
    await settle();
    await go(view, "/b", ["b1"]);
    await go(view, "/a", ["a1", "a2"]);
    expect(repo.selectedRange).toEqual({ from: "a2", to: "a1", count: 2 });

    await go(view, "/b", ["b1"]);
    await go(view, "/a", ["a1"]);
    expect(repo.selectedRange).toBeNull();
    expect(repo.selectedSha).toBe("a1");
  });

  it("gives way to a choice made before the reads came back", async () => {
    const view = render(tree());
    await act(async () => listCalls["/a"]![0]!.resolve(["a1", "a2"].map(commit)));
    await settle();
    act(() => repo.selectCommit("a2"));
    await go(view, "/b", ["b1"]);

    workspace.activeRepoPath = "/a";
    view.rerender(tree());
    await settle();
    act(() => repo.selectCommit("a1"));
    const reads = listCalls["/a"]!;
    await act(async () => reads[reads.length - 1]!.resolve(["a1", "a2"].map(commit)));
    await settle();
    expect(repo.selectedSha).toBe("a1");
  });
});
