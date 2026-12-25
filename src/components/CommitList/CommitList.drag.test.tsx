// @vitest-environment jsdom
import { act, cleanup, createEvent, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { commitDrag } from "../../utils/commitDrag";

const h = vi.hoisted(() => ({
  filter: "",
  operation: null as unknown,
  showError: vi.fn(),
  commits: [] as unknown[],
  api: {
    squashCommits: vi.fn(),
    reorderCommits: vi.fn(),
    cherryPickCommits: vi.fn(),
    cherryPickCommitsToBranch: vi.fn(),
    listBranches: vi.fn(async () => [
      { name: "main", is_remote: false },
      { name: "other", is_remote: false },
    ]),
  } as Record<string, unknown>,
}));

vi.mock("../../api", () => ({
  api: new Proxy(h.api, { get: (t, k: string) => t[k] ?? (async () => []) }),
  appErrorMessage: String,
  isLocalOverwriteError: () => false,
}));
vi.mock("../../contexts/WorkspaceContext", () => ({
  useWorkspaces: () => ({ activeRepoPath: "/r", activeWorkspace: { repositories: [] } }),
}));
vi.mock("../../contexts/RepoContext", () => ({
  useRepo: () => ({
    commits: h.commits,
    totalCommits: h.commits.length,
    hasMoreCommits: false,
    commitFilter: h.filter,
    setCommitFilter: () => {},
    selectCommit: () => {},
    selectCommitRange: () => {},
    refreshAll: async () => {},
    status: {
      current_branch: "main",
      operation: h.operation,
      working_tree_clean: true,
      upstream: null,
    },
    amendTargetRef: { current: null },
    setPendingRewrite: () => {},
    markHistoryRewritten: () => {},
  }),
}));
vi.mock("../../contexts/ToastContext", () => ({
  useToast: () => ({ showError: h.showError, showGitError: vi.fn(), showInfo: vi.fn() }),
}));
vi.mock("../../contexts/UIContext", () => ({ useUI: () => ({}) }));
vi.mock("../../contexts/PreferencesContext", () => ({
  usePreferences: () => ({ prefs: {} }),
}));
vi.mock("../../contexts/IdentityAvatarsContext", () => ({
  useAvatarUrlForEmail: () => () => null,
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));

import { CommitList } from "./CommitList";

const commit = (sha: string, parents: string[]) => ({
  sha,
  short_sha: sha,
  parents,
  message: `msg ${sha}`,
  body: "",
  timestamp: "2026-01-01T00:00:00Z",
  author_name: "A",
  author_email: "a@x",
  refs: [],
  tags: [],
});

const dataTransfer = () => ({
  setData: vi.fn(),
  getData: vi.fn(),
  setDragImage: vi.fn(),
  effectAllowed: "",
  dropEffect: "",
});

const row = (c: HTMLElement, sha: string) =>
  [...c.querySelectorAll<HTMLElement>('[role="button"]')].find((r) =>
    r.textContent?.includes(`msg ${sha}`)
  )!;

/** Rows have no layout in jsdom, so give the target one to hit a zone of it. */
function drop(c: HTMLElement, from: string, to: string, at: "before" | "on" | "after") {
  const dt = dataTransfer();
  fireEvent.dragStart(row(c, from), { dataTransfer: dt });
  const target = row(c, to);
  target.getBoundingClientRect = () =>
    ({ top: 0, height: 100, bottom: 100, left: 0, right: 0, width: 0, x: 0, y: 0 }) as DOMRect;
  const clientY = { before: 5, on: 50, after: 95 }[at];
  // jsdom has no DragEvent, so the coordinate has to be put on by hand.
  for (const make of [createEvent.dragOver, createEvent.drop]) {
    const ev = make(target, { dataTransfer: dt });
    Object.defineProperty(ev, "clientY", { value: clientY });
    fireEvent(target, ev);
  }
}

beforeEach(() => {
  h.filter = "";
  h.operation = null;
  h.showError.mockClear();
  h.commits = [commit("e", ["d"]), commit("d", ["c"]), commit("c", ["b"]), commit("b", [])];
  Object.values(h.api).forEach((f) => (f as ReturnType<typeof vi.fn>).mockClear?.());
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      disconnect() {}
    }
  );
});
afterEach(() => {
  cleanup();
  commitDrag.end();
});

const noneRan = () => {
  expect(h.api.squashCommits).not.toHaveBeenCalled();
  expect(h.api.reorderCommits).not.toHaveBeenCalled();
  expect(h.api.cherryPickCommits).not.toHaveBeenCalled();
  expect(h.api.cherryPickCommitsToBranch).not.toHaveBeenCalled();
};

describe("dragging commits", () => {
  it("opens the squash dialog on a drop onto a commit, and runs nothing", () => {
    const { container, getByRole } = render(<CommitList />);
    drop(container, "e", "d", "on");
    expect(getByRole("dialog").textContent).toMatch(/Squash/);
    noneRan();
  });

  it("opens the reorder dialog with the moved order on a drop between rows", () => {
    const { container, getByRole } = render(<CommitList />);
    drop(container, "e", "c", "after");
    const dialog = getByRole("dialog");
    expect(dialog.textContent).toMatch(/Reorder 3 commits/);
    expect(dialog.textContent!.indexOf("msg e")).toBeLessThan(dialog.textContent!.indexOf("msg c"));
    noneRan();
  });

  it("opens cherry-pick aimed at the branch on a drop onto a branch", async () => {
    const { container, findByRole } = render(<CommitList />);
    fireEvent.dragStart(row(container, "e"), { dataTransfer: dataTransfer() });
    await act(async () => commitDrag.dropOnBranch("other"));
    const dialog = await findByRole("dialog");
    expect(dialog.textContent).toMatch(/other/);
    noneRan();
  });

  it("can't start, or land, while the list is filtered", () => {
    h.filter = "msg";
    const { container } = render(<CommitList />);
    expect(row(container, "e").getAttribute("draggable")).toBe("false");
    const dt = dataTransfer();
    fireEvent.dragStart(row(container, "e"), { dataTransfer: dt });
    expect(commitDrag.current()).toBeNull();
    expect(dt.setData).not.toHaveBeenCalled();
    // Even with a drag somehow in progress.
    commitDrag.begin({ repoPath: "/r", commits: [h.commits[0] as never] });
    fireEvent.drop(row(container, "d"), { dataTransfer: dt, clientY: 0 });
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    noneRan();
  });

  it("can't start during a rebase", () => {
    h.operation = { kind: "rebase" };
    const { container } = render(<CommitList />);
    expect(row(container, "e").getAttribute("draggable")).toBe("false");
  });

  it("says why when a drop is refused, opening nothing", () => {
    const { container } = render(<CommitList />);
    drop(container, "c", "b", "on");
    expect(h.showError).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    noneRan();
  });
});
