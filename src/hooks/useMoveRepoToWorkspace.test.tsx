// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useMoveRepoToWorkspace } from "./useMoveRepoToWorkspace";

const move = vi.fn();
const showInfo = vi.fn();
const openRepoMove = vi.fn();

vi.mock("../api", () => ({
  api: { resolveReposBaseDir: () => Promise.resolve("/base") },
}));
vi.mock("../contexts/PreferencesContext", () => ({
  usePreferences: () => ({ prefs: { repos_base_dir: null } }),
}));
vi.mock("../contexts/ToastContext", () => ({
  useToast: () => ({ showInfo }),
}));
vi.mock("../contexts/UIContext", () => ({
  useUI: () => ({ openRepoMove }),
}));
vi.mock("../contexts/WorkspaceContext", () => ({
  useWorkspaces: () => ({
    workspaces: [
      { id: "foldered", name: "XLeaks", folder: "XLeaks" },
      { id: "flat", name: "Flat", folder: null },
    ],
    moveRepoBetweenWorkspaces: move,
  }),
}));

describe("useMoveRepoToWorkspace", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    move.mockResolvedValue(undefined);
  });

  const run = (to: string, path: string) =>
    renderHook(() => useMoveRepoToWorkspace()).result.current("from", to, path);

  it("offers the move when the files are outside the workspace's folder, and moves nothing", async () => {
    await run("foldered", "/base/Browsers/repo");
    expect(move).toHaveBeenCalledWith("from", "foldered", "/base/Browsers/repo");
    expect(openRepoMove).not.toHaveBeenCalled();
    showInfo.mock.calls[0]![1].onClick();
    expect(openRepoMove).toHaveBeenCalledWith({
      workspaceId: "foldered",
      paths: ["/base/Browsers/repo"],
    });
  });

  it("says nothing when the files are already in the folder", async () => {
    await run("foldered", "/base/XLeaks/repo");
    expect(showInfo).not.toHaveBeenCalled();
  });

  it("says nothing when the workspace has no folder", async () => {
    await run("flat", "/base/Browsers/repo");
    expect(showInfo).not.toHaveBeenCalled();
  });

  it("makes no offer when the reassign itself fails", async () => {
    move.mockRejectedValue(new Error("nope"));
    await expect(run("foldered", "/base/Browsers/repo")).rejects.toThrow("nope");
    expect(showInfo).not.toHaveBeenCalled();
  });
});
