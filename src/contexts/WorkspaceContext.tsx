import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { api } from "../api";
import type { RecentRepo, Uuid, Workspace, WorkspaceRepo } from "../types";

interface WorkspaceContextValue {
  workspaces: Workspace[];
  activeWorkspaceId: Uuid | null;
  activeWorkspace: Workspace | null;
  activeRepoPath: string | null;
  setActiveWorkspaceId: (id: Uuid) => Promise<void>;
  setActiveRepoPath: (path: string | null) => void;
  /** Open a repository as a member of a particular workspace, switching
   *  workspace first when needed. The workspace matters: it decides which
   *  identity the repository is used under. */
  openRepo: (workspaceId: Uuid, path: string) => Promise<void>;
  /** Most recently opened, for the Recent group. Separate from the stored lists. */
  recentRepos: RecentRepo[];
  refresh: () => Promise<void>;
  createWorkspace: (name: string, color: string) => Promise<Workspace>;
  ensureWorkspace: () => Promise<Workspace>;
  addRepoToActiveWorkspace: (path: string) => Promise<void>;
  addRepoToWorkspaceById: (workspaceId: Uuid, path: string) => Promise<void>;
  moveReposBetweenWorkspaces: (
    fromWorkspaceId: Uuid,
    toWorkspaceId: Uuid,
    paths: string[]
  ) => Promise<void>;
  /// Replace the workspace order with the given full permutation of IDs.
  /// Optimistically updates local state from the backend's returned list.
  reorderWorkspaces: (orderedIds: Uuid[]) => Promise<void>;
  /// Replace one workspace's repository order with a full permutation of its
  /// paths. The order is per workspace, like membership itself.
  reorderRepos: (workspaceId: Uuid, orderedPaths: string[]) => Promise<void>;
  /// Update every workspace entry pointing at `oldPath` to the user-picked
  /// `newPath`, then make the relocated path the active repo. Used by the
  /// `MissingRepoBanner`'s Locate… button when the user has moved a repo
  /// on disk.
  relocateActiveRepo: (oldPath: string, newPath: string) => Promise<void>;
  /// Remove the given path from the given workspace. Other workspaces that
  /// reference the same path keep their membership.
  removeRepoFromWorkspace: (
    workspaceId: Uuid,
    path: string
  ) => Promise<void>;
  setRepoExcludedPaths: (
    workspaceId: Uuid,
    path: string,
    excludedPaths: string[]
  ) => Promise<void>;
  loading: boolean;
  error: string | null;
}

const Ctx = createContext<WorkspaceContextValue | null>(null);

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [activeWorkspaceId, setActiveWorkspaceIdState] = useState<Uuid | null>(null);
  const [activeRepoPath, setActiveRepoPath] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [ws, active] = await Promise.all([
        api.listWorkspaces(),
        api.getActiveWorkspaceId(),
      ]);
      setWorkspaces(ws);
      const resolved = active ?? ws[0]?.id ?? null;
      setActiveWorkspaceIdState(resolved);
      setError(null);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // When the active workspace changes, keep the previously-selected repo if
  // it's still in this workspace; otherwise land on the workspace overview
  // (activeRepoPath = null) rather than auto-opening the first repo.
  useEffect(() => {
    if (!activeWorkspaceId) {
      setActiveRepoPath(null);
      return;
    }
    const ws = workspaces.find((w) => w.id === activeWorkspaceId);
    if (!ws) {
      setActiveRepoPath(null);
      return;
    }
    setActiveRepoPath((prev) => {
      if (prev && ws.repositories.some((r: WorkspaceRepo) => r.path === prev)) {
        return prev;
      }
      return null;
    });
  }, [activeWorkspaceId, workspaces]);

  const setActiveWorkspaceId = useCallback(async (id: Uuid) => {
    await api.setActiveWorkspace(id);
    setActiveWorkspaceIdState(id);
  }, []);

  // The path is set after the switch, so the workspace-change effect above
  // sees it as `prev`, finds it in the new workspace, and keeps it.
  const openRepo = useCallback(
    async (workspaceId: Uuid, path: string) => {
      if (workspaceId !== activeWorkspaceId) await setActiveWorkspaceId(workspaceId);
      setActiveRepoPath(path);
    },
    [activeWorkspaceId, setActiveWorkspaceId]
  );

  const [recentRepos, setRecentRepos] = useState<RecentRepo[]>([]);
  useEffect(() => {
    if (!activeWorkspaceId || !activeRepoPath) return;
    let cancelled = false;
    // Decoration: a failed write costs a row in a list, nothing more.
    api
      .noteRepoOpened(activeWorkspaceId, activeRepoPath)
      .then((list) => {
        if (!cancelled) setRecentRepos(list);
      })
      .catch((e) => console.warn("[recent] couldn't record", e));
    return () => {
      cancelled = true;
    };
  }, [activeWorkspaceId, activeRepoPath]);

  const createWorkspace = useCallback(
    async (name: string, color: string) => {
      const ws = await api.createWorkspace(name, color);
      await refresh();
      return ws;
    },
    [refresh]
  );

  // Ensure at least one workspace exists. Used by "add a repo before
  // creating a workspace" flows — silently creates an "Inbox" workspace
  // if none exists, returns the active one otherwise.
  const ensureWorkspace = useCallback(async () => {
    if (workspaces.length === 0) {
      return await createWorkspace("Inbox", "#5e6b73");
    }
    const active = workspaces.find((w) => w.id === activeWorkspaceId);
    return active ?? workspaces[0];
  }, [workspaces, activeWorkspaceId, createWorkspace]);

  const addRepoToActiveWorkspace = useCallback(
    async (path: string) => {
      const ws = await ensureWorkspace();
      await api.addRepoToWorkspace(ws.id, path);
      await refresh();
      setActiveRepoPath(path);
    },
    [ensureWorkspace, refresh]
  );

  const addRepoToWorkspaceById = useCallback(
    async (workspaceId: Uuid, path: string) => {
      await api.addRepoToWorkspace(workspaceId, path);
      await refresh();
      setActiveRepoPath(path);
    },
    [refresh]
  );

  const moveReposBetweenWorkspaces = useCallback(
    async (fromWorkspaceId: Uuid, toWorkspaceId: Uuid, paths: string[]) => {
      await api.moveReposBetweenWorkspaces(fromWorkspaceId, toWorkspaceId, paths);
      await refresh();
    },
    [refresh]
  );

  const reorderWorkspaces = useCallback(async (orderedIds: Uuid[]) => {
    const next = await api.reorderWorkspaces(orderedIds);
    setWorkspaces(next);
  }, []);

  const reorderRepos = useCallback(
    async (workspaceId: Uuid, orderedPaths: string[]) => {
      const next = await api.reorderWorkspaceRepos(workspaceId, orderedPaths);
      setWorkspaces(next);
    },
    []
  );

  const relocateActiveRepo = useCallback(
    async (oldPath: string, newPath: string) => {
      const canon = await api.relocateRepo(oldPath, newPath);
      await refresh();
      setActiveRepoPath(canon);
    },
    [refresh]
  );

  const removeRepoFromWorkspace = useCallback(
    async (workspaceId: Uuid, path: string) => {
      await api.removeRepoFromWorkspace(workspaceId, path);
      await refresh();
    },
    [refresh]
  );

  const setRepoExcludedPaths = useCallback(
    async (workspaceId: Uuid, path: string, excludedPaths: string[]) => {
      await api.setRepoExcludedPaths(workspaceId, path, excludedPaths);
      await refresh();
    },
    [refresh]
  );

  const activeWorkspace = useMemo(
    () => workspaces.find((w) => w.id === activeWorkspaceId) ?? null,
    [workspaces, activeWorkspaceId]
  );

  const value: WorkspaceContextValue = {
    workspaces,
    activeWorkspaceId,
    activeWorkspace,
    activeRepoPath,
    setActiveWorkspaceId,
    setActiveRepoPath,
    openRepo,
    recentRepos,
    refresh,
    createWorkspace,
    ensureWorkspace,
    addRepoToActiveWorkspace,
    addRepoToWorkspaceById,
    moveReposBetweenWorkspaces,
    reorderWorkspaces,
    reorderRepos,
    relocateActiveRepo,
    removeRepoFromWorkspace,
    setRepoExcludedPaths,
    loading,
    error,
  };

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useWorkspaces() {
  const v = useContext(Ctx);
  if (!v) throw new Error("useWorkspaces must be used inside WorkspaceProvider");
  return v;
}
