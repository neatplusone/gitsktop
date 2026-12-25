// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A stand-in for RepoProvider holding the parts an amend touches, including what
// its reset does on a repo switch.
const toast = vi.hoisted(() => ({ showError: vi.fn(), showGitError: vi.fn() }));
const { store, apiMock, workspace, health } = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const store = {
    version: 0,
    subscribe: (l: () => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    bump: () => {
      store.version++;
      listeners.forEach((l) => l());
    },
    tabCalls: [] as string[],
    amending: false,
    pendingCommitDraft: null as unknown,
    commits: [] as unknown[],
    changes: [] as unknown[],
    commitDraftsRef: { current: {} as Record<string, unknown> },
    amendTargetRef: { current: null as { path: string; sha: string } | null },
  };
  return {
    store,
    apiMock: new Proxy(
      {
        commit: vi.fn(async () => ({ hook_failure: null })),
        gitCommitTemplate: vi.fn(async () => null),
        resolveEffectiveIdentity: vi.fn(async () => ({ identity: null })),
        undoTipCommit: vi.fn(async () => ({ summary: "undone", body: "" })),
        precommitWarnings: vi.fn(async () => ({
          conflict_marker_files: [],
          oversized_files: [],
        })),
        lfsTrackPreview: vi.fn(async () => ({
          files: [{ path: "big.bin", unstaged: false }],
          attributes_unstaged: false,
        })),
        lfsTrackFiles: vi.fn(async () => {}),
      } as Record<string, unknown>,
      { get: (t, k: string) => t[k] ?? (async () => []) }
    ),
    workspace: {
      activeRepoPath: "/a" as string | null,
      settings: { sign_off: false, default_commit_template: null as string | null },
    },
    health: { lfsBlocked: null as string | null },
  };
});

vi.mock("../../api", () => ({
  api: apiMock,
  appErrorMessage: (e: unknown) => String(e),
}));
vi.mock("../../contexts/GitHealthContext", () => ({
  useGitHealth: () => ({
    distro: { family: "debian" },
    featureBlockedReason: () => health.lfsBlocked,
  }),
}));
vi.mock("../../contexts/WorkspaceContext", () => ({
  useWorkspaces: () => ({
    activeRepoPath: workspace.activeRepoPath,
    activeWorkspace: {
      repositories: [],
      default_identity_id: null,
      settings: workspace.settings,
    },
  }),
}));
vi.mock("../../contexts/RepoContext", () => ({
  useRepo: () => {
    useSyncExternalStore(store.subscribe, () => store.version);
    return {
      changes: store.changes,
      status: { current_branch: "main", detached_head: false, upstream: null, ahead: 1 },
      refreshAll: async () => {},
      commits: store.commits,
      networkOp: null,
      setTab: (t: string) => store.tabCalls.push(t),
      amending: store.amending,
      setAmending: (v: boolean) => {
        store.amending = v;
        store.bump();
      },
      pendingCommitDraft: store.pendingCommitDraft,
      setPendingCommitDraft: (d: unknown) => {
        store.pendingCommitDraft = d;
        store.bump();
      },
      commitDraftsRef: store.commitDraftsRef,
      amendTargetRef: store.amendTargetRef,
    };
  },
}));
vi.mock("../../contexts/PreferencesContext", () => ({
  usePreferences: () => ({ prefs: {}, updatePrefs: vi.fn() }),
}));
vi.mock("../../contexts/ToastContext", () => ({
  useToast: () => ({ showError: toast.showError, showGitError: toast.showGitError }),
}));
vi.mock("../../contexts/UIContext", () => ({
  useUI: () => ({ openIdentities: vi.fn() }),
}));

import { CommitArea } from "./CommitArea";

const tip = (sha: string, message: string) => ({
  sha,
  short_sha: sha,
  message,
  body: "",
  timestamp: 0,
  author_name: "A",
  author_email: "a@x",
});

const summaryOf = (c: HTMLElement) =>
  c.querySelector<HTMLInputElement>('input[maxlength], input[type="text"], input')!;
const typeDraft = (c: HTMLElement, v: string) =>
  fireEvent.change(summaryOf(c), { target: { value: v } });
const settle = () => act(async () => {});

async function startAmend(view: ReturnType<typeof render>) {
  fireEvent.click(view.getByText("Amend last commit…"));
  await settle();
  expect(store.amending).toBe(true);
  expect(summaryOf(view.container).value).toBe("the tip message");
}

/** What the provider does when the active repository changes. */
async function switchRepo(view: ReturnType<typeof render>, path: string) {
  workspace.activeRepoPath = path;
  view.rerender(<CommitArea />);
  store.amendTargetRef.current = null;
  store.amending = false;
  act(() => store.bump());
  await settle();
}

beforeEach(() => {
  workspace.activeRepoPath = "/a";
  store.amending = false;
  store.pendingCommitDraft = null;
  store.commits = [tip("t1", "the tip message")];
  store.changes = [];
  store.commitDraftsRef.current = {};
  store.amendTargetRef.current = null;
  store.tabCalls = [];
  health.lfsBlocked = null;
});
afterEach(cleanup);

describe("an amend's message", () => {
  it("doesn't come back as a draft after switching away and back", async () => {
    const view = render(<CommitArea />);
    await settle();
    await startAmend(view);
    await switchRepo(view, "/b");
    expect(summaryOf(view.container).value).toBe("");
    await switchRepo(view, "/a");
    expect(summaryOf(view.container).value).toBe("");
    expect(store.amending).toBe(false);
  });

  it("gives back the draft from before the amend after a switch", async () => {
    const view = render(<CommitArea />);
    await settle();
    typeDraft(view.container, "my draft");
    await startAmend(view);
    await switchRepo(view, "/b");
    await switchRepo(view, "/a");
    expect(summaryOf(view.container).value).toBe("my draft");
  });

  it("gives back the draft on Stop amending", async () => {
    const view = render(<CommitArea />);
    await settle();
    typeDraft(view.container, "my draft");
    await startAmend(view);
    fireEvent.click(view.getByText("Stop amending"));
    await settle();
    expect(store.amending).toBe(false);
    expect(summaryOf(view.container).value).toBe("my draft");
  });

  it("gives back the draft when the tip moves underneath it", async () => {
    const view = render(<CommitArea />);
    await settle();
    typeDraft(view.container, "my draft");
    await startAmend(view);
    store.commits = [tip("t2", "someone else's")];
    act(() => store.bump());
    await settle();
    expect(store.amending).toBe(false);
    expect(summaryOf(view.container).value).toBe("my draft");
  });

  it("gives back the draft after a successful amend", async () => {
    const view = render(<CommitArea />);
    await settle();
    typeDraft(view.container, "my draft");
    await startAmend(view);
    fireEvent.click(view.getByText("Amend last commit"));
    await settle();
    expect(apiMock.commit).toHaveBeenCalled();
    expect(store.amending).toBe(false);
    expect(summaryOf(view.container).value).toBe("my draft");
  });

  it("is what a remount during an amend shows, with the amend still on", async () => {
    const first = render(<CommitArea />);
    await settle();
    typeDraft(first.container, "my draft");
    await startAmend(first);
    fireEvent.change(summaryOf(first.container), { target: { value: "edited" } });
    first.unmount();
    expect(store.commitDraftsRef.current["/a"]).toMatchObject({ summary: "my draft" });

    const second = render(<CommitArea />);
    await settle();
    expect(store.amending).toBe(true);
    expect(summaryOf(second.container).value).toBe("the tip message");

    fireEvent.click(second.getByText("Stop amending"));
    await settle();
    expect(summaryOf(second.container).value).toBe("my draft");
  });

  describe("when the commit lands after a switch", () => {
    const slowCommit = () => {
      let finish!: () => void;
      const commit = apiMock.commit as ReturnType<typeof vi.fn>;
      commit.mockImplementationOnce(
        () => new Promise((resolve) => (finish = () => resolve({ hook_failure: null })))
      );
      return () => act(async () => finish());
    };

    it("keeps the amended repo's draft and the other repo's inputs", async () => {
      store.commitDraftsRef.current["/b"] = { summary: "b draft", description: "", coAuthors: "" };
      const finish = slowCommit();
      const view = render(<CommitArea />);
      await settle();
      typeDraft(view.container, "a draft");
      await startAmend(view);
      fireEvent.click(view.getByText("Amend last commit"));
      await settle();
      await switchRepo(view, "/b");
      expect(summaryOf(view.container).value).toBe("b draft");

      await finish();
      await settle();
      expect(summaryOf(view.container).value).toBe("b draft");
      expect(store.commitDraftsRef.current["/a"]).toMatchObject({ summary: "a draft" });
      expect(store.commitDraftsRef.current["/b"]).toMatchObject({ summary: "b draft" });

      await switchRepo(view, "/a");
      expect(summaryOf(view.container).value).toBe("a draft");
    });

    it("leaves a new amend in the other repo running", async () => {
      store.commits = [tip("t1", "the tip message")];
      const finish = slowCommit();
      const view = render(<CommitArea />);
      await settle();
      await startAmend(view);
      fireEvent.click(view.getByText("Amend last commit"));
      await settle();
      await switchRepo(view, "/b");
      const other = { path: "/b", sha: "t1" };
      store.amendTargetRef.current = other;
      store.amending = true;
      act(() => store.bump());
      await settle();

      await finish();
      await settle();
      expect(store.amending).toBe(true);
      expect(store.amendTargetRef.current).toBe(other);
    });

    it("clears a plain commit's message only from its own repo", async () => {
      store.commitDraftsRef.current["/b"] = { summary: "b draft", description: "", coAuthors: "" };
      store.changes = [{ path: "f", kind: "staged", index_status: "M", worktree_status: "." }];
      const finish = slowCommit();
      const view = render(<CommitArea />);
      await settle();
      typeDraft(view.container, "a message");
      fireEvent.click(view.getByText(/^Commit 1 file/));
      await settle();
      await switchRepo(view, "/b");

      await finish();
      await settle();
      expect(summaryOf(view.container).value).toBe("b draft");
      expect(store.commitDraftsRef.current["/a"]).toBeUndefined();

      await switchRepo(view, "/a");
      expect(summaryOf(view.container).value).toBe("");
    });
  });

  it("works when the amend starts from the History tab", async () => {
    store.commitDraftsRef.current["/a"] = { summary: "my draft", description: "", coAuthors: "" };
    store.pendingCommitDraft = { summary: "from history", description: "", coAuthors: "" };
    store.amendTargetRef.current = { path: "/a", sha: "t1" };
    store.amending = true;
    const view = render(<CommitArea />);
    await settle();
    expect(store.amending).toBe(true);
    expect(summaryOf(view.container).value).toBe("from history");
    fireEvent.click(view.getByText("Stop amending"));
    await settle();
    expect(summaryOf(view.container).value).toBe("my draft");
  });
});

/** Resolves the mocked call when the returned function runs. */
function slow(name: string, value?: unknown) {
  let finish!: () => void;
  (apiMock[name] as ReturnType<typeof vi.fn>).mockImplementationOnce(
    () =>
      new Promise((resolve) =>
        (finish = () => resolve(value ?? (name === "commit" ? { hook_failure: null } : value)))
      )
  );
  return () => act(async () => finish());
}

const undone = { summary: "undone msg", body: "" };

describe("a plain commit in flight during a tab flip", () => {
  it("clears the message from the CommitArea mounted since", async () => {
    store.changes = [{ path: "f", kind: "staged", index_status: "M", worktree_status: "." }];
    const finish = slow("commit");
    const first = render(<CommitArea />);
    await settle();
    typeDraft(first.container, "the message");
    fireEvent.click(first.getByText(/^Commit 1 file/));
    await settle();

    first.unmount(); // to History
    const second = render(<CommitArea />); // and back
    await settle();
    expect(summaryOf(second.container).value).toBe("the message");

    await finish();
    await settle();
    expect(summaryOf(second.container).value).toBe("");
    expect(store.commitDraftsRef.current["/a"]).toBeUndefined();
  });

  it("keeps what was typed after the flip", async () => {
    store.changes = [{ path: "f", kind: "staged", index_status: "M", worktree_status: "." }];
    const finish = slow("commit");
    const first = render(<CommitArea />);
    await settle();
    typeDraft(first.container, "the message");
    fireEvent.click(first.getByText(/^Commit 1 file/));
    await settle();
    first.unmount();
    const second = render(<CommitArea />);
    await settle();
    typeDraft(second.container, "the next one");

    await finish();
    await settle();
    expect(summaryOf(second.container).value).toBe("the next one");
  });
});

describe("an undo that lands late", () => {
  const clickUndo = async (view: ReturnType<typeof render>) => {
    fireEvent.click(view.getByText("Undo"));
    await settle();
  };

  it("fills the inputs of the repository it's in", async () => {
    const finish = slow("undoTipCommit", undone);
    const view = render(<CommitArea />);
    await settle();
    await clickUndo(view);
    await finish();
    await settle();
    expect(summaryOf(view.container).value).toBe("undone msg");
    expect(store.tabCalls).toEqual(["changes"]);
  });

  it("stays out of another repository's inputs and comes back with its own", async () => {
    store.commitDraftsRef.current["/b"] = { summary: "b draft", description: "", coAuthors: "" };
    const finish = slow("undoTipCommit", undone);
    const view = render(<CommitArea />);
    await settle();
    await clickUndo(view);
    await switchRepo(view, "/b");

    await finish();
    await settle();
    expect(summaryOf(view.container).value).toBe("b draft");
    expect(store.pendingCommitDraft).toBeNull();
    expect(store.tabCalls).toEqual([]);

    await switchRepo(view, "/a");
    expect(summaryOf(view.container).value).toBe("undone msg");
  });

  it("reaches a CommitArea remounted by a tab flip", async () => {
    const finish = slow("undoTipCommit", undone);
    const first = render(<CommitArea />);
    await settle();
    await clickUndo(first);
    first.unmount();
    const second = render(<CommitArea />);
    await settle();

    await finish();
    await settle();
    expect(summaryOf(second.container).value).toBe("undone msg");
  });

  it("is kept for later when the commit form isn't on screen", async () => {
    const finish = slow("undoTipCommit", undone);
    const first = render(<CommitArea />);
    await settle();
    await clickUndo(first);
    first.unmount();

    await finish();
    await settle();
    expect(store.tabCalls).toEqual([]);
    const second = render(<CommitArea />);
    await settle();
    expect(summaryOf(second.container).value).toBe("undone msg");
  });
});

describe("the oversized warning", () => {
  const big = {
    conflict_marker_files: [],
    oversized_files: [{ path: "big.bin", bytes: 200 * 1024 * 1024 }],
  };
  const clean = { conflict_marker_files: [], oversized_files: [] };
  const warnOnce = (...rest: unknown[]) => {
    const fn = apiMock.precommitWarnings as ReturnType<typeof vi.fn>;
    fn.mockImplementationOnce(async () => big);
    for (const r of rest) fn.mockImplementationOnce(async () => r);
  };
  const open = async () => {
    store.changes = [{ path: "big.bin", kind: "staged", index_status: "A", worktree_status: "." }];
    const view = render(<CommitArea />);
    await settle();
    typeDraft(view.container, "msg");
    fireEvent.click(view.getByText(/^Commit 1 file/));
    await settle();
    return view;
  };
  beforeEach(() => {
    (apiMock.commit as ReturnType<typeof vi.fn>).mockClear();
    (apiMock.lfsTrackFiles as ReturnType<typeof vi.fn>).mockClear();
  });

  it("drops the commit when the repository changes during the warning probe", async () => {
    let answer: (w: typeof big) => void = () => {};
    (apiMock.precommitWarnings as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () => new Promise((r) => (answer = r))
    );
    const view = await open();
    await switchRepo(view, "/b");
    answer(big);
    await settle();
    expect(view.container.textContent).not.toContain("Track with LFS");
    expect(apiMock.commit).not.toHaveBeenCalled();
  });

  it("tracks after a confirmation, rereads the warnings and then commits", async () => {
    warnOnce(clean);
    const view = await open();
    fireEvent.click(view.getByText("Track with LFS…"));
    await settle();
    expect(apiMock.lfsTrackFiles).not.toHaveBeenCalled();
    expect(view.container.textContent).toContain("Commits already made don't change");
    fireEvent.click(view.getByText("Track and continue"));
    await settle();
    expect(apiMock.lfsTrackFiles).toHaveBeenCalledWith("/a", ["big.bin"], false);
    expect(apiMock.commit).toHaveBeenCalledTimes(1);
  });

  it("asks again when the warning survives, and doesn't commit on its own", async () => {
    warnOnce(big);
    const view = await open();
    fireEvent.click(view.getByText("Track with LFS…"));
    await settle();
    fireEvent.click(view.getByText("Track and continue"));
    await settle();
    expect(view.getByText("Commit anyway")).toBeTruthy();
    expect(apiMock.commit).not.toHaveBeenCalled();
  });

  it("needs the box ticked when unstaged changes would be staged", async () => {
    warnOnce(clean);
    (apiMock.lfsTrackPreview as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => ({
      files: [{ path: "big.bin", unstaged: true }],
      attributes_unstaged: false,
    }));
    const view = await open();
    fireEvent.click(view.getByText("Track with LFS…"));
    await settle();
    const go = view.getByText("Track and continue") as HTMLButtonElement;
    expect(go.disabled).toBe(true);
    fireEvent.click(view.container.querySelector('input[type="checkbox"]')!);
    await settle();
    expect(go.disabled).toBe(false);
    fireEvent.click(go);
    await settle();
    expect(apiMock.lfsTrackFiles).toHaveBeenCalledWith("/a", ["big.bin"], true);
  });

  it("disables tracking and says why when git-lfs is missing", async () => {
    health.lfsBlocked = "Git LFS isn't installed.";
    warnOnce();
    const view = await open();
    expect((view.getByText("Track with LFS…") as HTMLButtonElement).disabled).toBe(true);
    expect(view.container.textContent).toContain("apt install git-lfs");
  });

  it("cancels the waiting commit when the repository changes", async () => {
    warnOnce();
    const view = await open();
    await switchRepo(view, "/b");
    expect(view.queryByText("Commit anyway")).toBeNull();
    expect(apiMock.commit).not.toHaveBeenCalled();
  });
});

describe("a hook refusing a commit", () => {
  const commit = () => apiMock.commit as ReturnType<typeof vi.fn>;
  const failure = (over = {}) => ({
    hook_failure: {
      hook: "pre-commit",
      output: "lint: 3 errors",
      bypassable: true,
      head: "t1",
      ...over,
    },
  });
  const staged = [{ path: "f", kind: "staged", index_status: "M", worktree_status: "." }];

  async function refused(over = {}) {
    store.changes = staged;
    const view = render(<CommitArea />);
    await settle();
    typeDraft(view.container, "the message");
    commit().mockImplementationOnce(async () => failure(over));
    fireEvent.click(view.getByText(/^Commit 1 file/));
    await settle();
    return view;
  }

  beforeEach(() => {
    commit().mockClear();
    toast.showError.mockClear();
  });

  it("asks, shows the output, and aborting keeps the draft without a retry", async () => {
    const view = await refused();
    expect(view.container.textContent).toContain("lint: 3 errors");
    fireEvent.click(view.getByText("Abort"));
    await settle();
    expect(commit()).toHaveBeenCalledTimes(1);
    expect(summaryOf(view.container).value).toBe("the message");
  });

  it("has focus on Abort, so Enter can't skip the hook", async () => {
    const view = await refused();
    expect(document.activeElement).toBe(view.getByText("Abort"));
  });

  it("retries only on the click, naming the hook and HEAD, then finishes the commit", async () => {
    const view = await refused();
    expect(commit().mock.calls[0][4]).toBeNull();
    fireEvent.click(view.getByText("Ignore and continue"));
    await settle();
    expect(commit()).toHaveBeenCalledTimes(2);
    expect(commit().mock.calls[1]).toEqual([
      "/a",
      "the message",
      false,
      null,
      { hook: "pre-commit", expected_head: "t1" },
      null, // no "run hooks once" armed
    ]);
    expect(summaryOf(view.container).value).toBe("");
  });

  it("doesn't carry the bypass into the next commit", async () => {
    const view = await refused();
    fireEvent.click(view.getByText("Ignore and continue"));
    await settle();
    typeDraft(view.container, "the next");
    fireEvent.click(view.getByText(/^Commit 1 file/));
    await settle();
    expect(commit().mock.calls[2][4]).toBeNull();
  });

  it("offers no bypass when --no-verify wouldn't skip the hook", async () => {
    const view = await refused({ hook: "prepare-commit-msg", bypassable: false });
    expect(view.queryByText("Ignore and continue")).toBeNull();
    fireEvent.click(view.getByText("Close"));
    await settle();
    expect(commit()).toHaveBeenCalledTimes(1);
  });

  it("is answered no by leaving the repository", async () => {
    const view = await refused();
    await switchRepo(view, "/b");
    expect(view.queryByText("Ignore and continue")).toBeNull();
    expect(commit()).toHaveBeenCalledTimes(1);
  });

  it("is answered no by leaving the tab", async () => {
    const view = await refused();
    view.unmount();
    await settle();
    expect(commit()).toHaveBeenCalledTimes(1);
  });

  it("doesn't ask about a repository the user left while the hook ran", async () => {
    store.changes = staged;
    const finish = slow("commit", failure());
    const view = render(<CommitArea />);
    await settle();
    typeDraft(view.container, "the message");
    fireEvent.click(view.getByText(/^Commit 1 file/));
    await settle();
    await switchRepo(view, "/b");
    await finish();
    await settle();
    expect(view.queryByText("Ignore and continue")).toBeNull();
    expect(toast.showError).toHaveBeenCalledTimes(1);
    expect(commit()).toHaveBeenCalledTimes(1);
  });

  it("aims an amend's retry at the commit it set out to amend", async () => {
    store.changes = staged;
    const view = render(<CommitArea />);
    await settle();
    await startAmend(view);
    commit().mockImplementationOnce(async () => failure({ head: "somewhere-else" }));
    fireEvent.click(view.getByText("Amend last commit"));
    await settle();
    fireEvent.click(view.getByText("Ignore and continue"));
    await settle();
    expect(commit().mock.calls[1][2]).toBe(true);
    expect(commit().mock.calls[1][4]).toEqual({ hook: "pre-commit", expected_head: "t1" });
  });

  it("doesn't retry an amend whose target went away behind the dialog", async () => {
    store.changes = staged;
    const view = render(<CommitArea />);
    await settle();
    await startAmend(view);
    commit().mockImplementationOnce(async () => failure());
    fireEvent.click(view.getByText("Amend last commit"));
    await settle();
    store.commits = [tip("t2", "someone else's")];
    act(() => store.bump());
    await settle();
    fireEvent.click(view.getByText("Ignore and continue"));
    await settle();
    expect(commit()).toHaveBeenCalledTimes(1);
  });
});

describe("sign-off", () => {
  const commit = () => apiMock.commit as ReturnType<typeof vi.fn>;
  const resolve = () => apiMock.resolveEffectiveIdentity as ReturnType<typeof vi.fn>;

  async function commitWithSignOff() {
    workspace.settings.sign_off = true;
    store.changes = [{ path: "f", kind: "staged", index_status: "M", worktree_status: "." }];
    const view = render(<CommitArea />);
    await settle();
    typeDraft(view.container, "the message");
    fireEvent.click(view.getByText(/^Commit 1 file/));
    await settle();
    return view;
  }

  beforeEach(() => {
    commit().mockClear();
    toast.showError.mockClear();
  });
  afterEach(() => {
    workspace.settings.sign_off = false;
  });

  it("adds the trailer for the identity resolved at commit time", async () => {
    resolve().mockImplementation(async () => ({
      identity: { display_name: "Dee", email: "dee@x" },
      source: "workspace_default",
    }));
    await commitWithSignOff();
    expect(commit().mock.calls[0][1]).toBe("the message\n\nSigned-off-by: Dee <dee@x>");
    resolve().mockImplementation(async () => ({ identity: null }));
  });

  it("refuses rather than committing unsigned when there's no identity", async () => {
    const view = await commitWithSignOff();
    expect(commit()).not.toHaveBeenCalled();
    expect(toast.showError).toHaveBeenCalledTimes(1);
    expect(summaryOf(view.container).value).toBe("the message");
  });
});

describe("the commit message template", () => {
  const gitTemplate = () => apiMock.gitCommitTemplate as ReturnType<typeof vi.fn>;
  const staged = [{ path: "f", kind: "staged", index_status: "M", worktree_status: "." }];

  afterEach(() => {
    workspace.settings.default_commit_template = null;
    gitTemplate().mockReset().mockImplementation(async () => null);
  });

  it("seeds an empty form from the workspace, without asking git", async () => {
    workspace.settings.default_commit_template = "feat: \n\nWhy:";
    gitTemplate().mockClear();
    const view = render(<CommitArea />);
    await settle();
    expect(summaryOf(view.container).value).toBe("feat:");
    expect(view.container.querySelector("textarea")?.value).toBe("Why:");
    expect(gitTemplate()).not.toHaveBeenCalled();
  });

  it("falls back to git's template, without its comments", async () => {
    gitTemplate().mockImplementation(async () => "# comment\nfix: \n");
    const view = render(<CommitArea />);
    await settle();
    expect(summaryOf(view.container).value).toBe("fix:");
  });

  it("never overwrites a saved draft", async () => {
    workspace.settings.default_commit_template = "feat: ";
    store.commitDraftsRef.current["/a"] = { summary: "mine", description: "", coAuthors: "" };
    const view = render(<CommitArea />);
    await settle();
    expect(summaryOf(view.container).value).toBe("mine");
  });

  it("never overwrites what's typed while git's template is being read", async () => {
    let answer!: (t: string) => void;
    gitTemplate().mockImplementationOnce(() => new Promise((r) => (answer = r)));
    const view = render(<CommitArea />);
    await settle();
    typeDraft(view.container, "typed");
    await act(async () => answer("feat: "));
    expect(summaryOf(view.container).value).toBe("typed");
  });

  it("stays out of the way of an amend", async () => {
    workspace.settings.default_commit_template = "feat: ";
    const view = render(<CommitArea />);
    await settle();
    fireEvent.click(view.getByText("Amend last commit…"));
    await settle();
    expect(summaryOf(view.container).value).toBe("the tip message");
    expect(store.amending).toBe(true);
  });

  it("gives way to an undo's draft", async () => {
    workspace.settings.default_commit_template = "feat: ";
    store.pendingCommitDraft = { summary: "undone", description: "", coAuthors: "" };
    const view = render(<CommitArea />);
    await settle();
    expect(summaryOf(view.container).value).toBe("undone");
  });

  it("doesn't come back when the user deletes it", async () => {
    workspace.settings.default_commit_template = "feat: ";
    const view = render(<CommitArea />);
    await settle();
    typeDraft(view.container, "");
    await settle();
    expect(summaryOf(view.container).value).toBe("");
  });

  it("can't be committed unedited, as git wouldn't let it", async () => {
    workspace.settings.default_commit_template = "feat: ";
    store.changes = staged;
    const view = render(<CommitArea />);
    await settle();
    const button = view.getByText("Edit the template to commit") as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    typeDraft(view.container, "feat: real work");
    await settle();
    expect((view.getByText(/^Commit 1 file/) as HTMLButtonElement).disabled).toBe(false);
  });

  it("is seeded again for the next commit", async () => {
    workspace.settings.default_commit_template = "feat: ";
    store.changes = staged;
    const view = render(<CommitArea />);
    await settle();
    typeDraft(view.container, "feat: real work");
    fireEvent.click(view.getByText(/^Commit 1 file/));
    await settle();
    expect(summaryOf(view.container).value).toBe("feat:");
  });

  it("isn't saved as a draft, so a changed template takes effect", async () => {
    workspace.settings.default_commit_template = "feat: ";
    const first = render(<CommitArea />);
    await settle();
    first.unmount();
    expect(store.commitDraftsRef.current["/a"]).toEqual({ summary: "", description: "", coAuthors: "" });
    workspace.settings.default_commit_template = "fix: ";
    const second = render(<CommitArea />);
    await settle();
    expect(summaryOf(second.container).value).toBe("fix:");
  });
});

describe("emoji autocomplete", () => {
  const type = (c: HTMLElement, value: string) => {
    const input = summaryOf(c);
    fireEvent.change(input, { target: { value } });
    input.setSelectionRange(value.length, value.length);
    fireEvent.select(input);
  };

  it("completes the highlighted shortcode on Enter, and only then does Enter act", async () => {
    const view = render(<CommitArea />);
    await settle();
    type(view.container, "fix :bu");
    await settle();
    expect(view.getByRole("listbox")).toBeTruthy();
    const input = summaryOf(view.container);
    fireEvent.keyDown(input, { key: "Enter" });
    await settle();
    expect(input.value).toBe("fix :bug: ");
    expect(view.queryByRole("listbox")).toBeNull();
  });

  it("leaves the keys alone mid-composition", async () => {
    const view = render(<CommitArea />);
    await settle();
    type(view.container, ":bu");
    await settle();
    fireEvent.keyDown(summaryOf(view.container), { key: "Enter", isComposing: true });
    await settle();
    expect(summaryOf(view.container).value).toBe(":bu");
  });

  it("closes on Escape and stays closed for that word", async () => {
    const view = render(<CommitArea />);
    await settle();
    type(view.container, ":bu");
    await settle();
    fireEvent.keyDown(summaryOf(view.container), { key: "Escape" });
    await settle();
    expect(view.queryByRole("listbox")).toBeNull();
    type(view.container, ":bug");
    await settle();
    expect(view.queryByRole("listbox")).toBeNull();
  });

  it("stays quiet for a time or a type prefix", async () => {
    const view = render(<CommitArea />);
    await settle();
    type(view.container, "at 12:30");
    await settle();
    expect(view.queryByRole("listbox")).toBeNull();
    type(view.container, "feat: x");
    await settle();
    expect(view.queryByRole("listbox")).toBeNull();
  });
});
