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
import type {
  PrChecks,
  PrEnvelope,
  ProviderKind,
  PrStatus,
  PullRequest,
} from "../types";
import {
  CHECKS_POLL_INITIAL_MS,
  focusRefreshDue,
  isCoolingDown,
  nextChecksDelay,
  pollDelay,
  shouldPollChecks,
} from "../utils/prPolling";
import { usePreferences } from "./PreferencesContext";
import { useRepo } from "./RepoContext";
import { useWorkspaces } from "./WorkspaceContext";

export interface PrEntry {
  current: PullRequest | null;
  checks: PrChecks | null;
  kind: ProviderKind | null;
  fetchedAt: number | null;
  status: PrStatus | null;
  /** Epoch ms before which nothing is sent. */
  retryAfter: number | null;
  /** Which branch `current` belongs to. */
  branchKey: string | null;
}

const EMPTY: PrEntry = {
  current: null,
  checks: null,
  kind: null,
  fetchedAt: null,
  status: null,
  retryAfter: null,
  branchKey: null,
};

interface PullRequestValue {
  /** The active repository's entry. */
  active: PrEntry;
  /** Read the current branch's PR now, unless a rate limit says not to. */
  refresh: (path: string) => Promise<void>;
}

const Ctx = createContext<PullRequestValue | null>(null);

/** Coalesces the renders between a repo switch and its status arriving, each of
 *  which would otherwise cost a request. */
const CHANGE_DEBOUNCE_MS = 250;

function retryAfterFrom(env: PrEnvelope<unknown>, now: number): number | null {
  return env.status === "rate-limited" && env.retry_after_secs !== null
    ? now + env.retry_after_secs * 1000
    : null;
}

/**
 * The current branch's PR and checks, per repository path. Keyed by path like
 * `RepoVisibilityContext`, and silent for the same reason: this is decoration on
 * the toolbar, so no account or a network blip shows nothing rather than an error.
 *
 * Refreshes on a repository or branch change, on focus at most once a minute,
 * after the auto-fetch tick and after a push. Checks poll only for the active
 * repository, while focused, and only while pending. Inactive repositories keep
 * their last answer and are never asked again until they are active.
 */
export function PullRequestProvider({ children }: { children: ReactNode }) {
  const { activeRepoPath } = useWorkspaces();
  const { prefs } = usePreferences();
  const { status, networkOp, autoFetchTick } = useRepo();
  const [entries, setEntries] = useState<Record<string, PrEntry>>({});
  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  const generations = useRef<Record<string, number>>({});
  const [focused, setFocused] = useState(() => document.hasFocus());

  const update = useCallback((path: string, patch: Partial<PrEntry>) => {
    setEntries((m) => ({ ...m, [path]: { ...(m[path] ?? EMPTY), ...patch } }));
  }, []);

  const refresh = useCallback(
    async (path: string) => {
      if (isCoolingDown(entriesRef.current[path]?.retryAfter ?? null, Date.now())) {
        return;
      }
      const gen = (generations.current[path] ?? 0) + 1;
      generations.current[path] = gen;
      let env;
      try {
        env = await api.getCurrentPr(path);
      } catch {
        env = null;
      }
      if (generations.current[path] !== gen) return;
      const now = Date.now();
      if (!env) {
        update(path, { status: "error", fetchedAt: now });
      } else if (env.status === "ok" && env.data) {
        update(path, {
          current: env.data.pr,
          checks: env.data.checks,
          kind: env.data.provider_kind,
          status: "ok",
          retryAfter: null,
          fetchedAt: now,
        });
      } else if (env.status === "unsupported" || env.status === "no-account") {
        update(path, {
          current: null,
          checks: null,
          status: env.status,
          retryAfter: null,
          fetchedAt: now,
        });
      } else {
        // A blip or a rate limit says nothing about the PR: keep showing it.
        update(path, {
          status: env.status,
          retryAfter: retryAfterFrom(env, now),
          fetchedAt: now,
        });
      }
    },
    [update]
  );

  // Repository or branch change. A branch change also drops the old answer, or
  // the previous branch's PR would sit on the new one until this returns.
  const branchKey = status
    ? `${status.current_branch ?? ""}|${status.upstream ?? ""}|${status.detached_head}`
    : null;
  useEffect(() => {
    if (!activeRepoPath || branchKey === null) return;
    const path = activeRepoPath;
    const timer = window.setTimeout(() => {
      const known = entriesRef.current[path];
      if (known?.branchKey !== branchKey) {
        update(path, { current: null, checks: null, branchKey });
      } else if (
        known.fetchedAt !== null &&
        !focusRefreshDue(known.fetchedAt, Date.now())
      ) {
        // Back to a repository read moments ago, on the same branch.
        return;
      }
      void refresh(path);
    }, CHANGE_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [activeRepoPath, branchKey, refresh, update]);

  // After the background fetch: someone may have opened or merged a PR.
  const lastTick = useRef(autoFetchTick);
  useEffect(() => {
    if (lastTick.current === autoFetchTick) return;
    lastTick.current = autoFetchTick;
    if (activeRepoPath) void refresh(activeRepoPath);
  }, [autoFetchTick, activeRepoPath, refresh]);

  // After a push: the PR's head just moved, and its checks with it.
  const lastOp = useRef(networkOp);
  useEffect(() => {
    const finishedPush = lastOp.current === "push" && networkOp === null;
    lastOp.current = networkOp;
    if (finishedPush && activeRepoPath) void refresh(activeRepoPath);
  }, [networkOp, activeRepoPath, refresh]);

  // Focus. The state also gates polling below.
  const activePathRef = useRef(activeRepoPath);
  activePathRef.current = activeRepoPath;
  useEffect(() => {
    const onFocus = () => {
      setFocused(true);
      const path = activePathRef.current;
      if (!path) return;
      const fetchedAt = entriesRef.current[path]?.fetchedAt ?? null;
      if (focusRefreshDue(fetchedAt, Date.now())) void refresh(path);
    };
    const onBlur = () => setFocused(false);
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
    };
  }, [refresh]);

  // Checks polling, one timer at a time. The delay resets for a new commit.
  const active = (activeRepoPath && entries[activeRepoPath]) || EMPTY;
  const prNumber = active.current?.number ?? null;
  const headSha = active.current?.head_sha ?? null;
  const checksState = active.checks?.state ?? null;
  const retryAfter = active.retryAfter;
  const delayRef = useRef({ key: "", ms: CHECKS_POLL_INITIAL_MS });
  const [pollTick, setPollTick] = useState(0);
  useEffect(() => {
    if (!activeRepoPath || prNumber === null || headSha === null) return;
    const polling = shouldPollChecks({
      hasPr: true,
      repoActive: true,
      // A check finishing unfocused is the whole point of the notification, so
      // anyone who turned those on has opted into polling behind the window.
      windowFocused: focused || prefs.notifications_enabled,
      state: checksState,
    });
    if (!polling) return;
    const key = `${activeRepoPath}|${prNumber}|${headSha}`;
    if (delayRef.current.key !== key) {
      delayRef.current = { key, ms: CHECKS_POLL_INITIAL_MS };
    }
    const path = activeRepoPath;
    let cancelled = false;
    const timer = window.setTimeout(
      async () => {
        let env: PrEnvelope<PrChecks> | null = null;
        try {
          env = await api.getPrChecks(path, prNumber, headSha);
        } catch {
          // Soft: back off and try again.
        }
        if (cancelled) return;
        delayRef.current.ms = nextChecksDelay(delayRef.current.ms);
        if (env?.status === "ok" && env.data) {
          update(path, { checks: env.data, retryAfter: null });
        } else if (env?.status === "rate-limited") {
          update(path, { retryAfter: retryAfterFrom(env, Date.now()) });
        }
        setPollTick((t) => t + 1);
      },
      pollDelay(delayRef.current.ms, retryAfter, Date.now())
    );
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    activeRepoPath,
    prNumber,
    headSha,
    checksState,
    focused,
    retryAfter,
    pollTick,
    update,
  ]);

  const value = useMemo(() => ({ active, refresh }), [active, refresh]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function usePullRequests(): PullRequestValue {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error("usePullRequests must be inside PullRequestProvider");
  return ctx;
}
