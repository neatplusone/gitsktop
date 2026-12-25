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
import type { RemoteRepoSummary } from "../types";

/** A repo's provider visibility, `null` when undeterminable (no linked account,
 *  unsupported provider, error), or "loading" while in flight. */
export type VisibilityEntry = RemoteRepoSummary | null | "loading";

interface RepoVisibilityValue {
  map: Record<string, VisibilityEntry>;
  request: (path: string) => void;
  refresh: () => void;
}

const Ctx = createContext<RepoVisibilityValue | null>(null);

/** Lazy, shared, per-repo-path cache of provider visibility. Each rendered repo
 *  row/card requests its own; the shared cache means the sidebar and overview
 *  never double-fetch, and a path is fetched at most once per session (until
 *  `refresh`). Visibility rarely changes, so there's no focus-refetch. */
export function RepoVisibilityProvider({ children }: { children: ReactNode }) {
  const [map, setMap] = useState<Record<string, VisibilityEntry>>({});
  const requested = useRef<Set<string>>(new Set());

  const request = useCallback((path: string) => {
    if (!path || requested.current.has(path)) return;
    requested.current.add(path);
    setMap((m) => ({ ...m, [path]: "loading" }));
    api
      .getRepoVisibility(path)
      .then((v) => setMap((m) => ({ ...m, [path]: v })))
      .catch(() => setMap((m) => ({ ...m, [path]: null })));
  }, []);

  const refresh = useCallback(() => {
    requested.current.clear();
    setMap({});
  }, []);

  const value = useMemo(
    () => ({ map, request, refresh }),
    [map, request, refresh]
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/** Returns the cached visibility for a path, requesting it on first use. */
export function useRepoVisibility(path: string): VisibilityEntry | undefined {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error("useRepoVisibility must be inside RepoVisibilityProvider");
  const { map, request } = ctx;
  useEffect(() => {
    if (path) request(path);
  }, [path, request]);
  return map[path];
}
