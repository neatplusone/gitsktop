// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkingChange } from "../../types";

const { apiMock, repoState, showGitError } = vi.hoisted(() => ({
  apiMock: {
    stageFile: vi.fn(async () => {}),
    unstageFile: vi.fn(async () => {}),
  },
  repoState: {
    changes: [] as unknown[],
    selectedChange: null as unknown,
    loadingChanges: false,
    selectChange: vi.fn(),
    refreshChanges: vi.fn(async () => {}),
  },
  showGitError: vi.fn(),
}));

vi.mock("../../api", () => ({
  api: apiMock,
  appErrorMessage: (e: unknown) => String(e),
}));
vi.mock("../../contexts/WorkspaceContext", () => ({
  useWorkspaces: () => ({
    activeRepoPath: "/r",
    workspaces: [],
    activeWorkspace: { repositories: [] },
    activeWorkspaceId: "w",
    setRepoExcludedPaths: vi.fn(),
  }),
}));
vi.mock("../../contexts/RepoContext", () => ({
  useRepo: () => ({
    changesFilter: "",
    setChangesFilter: vi.fn(),
    error: null,
    status: null,
    refreshStatus: vi.fn(async () => {}),
    refreshStashes: vi.fn(async () => {}),
    ...repoState,
  }),
}));
vi.mock("../../contexts/PreferencesContext", () => ({
  usePreferences: () => ({ prefs: {}, updatePrefs: vi.fn() }),
}));
vi.mock("../../contexts/ToastContext", () => ({
  useToast: () => ({ showError: vi.fn(), showGitError }),
}));
vi.mock("../../contexts/UIContext", () => ({
  useUI: () => ({ findRequest: 0 }),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openPath: vi.fn() }));

import { ChangesList } from "./ChangesList";

const ch = (path: string, kind: string) =>
  ({
    path,
    kind,
    old_path: null,
    index_status: kind === "conflicted" ? "U" : "M",
    worktree_status: kind === "conflicted" ? "U" : "M",
  }) as unknown as WorkingChange;

const row = (c: HTMLElement, path: string) =>
  c.querySelector<HTMLElement>(`[data-change-row="${path}"]`)!;
const key = (el: HTMLElement, k: string, init: object = {}) =>
  fireEvent.keyDown(el, { key: k, ...init });
const settle = () => act(async () => {});

beforeEach(() => {
  repoState.changes = [ch("s.txt", "staged"), ch("u1.txt", "unstaged"), ch("u2.txt", "unstaged")];
  repoState.selectedChange = null;
  repoState.loadingChanges = false;
  repoState.selectChange.mockClear();
  apiMock.stageFile.mockClear();
  apiMock.unstageFile.mockClear();
});
afterEach(cleanup);

describe("the changes list as one tab stop", () => {
  const tabbable = (c: HTMLElement) =>
    [...c.querySelectorAll<HTMLElement>('[role="grid"] *')].filter(
      (el) => el.tabIndex === 0
    );

  it("has a single stop, on the first row when nothing is selected", () => {
    const { container } = render(<ChangesList />);
    expect(tabbable(container).map((e) => e.dataset.changeRow)).toEqual(["s.txt"]);
  });

  it("moves the stop to the selected row", () => {
    repoState.selectedChange = repoState.changes[2];
    const { container } = render(<ChangesList />);
    expect(tabbable(container).map((e) => e.dataset.changeRow)).toEqual(["u2.txt"]);
  });

  it("keeps the stage-all box reachable", () => {
    const { container } = render(<ChangesList />);
    expect(container.querySelector<HTMLElement>('[aria-label="Stage all"]')!.tabIndex).toBe(0);
  });

  it("leaves conflict buttons tabbable only on the active row", () => {
    repoState.changes = [ch("c1.txt", "conflicted"), ch("c2.txt", "conflicted")];
    repoState.selectedChange = repoState.changes[1];
    const { container } = render(<ChangesList />);
    const stops = (p: string) =>
      [...row(container, p).querySelectorAll("button")].filter((b) => b.tabIndex === 0).length;
    expect(stops("c1.txt")).toBe(0);
    expect(stops("c2.txt")).toBeGreaterThan(0);
  });
});

describe("keys on a row", () => {
  it("previews with the arrows, in section order, moving focus along", () => {
    const { container } = render(<ChangesList />);
    const first = row(container, "s.txt");
    first.focus();
    key(first, "ArrowDown");
    expect(repoState.selectChange).toHaveBeenCalledWith(repoState.changes[1]);
    expect(document.activeElement).toBe(row(container, "u1.txt"));
    key(row(container, "u1.txt"), "End");
    expect(document.activeElement).toBe(row(container, "u2.txt"));
  });

  it("stages with Space", async () => {
    const { container } = render(<ChangesList />);
    key(row(container, "u1.txt"), " ");
    await settle();
    expect(apiMock.stageFile).toHaveBeenCalledWith("/r", "u1.txt");
  });

  it("unstages with Space on a staged row", async () => {
    const { container } = render(<ChangesList />);
    key(row(container, "s.txt"), " ");
    await settle();
    expect(apiMock.unstageFile).toHaveBeenCalledWith("/r", "s.txt");
  });

  it("does nothing with Space on a conflicted row", async () => {
    repoState.changes = [ch("c.txt", "conflicted")];
    const { container } = render(<ChangesList />);
    key(row(container, "c.txt"), " ");
    await settle();
    expect(apiMock.stageFile).not.toHaveBeenCalled();
  });

  it("ignores a held Space", async () => {
    const { container } = render(<ChangesList />);
    key(row(container, "u1.txt"), " ", { repeat: true });
    await settle();
    expect(apiMock.stageFile).not.toHaveBeenCalled();
  });

  it("ignores Space pressed on a control inside the row", async () => {
    const { container } = render(<ChangesList />);
    key(row(container, "u1.txt").querySelector("input")!, " ");
    await settle();
    expect(apiMock.stageFile).not.toHaveBeenCalled();
  });

  it("opens the menu from the keyboard", () => {
    const { container, queryByText } = render(<ChangesList />);
    expect(queryByText("Preview diff")).toBeNull();
    key(row(container, "u1.txt"), "F10", { shiftKey: true });
    expect(queryByText("Preview diff")).not.toBeNull();
  });
});

describe("focus across a refresh", () => {
  it("follows the row into its new section, through the loading state", () => {
    const view = render(<ChangesList />);
    const r = row(view.container, "u1.txt");
    r.focus();
    expect(document.activeElement).toBe(r);

    repoState.loadingChanges = true;
    view.rerender(<ChangesList />);
    repoState.loadingChanges = false;
    repoState.changes = [ch("s.txt", "staged"), ch("u1.txt", "staged"), ch("u2.txt", "unstaged")];
    view.rerender(<ChangesList />);
    expect(document.activeElement).toBe(row(view.container, "u1.txt"));
  });

  it("falls to the same index when the row has gone", () => {
    const view = render(<ChangesList />);
    row(view.container, "u1.txt").focus();
    repoState.changes = [ch("s.txt", "staged"), ch("u2.txt", "unstaged")];
    repoState.loadingChanges = true;
    view.rerender(<ChangesList />);
    repoState.loadingChanges = false;
    view.rerender(<ChangesList />);
    expect(document.activeElement).toBe(row(view.container, "u2.txt"));
  });

  it("doesn't take focus when it wasn't in the list", () => {
    const view = render(<ChangesList />);
    repoState.loadingChanges = true;
    view.rerender(<ChangesList />);
    repoState.loadingChanges = false;
    view.rerender(<ChangesList />);
    expect(document.activeElement).toBe(document.body);
  });

  it("doesn't take it back after a click elsewhere", () => {
    const view = render(<ChangesList />);
    row(view.container, "u1.txt").focus();
    fireEvent.mouseDown(document.body);
    repoState.loadingChanges = true;
    view.rerender(<ChangesList />);
    repoState.loadingChanges = false;
    view.rerender(<ChangesList />);
    expect(document.activeElement).toBe(document.body);
  });
});
