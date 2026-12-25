import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { api } from "../api";
import type { RepoHooksStatus } from "../types";
import { useRepo } from "./RepoContext";
import { useWorkspaces } from "./WorkspaceContext";

/**
 * The active repository's hooks, as `exec_policy` sees them. Shared by the
 * banner, the dialog and the commit form. Re-read when the repository changes,
 * when its status does (a pull can rewrite a tracked hooks folder), and on
 * window focus (a terminal can).
 */
interface RepoHooksValue {
  hooks: RepoHooksStatus | null;
  path: string | null;
  refresh: () => Promise<void>;
  /** For the dialog's Allow / Revoke, which answer with the new status. */
  set: (path: string, value: RepoHooksStatus) => void;
}

const Ctx = createContext<RepoHooksValue | null>(null);

export function RepoHooksProvider({ children }: { children: ReactNode }) {
  const { activeRepoPath } = useWorkspaces();
  const { status } = useRepo();
  const [state, setState] = useState<{ path: string; value: RepoHooksStatus } | null>(null);
  const pathRef = useRef(activeRepoPath);
  pathRef.current = activeRepoPath;

  const refresh = useCallback(async () => {
    const path = pathRef.current;
    if (!path) {
      setState(null);
      return;
    }
    try {
      const value = await api.repoHooksStatus(path);
      // A late answer for a repository the user has left must not land.
      if (pathRef.current === path) setState({ path, value });
    } catch {
      if (pathRef.current === path) setState(null);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [activeRepoPath, status, refresh]);

  useEffect(() => {
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refresh]);

  const set = useCallback((path: string, value: RepoHooksStatus) => {
    if (pathRef.current === path) setState({ path, value });
  }, []);

  const current = state && state.path === activeRepoPath ? state : null;
  return (
    <Ctx.Provider value={{ hooks: current?.value ?? null, path: current?.path ?? null, refresh, set }}>
      {children}
    </Ctx.Provider>
  );
}

export function useRepoHooks(): RepoHooksValue {
  const v = useContext(Ctx);
  if (!v) throw new Error("useRepoHooks outside RepoHooksProvider");
  return v;
}
