import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ReactNode } from "react";
import { api } from "../api";
import type { RepoStatus } from "../types";
import { usePreferences } from "./PreferencesContext";
import { useWorkspaces } from "./WorkspaceContext";

/** A repo's status, or `null` when the path could not be read — gone, not a
 *  repository, permissions. A path missing from the map entirely means "not
 *  fetched yet", which the UI renders as nothing rather than as clean. */
export type StatusEntry = RepoStatus | null;

interface RepoStatusesValue {
  statuses: Record<string, StatusEntry>;
  /** True only for the first load of a workspace, so rows can stay blank
   *  instead of flashing a wrong state. Background refreshes don't set it. */
  loading: boolean;
  /** Re-read every repository in the active workspace now, ignoring the
   *  throttle. For after a git write that could have changed another row —
   *  a fetch-all from the overview, a branch deleted elsewhere. Awaitable so
   *  a bulk operation can leave the list correct before clearing its spinner. */
  refresh: () => Promise<void>;
}

const Ctx = createContext<RepoStatusesValue | null>(null);

/**
 * Minimum gap between background refreshes, in ms.
 *
 * A refresh is one `git status` per repository in the workspace, so the cost
 * scales with how many repos someone keeps. Alt-tabbing between the app and
 * an editor is a normal thing to do several times a minute, and re-reading
 * twenty working trees each time would be felt. Ten seconds is short enough
 * that coming back after doing something in a terminal shows the result, and
 * long enough that flicking between windows does not cost anything.
 */
const REFRESH_THROTTLE_MS = 10_000;

/**
 * Status for every repository in the active workspace, kept fresh enough to
 * trust at a glance.
 *
 * Deliberately driven by the workspace's own repo list rather than by rows
 * registering interest the way `RepoVisibilityContext` does. Visibility is
 * fetched once and never changes, so lazy-per-row is right there; status
 * changes constantly and is wanted for the whole list at once, and a
 * per-row-request design would mean either N round trips or reconstructing
 * the list from whichever rows happened to be mounted. Filtering the sidebar
 * unmounts rows, which would make a request-driven cache forget repositories
 * that are about to come straight back.
 *
 * The active repository is *not* special-cased while it is open.
 * `RepoContext` holds a fresher, fuller status for it on its own schedule and
 * the sidebar overlays that onto the active row. The moment it stops being
 * active is different: the overlay goes away and the row falls back to this
 * cache, whose entry predates everything done while the repository was open —
 * commit and push, switch away, and the row still claims the old changes. So
 * the repository being left is re-read on its own, one status rather than a
 * sweep. Copying `RepoContext`'s status across instead would be cheaper but
 * is unsafe: an in-flight status read can land after the switch, and the
 * copy would file one repository's status under another's path.
 */
export function RepoStatusesProvider({ children }: { children: ReactNode }) {
  const { prefs } = usePreferences();
  const { activeWorkspace, activeRepoPath } = useWorkspaces();
  const [statuses, setStatuses] = useState<Record<string, StatusEntry>>({});
  const [loading, setLoading] = useState(false);
  const lastRun = useRef(0);
  // Guards against a focus refresh and a workspace-change refresh landing out
  // of order: only the newest run is allowed to write.
  const runId = useRef(0);
  // Separate from `runId`, which only decides who may *write*. This stops a
  // burst of duplicate sweeps when the workspace overview is mounted and
  // unmounted repeatedly — every arrival asks for a refresh, and clicking
  // between a repository and the overview is a normal thing to do quickly.
  const inFlight = useRef(false);

  const enabled = prefs.sidebar_repo_status;

  const paths = useMemo(
    () => (activeWorkspace?.repositories ?? []).map((r) => r.path),
    [activeWorkspace]
  );
  // Effects key off this rather than off `paths`, whose identity changes on
  // every workspace refresh even when the repositories are the same. NUL is
  // the separator because a path may legally contain a space, and a space
  // join makes ["a b"] and ["a", "b"] the same key — which would skip the
  // refetch when a repository at a path with a space is added or removed.
  // Nothing ever splits this back apart; it is only compared.
  const pathsKey = useMemo(() => paths.join("\u0000"), [paths]);
  // So the callbacks below can read the current list without taking a
  // dependency on its identity.
  const pathsRef = useRef(paths);
  pathsRef.current = paths;

  const run = useCallback(async (list: string[], isFirst: boolean) => {
    if (list.length === 0) {
      setStatuses({});
      return;
    }
    const id = ++runId.current;
    lastRun.current = Date.now();
    inFlight.current = true;
    if (isFirst) setLoading(true);
    try {
      const result = await api.getRepoStatuses(list);
      if (id !== runId.current) return;
      const next: Record<string, StatusEntry> = {};
      list.forEach((p, i) => {
        next[p] = result[i] ?? null;
      });
      setStatuses(next);
    } catch {
      // A whole-batch failure means the backend is unreachable, not that every
      // repository is broken. Leave what is on screen rather than blanking
      // twenty rows over one bad call.
    } finally {
      if (id === runId.current) inFlight.current = false;
      if (id === runId.current && isFirst) setLoading(false);
    }
  }, []);

  const refresh = useCallback(async () => {
    // A sweep already running will land data at least as fresh as a new one
    // would, so joining it is the same answer for none of the work.
    if (!enabled || inFlight.current) return;
    await run(pathsRef.current, false);
  }, [enabled, run]);

  // First load, and whenever the workspace's repo list changes.
  useEffect(() => {
    if (!enabled) {
      setStatuses({});
      return;
    }
    void run(pathsRef.current, true);
  }, [enabled, pathsKey, run]);

  // Re-read the repository just left. Merged rather than replaced, and no
  // `runId` bump: a full sweep that lands afterwards is just as fresh. Not
  // cancelled on the next switch either — hopping A → B → C quickly must
  // still correct A, and a late answer for a path is never wrong for it.
  const prevActive = useRef<string | null>(null);
  useEffect(() => {
    const left = prevActive.current;
    prevActive.current = activeRepoPath;
    if (!enabled || !left || left === activeRepoPath) return;
    if (!pathsRef.current.includes(left)) return;
    api
      .getRepoStatuses([left])
      .then(([st]) => {
        setStatuses((prev) => ({ ...prev, [left]: st ?? null }));
      })
      .catch(() => {
        // Same posture as `run`: keep what is on screen.
      });
  }, [activeRepoPath, enabled]);

  // Coming back to the window is the moment the list is most likely to be
  // wrong, because the reason to leave it was usually a terminal.
  useEffect(() => {
    if (!enabled) return;
    const onFocus = () => {
      if (Date.now() - lastRun.current < REFRESH_THROTTLE_MS) return;
      void run(pathsRef.current, false);
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [enabled, run]);

  const value = useMemo(
    () => ({ statuses, loading, refresh }),
    [statuses, loading, refresh]
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useRepoStatuses(): RepoStatusesValue {
  const ctx = useContext(Ctx);
  if (!ctx) {
    throw new Error("useRepoStatuses must be inside RepoStatusesProvider");
  }
  return ctx;
}
