// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REPO_DRAG_MIME, Sidebar } from "./Sidebar";

const setActiveRepoPath = vi.fn();
const move = vi.fn();
let activeRepoPath: string | null = null;

const repo = (path: string) => ({ path, pinned: false, display_alias: null });
const workspaces = [
  { id: "one", name: "One", repositories: ["/r/a", "/r/b", "/r/c"].map(repo) },
  { id: "two", name: "Two", repositories: [] },
];

vi.mock("@tauri-apps/plugin-opener", () => ({ openPath: vi.fn(), openUrl: vi.fn() }));
vi.mock("../../api", () => ({
  appErrorMessage: String,
  api: new Proxy({}, { get: () => () => Promise.resolve(null) }),
}));
vi.mock("../../contexts/WorkspaceContext", () => ({
  useWorkspaces: () => ({
    workspaces,
    activeWorkspace: workspaces[0],
    activeWorkspaceId: "one",
    activeRepoPath,
    setActiveRepoPath,
  }),
}));
vi.mock("../../contexts/RepoContext", () => ({
  useRepo: () => ({
    status: null, changes: [], commits: [], tab: "changes", totalCommits: 0,
    refreshChanges: vi.fn(), refreshCommits: vi.fn(), setTab: vi.fn(),
  }),
}));
vi.mock("../../contexts/RepoStatusesContext", () => ({
  useRepoStatuses: () => ({ statuses: {} }),
}));
vi.mock("../../contexts/ToastContext", () => ({ useToast: () => ({ showError: vi.fn() }) }));
vi.mock("../../contexts/PreferencesContext", () => ({
  usePreferences: () => ({ prefs: {}, openPreferences: vi.fn() }),
}));
vi.mock("../../contexts/UIContext", () => ({ useUI: () => ({}) }));
vi.mock("../../hooks/useMoveReposToWorkspace", () => ({
  useMoveReposToWorkspace: () => move,
}));
vi.mock("../CommitList/CommitList", () => ({ CommitList: () => null }));
vi.mock("../ChangesList/ChangesList", () => ({ ChangesList: () => null }));
vi.mock("./CommitArea", () => ({ CommitArea: () => null }));
vi.mock("../RepoVisibilityBadges/RepoVisibilityBadges", () => ({
  RepoVisibilityBadges: () => null,
}));

const row = (path: string) => screen.getByTitle(path);
const picked = () =>
  [...document.querySelectorAll("[data-selected]")].map((el) => el.getAttribute("title"));

function drag(path: string) {
  const data: Record<string, string> = {};
  const dataTransfer = {
    setData: (type: string, value: string) => (data[type] = value),
    setDragImage: vi.fn(),
  };
  fireEvent.dragStart(row(path), { dataTransfer });
  return JSON.parse(data[REPO_DRAG_MIME]!);
}

beforeEach(() => {
  vi.clearAllMocks();
  move.mockResolvedValue(undefined);
  activeRepoPath = null;
});
afterEach(cleanup);

describe("Sidebar repository selection", () => {
  it("Ctrl+click picks rows without opening them, and a drag takes them all", () => {
    render(<Sidebar />);
    fireEvent.click(row("/r/c"), { ctrlKey: true });
    fireEvent.click(row("/r/a"), { ctrlKey: true });
    expect(setActiveRepoPath).not.toHaveBeenCalled();
    expect(drag("/r/a")).toEqual({ fromWorkspaceId: "one", paths: ["/r/a", "/r/c"] });
  });

  it("dragging a row outside the selection takes only that row", () => {
    render(<Sidebar />);
    fireEvent.click(row("/r/a"), { ctrlKey: true });
    fireEvent.click(row("/r/b"), { ctrlKey: true });
    expect(drag("/r/c").paths).toEqual(["/r/c"]);
    expect(picked()).toEqual([]);
  });

  it("the menu moves everything picked", () => {
    activeRepoPath = "/r/a";
    render(<Sidebar />);
    fireEvent.click(row("/r/c"), { shiftKey: true });
    fireEvent.contextMenu(row("/r/b"));
    const item = screen.getByText("Move 3 repositories to workspace");
    fireEvent.mouseEnter(item.closest("button")!);
    fireEvent.click(item);
    fireEvent.click(screen.getByText("Two"));
    expect(move).toHaveBeenCalledWith("one", "two", ["/r/a", "/r/b", "/r/c"]);
  });

  it("a plain click or Escape clears it", () => {
    render(<Sidebar />);
    fireEvent.click(row("/r/a"), { ctrlKey: true });
    fireEvent.keyDown(document, { key: "Escape" });
    expect(picked()).toEqual([]);
    fireEvent.click(row("/r/a"), { ctrlKey: true });
    fireEvent.click(row("/r/b"));
    expect(picked()).toEqual([]);
    expect(setActiveRepoPath).toHaveBeenCalledWith("/r/b");
  });
});
