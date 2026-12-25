import { isUpstreamGoneError } from "../utils/upstreamGone";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { MutableRefObject, ReactNode } from "react";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import {
  api,
  appErrorMessage,
  deriveSshUrl,
  isTransportFailure,
  parseAppError,
} from "../api";
import { isRemoteRepoMissing } from "../utils/remoteMissing";
import {
  classifyPushRejection,
  isDivergedPullError,
  type PushRejection,
} from "../utils/pushRejection";
import type {
  BranchInfo,
  CommitDiff,
  CommitSummary,
  EffectiveIdentity,
  FileDiff,
  GitAuthFailure,
  MissingRemote,
  RepoStatus,
  StashEntry,
  WorkingChange,
} from "../types";
import { useWorkspaces } from "./WorkspaceContext";
import { usePreferences } from "./PreferencesContext";
import { useToast } from "./ToastContext";
import { takeHooksOnce } from "../utils/hooksOnce";

/** Tri-state outcome of post-error push reconciliation. `verifying` while the
 *  remote ref is being checked; the other three are terminal observed states.
 *  Success means *only* exact SHA equality (origin's ref matches local HEAD),
 *  worded as observed state — never a causal claim about the transfer. */
export type ReconcileState =
  | "verifying"
  | "succeeded"
  | "failed"
  | "indeterminate"
  | "chunking";

export interface NetworkErrorState {
  op: "fetch" | "pull" | "push";
  /** When the underlying error was a typed AppError::GitAuth, the structured
   * payload; otherwise null + a flat message instead. */
  authFailure: GitAuthFailure | null;
  message: string;
  /** Push-reconciliation discriminant. Only set on the push path for non-auth
   *  failures; absent for fetch/pull and for auth failures (which keep the
   *  legacy "<op> failed" + AuthRecoveryActions banner). */
  state?: ReconcileState;
  /** Set when the raw stderr matches the transport-disconnect family — gates
   *  the 504 "server timed out" hint block. */
  hint?: "rpc_timeout";
  /** The concrete branch reconciled, for "origin/<branch>" copy. */
  branch?: string;
  /** origin has push URLs distinct from its fetch URL (mirror fan-out): the
   *  verify only speaks for origin's fetch URL, so we never claim mirrors. */
  multiPush?: boolean;
  /** This push went to a remote other than origin, such as a fork. Verifying and
   *  every recovery but Retry address origin, so they aren't offered. */
  otherPushRemote?: string;
  /** The failing remote is HTTPS — gates the "Open remote settings" SSH tip. */
  isHttps?: boolean;
  /** Progress for the `chunking` state: commits pushed so far / total pending. */
  chunk?: { done: number; total: number };
  /** SSH URL derived from origin's HTTPS fetch URL, when convertible. Gates +
   *  powers the one-click "Switch to SSH" action. */
  sshUrl?: string;
  /** The failed op was a force-with-lease push (diverged history rewrite). The
   *  chunked-push recovery then force-moves the first chunk off the diverged
   *  remote tip and fast-forwards the rest. */
  force?: boolean;
  /** The remote answered "repository not found" and this is where the push was
   *  going. Takes the banner over: there is nothing to reconcile. */
  remoteMissing?: MissingRemote;
  /** The server answered and refused. Takes the banner over: the pack didn't land,
   *  and retrying or chunking can't change the answer. */
  pushRejection?: PushRejection;
}

export type SidebarTab = "changes" | "history";

export type NetworkOp = "fetch" | "pull" | "push" | null;

export interface CommitDraft {
  summary: string;
  description: string;
  coAuthors: string;
}

/** A multi-commit selection in history, in commit order. `from` is the oldest
 *  and `to` the newest; the combined diff is `from^..to`. */
export interface BranchCompareTarget {
  base: string;
  head: string;
}

export interface SelectedRange {
  from: string;
  to: string;
  /** How many commits are selected (for the range header label). */
  count: number;
}

interface RepoContextValue {
  status: RepoStatus | null;
  commits: CommitSummary[];
  /** Total commits reachable from HEAD (the real repo count), independent of
   *  how many are currently loaded into `commits`. */
  totalCommits: number;
  /** Why the history could not be read. Kept apart from `error` so a sibling
   *  refresh can neither clear it nor hide a list that loaded fine. */
  commitsError: string | null;
  /** Why the selected commit's diff could not be read. */
  diffError: string | null;
  /** True when more commits exist than are currently loaded. */
  hasMoreCommits: boolean;
  /** Load the next page of history (grows the loaded window by one page). */
  loadMoreCommits: () => Promise<void>;
  /** True while a `loadMoreCommits` fetch is in flight (separate from the
   *  full-list `loadingCommits` so the existing list stays visible). */
  loadingMoreCommits: boolean;
  changes: WorkingChange[];
  branches: BranchInfo[];
  selectedSha: string | null;
  /** Active multi-commit selection in history — when set, `selectedDiff` holds
   *  the combined `from^..to` range diff and CommitDetail shows a range header.
   *  `selectedSha` mirrors `to` so the detail pane still renders. */
  selectedRange: SelectedRange | null;
  /** Two refs being compared. While set, the main pane shows the comparison.
   *  Picking a commit, a change or a tab leaves it. */
  compare: BranchCompareTarget | null;
  openCompare: (base: string, head: string) => void;
  closeCompare: () => void;
  selectedDiff: CommitDiff | null;
  selectedFilePath: string | null;
  selectedChange: WorkingChange | null;
  selectedChangeDiff: FileDiff | null;
  loadingChangeDiff: boolean;
  commitFilter: string;
  changesFilter: string;
  tab: SidebarTab;
  setTab: (t: SidebarTab) => void;
  setCommitFilter: (s: string) => void;
  setChangesFilter: (s: string) => void;
  selectCommit: (sha: string | null) => void;
  /** Select a span of commits for a combined range diff (clears when null). */
  selectCommitRange: (range: SelectedRange | null) => void;
  selectFile: (path: string | null) => void;
  selectChange: (c: WorkingChange | null) => void;
  refreshStatus: () => Promise<void>;
  refreshCommits: () => Promise<void>;
  refreshChanges: () => Promise<void>;
  refreshBranches: () => Promise<void>;
  refreshStashes: () => Promise<void>;
  /// Re-query whether the repo has any remote configured. Drives the
  /// "Publish repository" vs "Publish" (push) toolbar split. Owned by the
  /// context so a publish (success OR failure) can refresh it in place — a
  /// partial publish that wires `origin` and then fails on push should not
  /// strand the toolbar on the "Publish repository" button.
  refreshRemotes: () => Promise<void>;
  /// `true`/`false` once we've queried for this repo; `null` while unknown.
  /// Callers treat `null` as "assume a remote exists" so the existing push
  /// path isn't gated on a slow lookup.
  hasRemote: boolean | null;
  refreshAll: () => Promise<void>;
  stashes: StashEntry[];
  loadingStashes: boolean;
  loadingCommits: boolean;
  loadingChanges: boolean;
  loadingBranches: boolean;
  loadingDiff: boolean;
  error: string | null;

  // Network ops (shared between Toolbar + Titlebar Repository menu).
  networkOp: NetworkOp;
  autoFetchTick: number;
  doFetch: () => Promise<void>;
  doPull: (strategy?: "merge" | "rebase" | "ff-only") => Promise<void>;
  /** Every user-facing Pull goes here: it checks fresh counts and asks how to
   *  reconcile a diverged branch instead of letting git fail. */
  requestPull: () => Promise<void>;
  /** Bound to the repository it was asked for: a chooser for one repository must
   *  never act on another. */
  pullChooser: { path: string; ahead: number; behind: number } | null;
  /** Pull in a repository being switched to, once it's active. */
  queuePull: (path: string) => void;
  closePullChooser: () => void;
  /** A pull found its upstream branch deleted on the remote. */
  upstreamGone: { path: string; branch: string } | null;
  closeUpstreamGone: () => void;
  /** Fetch the default branch and return the ref to merge, or null if it failed
   *  (the banner has said why). */
  updateFromDefault: () => Promise<string | null>;
  doPush: () => Promise<void>;
  /// Force-with-lease push (diverged rewrite). Routes transport failures into
  /// the recovery banner marked `force`, so the chunked-push action can force
  /// the first chunk then fast-forward the rest.
  doForcePush: () => Promise<void>;
  /// Set when a user-initiated push was held back because the resolved push
  /// identity can't authenticate to origin's host (identity host ≠ remote
  /// host). Drives `ConfirmPushIdentityDialog`; null when no warning pending.
  pushIdentityWarning: EffectiveIdentity | null;
  /// Dismiss the pending push-identity warning without pushing.
  dismissPushIdentityWarning: () => void;
  /// Proceed with the held-back push despite the host mismatch.
  proceedPendingPush: () => Promise<void>;
  /// Re-run push reconciliation for the current network error's branch (the
  /// banner's "Verify remote state" action). No-op unless a push error with a
  /// known branch is showing.
  verifyPush: () => Promise<void>;
  /// Recovery: rewrite origin's fetch URL to SSH (after a preflight reachability
  /// check) and retry the push. Bypasses an HTTPS proxy's timeout. No-op unless
  /// a push error with a known branch is showing and the remote is single-URL HTTPS.
  switchToSshAndRetry: () => Promise<void>;
  /// Recovery: push the pending history to origin in adaptive fast-forward
  /// chunks so each request finishes under a proxy timeout. No-op unless a push
  /// error with a known branch is showing.
  doChunkedPush: () => Promise<void>;
  /// Continue the in-progress conflict-paused operation (status.operation).
  continueOperation: () => Promise<void>;
  /// Abort it; returns a note if a leftover autostash was found, else null.
  abortOperation: () => Promise<string | null>;
  /** Drop the commit a paused operation is stuck on and carry on. Rejects
   *  for `merge`, which is a single commit. */
  skipOperation: () => Promise<void>;
  /**
   * A history rewrite that paused on a conflict, remembered so the undo
   * offer survives it.
   *
   * A rewrite that runs clean offers one-click undo straight away. One that
   * paused used to offer nothing, because the dialog had already closed and
   * the pre-rewrite tip went with it — so the run that most needed a way back
   * was the one that had none. Set when a multi-commit op reports
   * `conflicted`; consumed when the operation finishes; cleared on abort,
   * because the abort already put the branch back.
   */
  pendingRewrite: PendingRewrite | null;
  setPendingRewrite: (r: PendingRewrite | null) => void;
  /// Cancel an in-flight chunked push (takes effect between chunks).
  cancelChunkedPush: () => void;

  /// True when the stored path for the active repo is gone or no longer a
  /// git checkout (typed `AppError::RepoPathMissing` from `get_repo_status`).
  /// Drives `MissingRepoBanner` in MainPane.
  repoMissing: boolean;

  /// True when git refuses the repo with "detected dubious ownership"
  /// (owned by another uid). Drives MainPane's trust card, whose button
  /// runs the one-click `safe.directory` fix.
  repoUntrusted: boolean;

  // Surfaces fetch/pull/push failures in a non-blocking banner.
  // Replaces the old window.alert() pop-ups.
  networkError: NetworkErrorState | null;
  dismissNetworkError: () => void;

  // A one-shot draft for CommitArea to pick up — set by Undo on the tip
  // commit so the prior message can be re-edited. CommitArea reads it,
  // populates its own inputs, then clears it.
  pendingCommitDraft: CommitDraft | null;
  setPendingCommitDraft: (d: CommitDraft | null) => void;

  // Per-repo in-progress commit messages, keyed by repo path. CommitArea
  // saves its fields here on unmount / repo switch and restores on mount,
  // so flipping to History or another repo doesn't eat a half-written
  // message. A ref (not state): drafts change on every keystroke and
  // nothing should re-render for them. In-memory only by design.
  commitDraftsRef: MutableRefObject<Record<string, CommitDraft>>;

  // The commit an amend is aimed at, and in which repository. Lives here because
  // CommitArea unmounts on the History tab and an amend has to survive that;
  // cleared with `amending` on repo switch.
  amendTargetRef: MutableRefObject<AmendTarget | null>;

  // Amend mode: when true, CommitArea's button runs `git commit --amend`
  // against the tip commit instead of creating a new one. Entered from the
  // "Amend last commit" affordances (CommitArea undo block, history context
  // menu); reset on repo switch.
  amending: boolean;
  setAmending: (b: boolean) => void;

  // True when WE rewrote the current branch's history (squash / reorder /
  // toast-undo) and upstream still holds the pre-rewrite commits — drives
  // the persistent HistoryRewrittenBanner. Marked by CommitList after a
  // rewrite; auto-clears once a status refresh sees behind == 0 (covers
  // in-app force push, terminal push + refocus, and undo back to the
  // original tip). In-memory only — after a restart the Push button's
  // force-push flip still guards the actual push.
  historyRewritten: boolean;
  markHistoryRewritten: () => void;
}

export interface AmendTarget {
  path: string;
  sha: string;
}

/** A repository's selection and filters, kept while it isn't the active one.
 *  In-memory only, like commit drafts. */
interface RepoView {
  sha: string | null;
  range: SelectedRange | null;
  filePath: string | null;
  changePath: string | null;
  commitFilter: string;
  changesFilter: string;
}

/**
 * A saved view waiting on the reads it depends on. Selection can't be restored
 * when the repository opens because the lists are still empty then, and the
 * effect that drops a selected change missing from `changes` would clear it.
 * Each part is consumed by the first successful read for this repository. The
 * guards on those reads are what make "for this repository" true.
 */
interface PendingView extends RepoView {
  path: string;
  commitsDone: boolean;
  changesDone: boolean;
  fileDone: boolean;
}

/** What the diff loader is showing, to match a pending file against. */
function diffKey(sha: string | null, range: SelectedRange | null): string | null {
  return range ? `${range.from}..${range.to}` : sha;
}

/** A rewrite waiting for its conflicts to be resolved. `label` is what the
 *  undo toast will say once the operation finishes. */
export interface PendingRewrite {
  prevTip: string;
  label: string;
}

const Ctx = createContext<RepoContextValue | null>(null);

/** History page size — how many commits load at once, and the increment for
 *  each "Load more". */
const COMMIT_PAGE = 50;

export function RepoProvider({ children }: { children: ReactNode }) {
  const { activeRepoPath } = useWorkspaces();
  // Diff fetches honor the hide-whitespace pref; having it in the effect
  // deps means toggling it refetches the visible diff immediately.
  const { prefs } = usePreferences();
  const { showError } = useToast();
  const hideWhitespace = prefs.hide_whitespace_in_diffs;
  const [networkOp, setNetworkOp] = useState<NetworkOp>(null);
  const [status, setStatus] = useState<RepoStatus | null>(null);
  const [commits, setCommits] = useState<CommitSummary[]>([]);
  const [totalCommits, setTotalCommits] = useState(0);
  // How many commits to load. Grown by loadMoreCommits; reset on repo change.
  // Kept in a ref (not state) so `refreshCommits` stays a stable callback — a
  // commitLimit dep would make the repo-change reset effect re-fire each page.
  // Re-renders come from the `setCommits` that follows a limit change.
  const commitLimitRef = useRef(COMMIT_PAGE);
  const [loadingMoreCommits, setLoadingMoreCommits] = useState(false);
  // Ref guard so rapid infinite-scroll triggers can't stack overlapping
  // load-more fetches (which would jump the limit by multiple pages at once).
  const loadingMoreRef = useRef(false);
  // Guards against an older read landing on top of a newer one. Without it a
  // slow repository's answer, or its failure, wiped the history of whichever
  // repository had been opened since.
  const commitsGenRef = useRef(0);
  // The same guard for every other repository read. A late answer for the
  // repository that was left would otherwise overwrite this one's state and
  // clear a selection that was just restored.
  const statusGenRef = useRef(0);
  const changesGenRef = useRef(0);
  const branchesGenRef = useRef(0);
  const stashesGenRef = useRef(0);
  const remotesGenRef = useRef(0);
  // Assigned during render so it is already right when any effect or late
  // promise reads it. Every read is checked against it twice: a stale callback
  // (a `finally` from the repository that was left) must not start a read and
  // supersede the current one, and an answer must still be for this repository.
  const activeRepoPathRef = useRef(activeRepoPath);
  activeRepoPathRef.current = activeRepoPath;
  const repoViewRef = useRef<Record<string, RepoView>>({});
  const pendingViewRef = useRef<PendingView | null>(null);
  const [commitsError, setCommitsError] = useState<string | null>(null);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [changes, setChanges] = useState<WorkingChange[]>([]);
  const [branches, setBranches] = useState<BranchInfo[]>([]);
  const [stashes, setStashes] = useState<StashEntry[]>([]);
  const [loadingStashes, setLoadingStashes] = useState(false);
  const [selectedSha, setSelectedSha] = useState<string | null>(null);
  const [selectedRange, setSelectedRange] = useState<SelectedRange | null>(null);
  // Tagged with its repository, so one never shows against another's refs.
  const [compareState, setCompareState] = useState<
    (BranchCompareTarget & { repoPath: string }) | null
  >(null);
  const [selectedDiff, setSelectedDiff] = useState<CommitDiff | null>(null);
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
  const [commitFilter, setCommitFilter] = useState("");
  const [changesFilter, setChangesFilter] = useState("");
  const [tab, setTab] = useState<SidebarTab>("changes");
  const [pendingCommitDraft, setPendingCommitDraft] = useState<CommitDraft | null>(null);
  const commitDraftsRef = useRef<Record<string, CommitDraft>>({});
  const amendTargetRef = useRef<AmendTarget | null>(null);
  const [amending, setAmending] = useState(false);
  // (path → branch) whose history we rewrote and haven't seen pushed yet.
  // Keyed by both so the warning never leaks onto another branch or repo
  // (same repo in two workspaces is one history — path is the right key).
  const [rewrittenBranches, setRewrittenBranches] = useState<
    Map<string, string>
  >(new Map());
  const [selectedChange, setSelectedChange] = useState<WorkingChange | null>(null);
  const [selectedChangeDiff, setSelectedChangeDiff] = useState<FileDiff | null>(null);
  const [loadingChangeDiff, setLoadingChangeDiff] = useState(false);
  const [loadingCommits, setLoadingCommits] = useState(false);
  const [loadingChanges, setLoadingChanges] = useState(false);
  const [loadingBranches, setLoadingBranches] = useState(false);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [repoMissing, setRepoMissing] = useState(false);
  const [repoUntrusted, setRepoUntrusted] = useState(false);
  const [hasRemote, setHasRemote] = useState<boolean | null>(null);

  const refreshStatus = useCallback(async () => {
    if (activeRepoPathRef.current !== activeRepoPath) return;
    const gen = ++statusGenRef.current;
    const stale = () =>
      statusGenRef.current !== gen ||
      activeRepoPathRef.current !== activeRepoPath;
    if (!activeRepoPath) {
      setStatus(null);
      setRepoMissing(false);
      return;
    }
    try {
      const s = await api.getRepoStatus(activeRepoPath);
      if (stale()) return;
      setStatus(s);
      setError(null);
      setRepoMissing(false);
      setRepoUntrusted(false);
      // History-rewritten flag: once upstream no longer holds pre-rewrite
      // commits (force-pushed here, pushed from a terminal, or undone),
      // the warning is moot.
      setRewrittenBranches((prev) => {
        const flagged = prev.get(activeRepoPath);
        if (!flagged) return prev;
        if (s.current_branch === flagged && (!s.upstream || s.behind === 0)) {
          const next = new Map(prev);
          next.delete(activeRepoPath);
          return next;
        }
        return prev;
      });
    } catch (e) {
      if (stale()) return;
      const parsed = parseAppError(e);
      if (parsed.kind === "repo_path_missing") {
        setRepoMissing(true);
        setStatus(null);
      } else if (String(e).includes("dubious ownership")) {
        // git refuses ALL operations on a repo owned by another uid
        // (external drive, shared folder, sudo checkout). MainPane
        // renders a trust card with the one-click safe.directory fix.
        setRepoUntrusted(true);
        setStatus(null);
      } else {
        setError(String(e));
      }
    }
  }, [activeRepoPath]);

  // Detect the typed `repo_path_missing` error coming back from any of the
  // path-touching list_* commands. Returns true when handled (caller should
  // swallow); false otherwise so caller can surface the error normally.
  const handleMaybeRepoMissing = useCallback((e: unknown): boolean => {
    const parsed = parseAppError(e);
    if (parsed.kind === "repo_path_missing") {
      setRepoMissing(true);
      return true;
    }
    return false;
  }, []);

  const refreshCommits = useCallback(async () => {
    if (activeRepoPathRef.current !== activeRepoPath) return;
    const gen = ++commitsGenRef.current;
    if (!activeRepoPath) {
      setCommits([]);
      setSelectedSha(null);
      // The read this one superseded will not clear the flag itself.
      setLoadingCommits(false);
      return;
    }
    setLoadingCommits(true);
    try {
      const [list, total] = await Promise.all([
        api.listCommits(activeRepoPath, "HEAD", commitLimitRef.current),
        api.countCommits(activeRepoPath, "HEAD"),
      ]);
      if (commitsGenRef.current !== gen) return;
      setCommits(list);
      setTotalCommits(total);
      setCommitsError(null);
      const pending = pendingViewRef.current;
      if (pending?.path === activeRepoPath && !pending.commitsDone) {
        pending.commitsDone = true;
        const loaded = (sha: string | null) =>
          !!sha && list.some((c) => c.sha === sha);
        // Only what is still in the loaded page comes back. Paging resets, so a
        // commit past page one is lost, and a range is all or nothing.
        const range =
          pending.range && loaded(pending.range.from) && loaded(pending.range.to)
            ? pending.range
            : null;
        const sha = range ? range.to : loaded(pending.sha) ? pending.sha : null;
        setSelectedRange(range);
        setSelectedSha(sha ?? list[0]?.sha ?? null);
        // The saved file belongs to the saved selection, not to a stand-in.
        if (!sha || (pending.range && !range)) pending.fileDone = true;
      } else {
        setSelectedSha((prev) =>
          prev && list.some((c) => c.sha === prev)
            ? prev
            : list[0]?.sha ?? null
        );
      }
    } catch (e) {
      if (commitsGenRef.current !== gen) return;
      if (!handleMaybeRepoMissing(e)) setCommitsError(String(e));
      setCommits([]);
      setTotalCommits(0);
      setSelectedSha(null);
      setSelectedRange(null);
    } finally {
      if (commitsGenRef.current === gen) setLoadingCommits(false);
    }
  }, [activeRepoPath, handleMaybeRepoMissing]);

  // Grow the loaded window by one page. Uses its own loading flag so the
  // existing list stays on screen (no full-list "Loading commits…" flash).
  const loadMoreCommits = useCallback(async () => {
    if (!activeRepoPath || loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    const gen = commitsGenRef.current;
    const next = commitLimitRef.current + COMMIT_PAGE;
    setLoadingMoreCommits(true);
    try {
      const list = await api.listCommits(activeRepoPath, "HEAD", next);
      if (commitsGenRef.current !== gen) return;
      commitLimitRef.current = next;
      setCommits(list);
    } catch (e) {
      if (commitsGenRef.current !== gen) return;
      // A toast, not `commitsError`: the rows already loaded are still good.
      if (!handleMaybeRepoMissing(e)) {
        showError(`Couldn't load more commits: ${appErrorMessage(e)}`);
      }
    } finally {
      setLoadingMoreCommits(false);
      loadingMoreRef.current = false;
    }
  }, [activeRepoPath, handleMaybeRepoMissing, showError]);

  const refreshChanges = useCallback(async () => {
    if (activeRepoPathRef.current !== activeRepoPath) return;
    const gen = ++changesGenRef.current;
    const stale = () =>
      changesGenRef.current !== gen ||
      activeRepoPathRef.current !== activeRepoPath;
    if (!activeRepoPath) {
      setChanges([]);
      setLoadingChanges(false);
      return;
    }
    setLoadingChanges(true);
    try {
      const list = await api.listWorkingChanges(activeRepoPath);
      if (stale()) return;
      setChanges(list);
      setError(null);
      const pending = pendingViewRef.current;
      if (pending?.path === activeRepoPath && !pending.changesDone) {
        pending.changesDone = true;
        const found = list.find((c) => c.path === pending.changePath);
        if (found) setSelectedChange(found);
      }
    } catch (e) {
      if (stale()) return;
      if (!handleMaybeRepoMissing(e)) setError(String(e));
      setChanges([]);
    } finally {
      if (!stale()) setLoadingChanges(false);
    }
  }, [activeRepoPath, handleMaybeRepoMissing]);

  const refreshBranches = useCallback(async () => {
    if (activeRepoPathRef.current !== activeRepoPath) return;
    const gen = ++branchesGenRef.current;
    const stale = () =>
      branchesGenRef.current !== gen ||
      activeRepoPathRef.current !== activeRepoPath;
    if (!activeRepoPath) {
      setBranches([]);
      setLoadingBranches(false);
      return;
    }
    setLoadingBranches(true);
    try {
      const list = await api.listBranches(activeRepoPath);
      if (stale()) return;
      setBranches(list);
      setError(null);
    } catch (e) {
      if (stale()) return;
      if (!handleMaybeRepoMissing(e)) setError(String(e));
      setBranches([]);
    } finally {
      if (!stale()) setLoadingBranches(false);
    }
  }, [activeRepoPath, handleMaybeRepoMissing]);

  const refreshStashes = useCallback(async () => {
    if (activeRepoPathRef.current !== activeRepoPath) return;
    const gen = ++stashesGenRef.current;
    const stale = () =>
      stashesGenRef.current !== gen ||
      activeRepoPathRef.current !== activeRepoPath;
    if (!activeRepoPath) {
      setStashes([]);
      setLoadingStashes(false);
      return;
    }
    setLoadingStashes(true);
    try {
      const list = await api.listStashes(activeRepoPath);
      if (stale()) return;
      setStashes(list);
    } catch (e) {
      if (stale()) return;
      setError(String(e));
      setStashes([]);
    } finally {
      if (!stale()) setLoadingStashes(false);
    }
  }, [activeRepoPath]);

  const refreshRemotes = useCallback(async () => {
    if (activeRepoPathRef.current !== activeRepoPath) return;
    const gen = ++remotesGenRef.current;
    const stale = () =>
      remotesGenRef.current !== gen ||
      activeRepoPathRef.current !== activeRepoPath;
    if (!activeRepoPath) {
      setHasRemote(null);
      return;
    }
    try {
      const rs = await api.listRemotes(activeRepoPath);
      if (stale()) return;
      setHasRemote(rs.length > 0);
    } catch {
      if (stale()) return;
      // Treat lookup failures as "unknown" — the toolbar falls back to the
      // existing push path so we never block on a transient list-remotes blip.
      setHasRemote(null);
    }
  }, [activeRepoPath]);

  const refreshAll = useCallback(async () => {
    await Promise.all([
      refreshStatus(),
      refreshCommits(),
      refreshChanges(),
      refreshBranches(),
      refreshStashes(),
      refreshRemotes(),
    ]);
  }, [
    refreshStatus,
    refreshCommits,
    refreshChanges,
    refreshBranches,
    refreshStashes,
    refreshRemotes,
  ]);

  // Refresh on window focus — mirrors GitHub Desktop, which uses focus
  // events instead of an FS watcher to pick up external edits.
  //
  // Debounced (last-wins, 500ms) so a burst of focus events — typical
  // when a transient child window steals and returns focus, or when
  // Alt+Tabbing through windows in rapid succession — coalesces into a
  // single refreshAll. Without this, Windows users hit a self-feeding
  // loop where each spawned subprocess briefly stole focus, returning
  // focus fired refreshAll, refreshAll spawned five more subprocesses,
  // each stealing focus again. CREATE_NO_WINDOW on the Rust side
  // removed the trigger; this is the belt-and-suspenders.
  // The listener registers ONCE and reads the current refreshAll through a
  // ref — depending on refreshAll directly tore the listener down and back
  // up on every repo switch (refreshAll's identity follows activeRepoPath),
  // and a focus event landing in that gap was silently dropped.
  const focusRefreshRef = useRef(refreshAll);
  useEffect(() => {
    focusRefreshRef.current = refreshAll;
  }, [refreshAll]);
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    let timer: number | null = null;
    const win = getCurrentWebviewWindow();
    win
      .onFocusChanged(({ payload: focused }) => {
        if (!focused) {
          if (timer !== null) {
            window.clearTimeout(timer);
            timer = null;
          }
          return;
        }
        if (timer !== null) window.clearTimeout(timer);
        timer = window.setTimeout(() => {
          timer = null;
          void focusRefreshRef.current();
        }, 500);
      })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      });
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
      unlisten?.();
    };
  }, []);

  // Background auto-fetch every 10 minutes. Silent: does not touch networkOp
  // (so the toolbar's PushPullButton doesn't flicker) and swallows errors
  // (no alert popups for network/auth blips while idle). Drives the
  // arrow-down "behind upstream" state — without this, `behind` is only
  // refreshed after a manual fetch.
  const networkOpRef = useRef<NetworkOp>(null);
  const autoFetchInFlight = useRef(false);
  // Counts finished background fetches, for what else wants to re-read after one.
  const [autoFetchTick, setAutoFetchTick] = useState(0);
  useEffect(() => {
    networkOpRef.current = networkOp;
  }, [networkOp]);
  useEffect(() => {
    if (!activeRepoPath) return;
    const path = activeRepoPath;
    const tick = async () => {
      if (autoFetchInFlight.current || networkOpRef.current !== null) return;
      autoFetchInFlight.current = true;
      try {
        await api.fetch(path, null, true);
        await refreshAll();
        setAutoFetchTick((t) => t + 1);
      } catch {
        // swallow — auto-fetch must not interrupt UX
      } finally {
        autoFetchInFlight.current = false;
      }
    };
    const id = setInterval(tick, 10 * 60 * 1000);
    return () => clearInterval(id);
  }, [activeRepoPath, refreshAll]);

  const [networkError, setNetworkError] = useState<NetworkErrorState | null>(
    null
  );
  const [upstreamGone, setUpstreamGone] = useState<{
    path: string;
    branch: string;
  } | null>(null);
  const [pullChooser, setPullChooser] = useState<{
    path: string;
    ahead: number;
    behind: number;
  } | null>(null);
  const [queuedPullPath, setQueuedPullPath] = useState<string | null>(null);
  // Bumped on every reconcile start, on dismiss, and on a fresh push. A verify
  // resolving with a stale generation is ignored, so a slow ls-remote can't
  // repaint the banner after the user clicked Retry or dismissed.
  const verifyGenRef = useRef(0);
  // Set by cancelChunkedPush; checked between chunks so the loop stops cleanly.
  const cancelChunkRef = useRef(false);
  const dismissNetworkError = useCallback(() => {
    verifyGenRef.current++;
    setNetworkError(null);
  }, []);

  const handleNetworkError = (
    op: "fetch" | "pull" | "push",
    e: unknown,
    force = false
  ) => {
    const parsed = parseAppError(e);
    if (parsed.kind === "git_auth") {
      setNetworkError({ op, authFailure: parsed, message: parsed.raw, force });
    } else if (parsed.kind === "repo_path_missing") {
      // The path went missing mid-op (rare — only if the user deleted the
      // folder between status check and click). Drive the same banner the
      // status check would have surfaced and skip the network-error toast.
      setRepoMissing(true);
    } else if (parsed.kind === "api_auth" || parsed.kind === "oauth_invalid_grant") {
      // Not expected from a git transport op (those emit `git_auth`), but keep
      // the message readable if a provider REST / token-refresh error lands here.
      setNetworkError({ op, authFailure: null, message: parsed.raw });
    } else {
      setNetworkError({ op, authFailure: null, message: appErrorMessage(e) });
    }
  };

  // Post-error push reconciliation. After a non-auth push failure the pack may
  // have actually landed (the proxy's HTTP *reply* timed out — e.g. a 504),
  // so before declaring failure we compare origin's ref to local HEAD and
  // report the observed state. Success = exact SHA equality only.
  const reconcilePush = useCallback(
    async (
      repoPath: string,
      branch: string,
      wasUpstreamPush: boolean,
      rawMessage: string,
      /** Where the push was sent, read before it started. `null`: couldn't tell. */
      destination: string | null,
      force = false
    ) => {
      const gen = ++verifyGenRef.current;
      const hint: "rpc_timeout" | undefined = isTransportFailure(rawMessage)
        ? "rpc_timeout"
        : undefined;
      const base = {
        op: "push" as const,
        authFailure: null,
        message: rawMessage,
        branch,
        hint,
        force,
      };
      setNetworkError({ ...base, state: "verifying" });
      try {
        // Origin's SHA says nothing about a push that went elsewhere: it could report
        // success for a fork that never got the commits.
        if (destination !== "origin") {
          setNetworkError({
            ...base,
            hint: undefined,
            state: "indeterminate",
            otherPushRemote: destination ?? "the push remote",
          });
          return;
        }
        // origin's transport shape: is it HTTPS (gates the SSH tip), and does
        // it fan out to mirror push URLs the verify can't speak for?
        let isHttps = false;
        let multiPush = false;
        let sshUrl: string | undefined;
        try {
          const origin = (await api.listRemotes(repoPath)).find(
            (r) => r.name === "origin"
          );
          if (origin) {
            const fetchUrl = origin.fetch_url ?? "";
            isHttps = /^https?:\/\//i.test(fetchUrl);
            multiPush =
              origin.push_urls.length > 0 &&
              origin.push_urls.some((u) => u !== fetchUrl);
            sshUrl = deriveSshUrl(fetchUrl) ?? undefined;
          }
        } catch {
          // best-effort — leave defaults
        }
        // Bundle the transport shape spread into every terminal state below.
        const shape = { isHttps, multiPush, sshUrl };

        const [local, remote] = await Promise.all([
          api.currentHeadSha(repoPath),
          // Fully-qualified ref: a bare name can match a same-named tag and
          // make the first-line SHA parse compare against the wrong object.
          api.lsRemoteSha(repoPath, "origin", "refs/heads/" + branch),
        ]);
        if (gen !== verifyGenRef.current) return; // superseded

        // Mirror fan-out: ls-remote reads origin's fetch URL, which may not be
        // any of the push URLs. Can't claim success/failure for the real
        // targets — fall to indeterminate regardless of the SHA.
        if (multiPush) {
          setNetworkError({ ...base, state: "indeterminate", ...shape });
          return;
        }

        if (local && remote && remote === local) {
          // The ref now matches local HEAD — the push landed; only the reply
          // timed out. Record tracking locally for a first-publish by
          // re-running push -u (a wire no-op now the pack is there).
          if (wasUpstreamPush) {
            try {
              await api.push(repoPath, "origin", branch, false, true, true);
            } catch {
              // best-effort; the next successful push/fetch also sets tracking
            }
          }
          if (gen !== verifyGenRef.current) return;
          setNetworkError({ ...base, state: "succeeded", ...shape });
          await refreshAll();
        } else if (remote != null && remote !== local) {
          setNetworkError({ ...base, state: "failed", ...shape });
        } else {
          // remote === null (fresh ref absent, or unreachable) or local empty.
          setNetworkError({ ...base, state: "indeterminate", ...shape });
        }
      } catch {
        if (gen !== verifyGenRef.current) return;
        setNetworkError({ ...base, state: "indeterminate" });
      }
    },
    [refreshAll]
  );

  const doFetch = useCallback(async () => {
    if (!activeRepoPath || networkOp !== null) return;
    setNetworkOp("fetch");
    setNetworkError(null);
    try {
      await api.fetch(activeRepoPath, null);
    } catch (e) {
      handleNetworkError("fetch", e);
    } finally {
      setNetworkOp(null);
      await refreshAll();
    }
  }, [activeRepoPath, networkOp, refreshAll]);

  const doPull = useCallback(
    async (strategy?: "merge" | "rebase" | "ff-only") => {
      if (!activeRepoPath || networkOp !== null) return;
      setNetworkOp("pull");
      setNetworkError(null);
      try {
        await api.pull(activeRepoPath, strategy);
      } catch (e) {
        const path = activeRepoPath;
        const parsed = parseAppError(e);
        // A pull stopped on a conflict is a pause: ConflictOperationBanner has the
        // next step, and a "failed" banner beside it would say the opposite.
        const fresh =
          parsed.kind === "git_auth"
            ? null
            : await api.getRepoStatus(path).catch(() => null);
        if (activeRepoPathRef.current !== path) return;
        if (fresh?.operation) {
          // nothing to report
        } else if (isUpstreamGoneError(appErrorMessage(e)) && fresh?.current_branch) {
          setUpstreamGone({ path, branch: fresh.current_branch });
        } else if (!strategy && fresh && isDivergedPullError(appErrorMessage(e))) {
          setPullChooser({ path, ahead: fresh.ahead, behind: fresh.behind });
        } else {
          handleNetworkError("pull", e);
        }
      } finally {
        setNetworkOp(null);
        await refreshAll();
      }
    },
    [activeRepoPath, networkOp, refreshAll]
  );

  const requestPull = useCallback(async () => {
    const path = activeRepoPath;
    if (!path || networkOp !== null) return;
    setNetworkOp("fetch");
    setNetworkError(null);
    // Cached counts can't see commits the remote gained since the last fetch.
    // A failed fetch isn't reported here: the pull below hits the same problem
    // and owns the error.
    await api.fetch(path, null).catch(() => undefined);
    const fresh = await api.getRepoStatus(path).catch(() => null);
    setNetworkOp(null);
    if (activeRepoPathRef.current !== path) return;
    const s = fresh ?? status;
    if (s && s.ahead > 0 && s.behind > 0) {
      await refreshAll();
      if (activeRepoPathRef.current !== path) return;
      setPullChooser({ path, ahead: s.ahead, behind: s.behind });
      return;
    }
    await doPull();
  }, [activeRepoPath, networkOp, status, refreshAll, doPull]);

  const closePullChooser = useCallback(() => setPullChooser(null), []);
  const closeUpstreamGone = useCallback(() => setUpstreamGone(null), []);

  const updateFromDefault = useCallback(async (): Promise<string | null> => {
    const path = activeRepoPath;
    if (!path || networkOp !== null) return null;
    setNetworkOp("fetch");
    setNetworkError(null);
    try {
      return await api.updateFromDefaultBranch(path);
    } catch (e) {
      handleNetworkError("fetch", e);
      return null;
    } finally {
      setNetworkOp(null);
      await refreshAll();
    }
  }, [activeRepoPath, networkOp, refreshAll]);

  // Set together with the switch to `path`. Anything else means the user went
  // somewhere else first, so the request lapses.
  useEffect(() => {
    if (!queuedPullPath) return;
    if (activeRepoPath !== queuedPullPath) {
      setQueuedPullPath(null);
      return;
    }
    if (networkOp !== null) return;
    setQueuedPullPath(null);
    void requestPull();
  }, [queuedPullPath, activeRepoPath, networkOp, requestPull]);

  // "Repository not found" is an answer from the server, so there is nothing to
  // reconcile. Returns whether the failure has been dealt with: the banner is up,
  // or the user left this repository during the lookup and it no longer applies.
  const reportMissingRemote = useCallback(
    async (
      repoPath: string,
      branch: string,
      explicitOrigin: boolean,
      raw: string
    ): Promise<boolean> => {
      if (!isRemoteRepoMissing(raw)) return false;
      const target = await api
        .resolveMissingRemote(repoPath, branch, explicitOrigin)
        .catch(() => null);
      // This banner's actions act on whichever repository is active.
      if (activeRepoPathRef.current !== repoPath) return true;
      if (!target) return false;
      verifyGenRef.current++;
      setNetworkError({
        op: "push",
        authFailure: null,
        message: raw,
        branch,
        remoteMissing: target,
      });
      return true;
    },
    []
  );

  // The actual push, with post-error reconciliation. Split out from `doPush`
  // so the pre-push identity guard (and internal retries like the SSH switch)
  // can run it without re-triggering the guard.
  const runPush = useCallback(async () => {
    if (!activeRepoPath || networkOp !== null) return;
    // Claim the busy flag BEFORE the awaited status read below. `networkOp`
    // is read from this closure, so any await between the guard above and
    // the flag lets a second click through — and the Push button stays
    // enabled for the whole round trip.
    verifyGenRef.current++; // a fresh push supersedes any in-flight verify
    setNetworkOp("push");
    setNetworkError(null);
    // Re-read status rather than trusting the state variable. The focus
    // refresh is debounced (500ms), so between an out-of-band branch switch
    // and that refresh landing, `status` still names the branch we were on —
    // and the publish path below pushes that name explicitly with -u, so a
    // stale read publishes the wrong ref. Best-effort: a non-fatal failure
    // falls back to the last known status rather than blocking the push.
    let s = status;
    try {
      s = await api.getRepoStatus(activeRepoPath);
      if (activeRepoPathRef.current === activeRepoPath) setStatus(s);
    } catch (e) {
      if (activeRepoPathRef.current === activeRepoPath && handleMaybeRepoMissing(e)) {
        setNetworkOp(null);
        return;
      }
    }
    const branch = s?.current_branch ?? null;
    const wasUpstreamPush = !s?.upstream;
    // Read now: config can change before a failure comes back. A first publish names
    // origin outright; anything else goes where a bare push goes.
    const destination = wasUpstreamPush
      ? "origin"
      : await api.pushRemoteName(activeRepoPath).catch(() => null);
    try {
      if (!branch) {
        throw new Error("No branch checked out (detached HEAD)");
      }
      // doPush always pushes the normal path (never force-with-lease) — that
      // is what makes post-error reconciliation safe. Lease pushes
      // (revert/rewrite, Titlebar force-push) go through other call sites and
      // must never be reconciled.
      // Spent here whether or not the push succeeds: a run-once is one attempt.
      const once = takeHooksOnce(activeRepoPath, "push");
      if (wasUpstreamPush) {
        await api.push(activeRepoPath, "origin", branch, false, true, true, once);
      } else {
        await api.push(activeRepoPath, null, null, false, false, true, once);
      }
    } catch (e) {
      // The banner is shared, so a late answer must not land on another repository.
      if (activeRepoPathRef.current !== activeRepoPath) return;
      const parsed = parseAppError(e);
      // Checked ahead of the auth branch: the backend files Forgejo's "does not
      // exist or you do not have access" as a credentials failure.
      const raw = parsed.kind === "git_auth" ? parsed.raw : appErrorMessage(e);
      if (
        branch &&
        (await reportMissingRemote(activeRepoPath, branch, wasUpstreamPush, raw))
      ) {
        return;
      }
      if (activeRepoPathRef.current !== activeRepoPath) return;
      const rejection =
        parsed.kind === "git_auth" ? null : classifyPushRejection(raw);
      if (branch && rejection) {
        verifyGenRef.current++;
        // So the banner's Pull and the toolbar's counts see what was refused.
        if (rejection.kind === "non_fast_forward") {
          await api.fetch(activeRepoPath, null).catch(() => undefined);
          if (activeRepoPathRef.current !== activeRepoPath) return;
        }
        setNetworkError({
          op: "push",
          authFailure: null,
          message: raw,
          branch,
          pushRejection: rejection,
        });
        return;
      }
      // Auth / repo-missing keep their dedicated banners. Any other (non-auth)
      // push failure gets reconciled before we declare it a failure.
      if (
        branch &&
        parsed.kind !== "git_auth" &&
        parsed.kind !== "repo_path_missing" &&
        parsed.kind !== "api_auth" &&
        parsed.kind !== "oauth_invalid_grant"
      ) {
        await reconcilePush(activeRepoPath, branch, wasUpstreamPush, appErrorMessage(e), destination);
      } else {
        handleNetworkError("push", e);
      }
    } finally {
      setNetworkOp(null);
      await refreshAll();
    }
  }, [
    activeRepoPath,
    networkOp,
    refreshAll,
    status,
    reconcilePush,
    reportMissingRemote,
    handleMaybeRepoMissing,
  ]);

  const [pushIdentityWarning, setPushIdentityWarning] =
    useState<EffectiveIdentity | null>(null);

  const doPush = useCallback(async () => {
    if (!activeRepoPath || networkOp !== null) return;
    // Pre-push identity guard: resolve the identity that will actually
    // authenticate to origin and, if its host can't match the remote's host
    // (e.g. a Forgejo token vs a github.com remote), surface a confirm instead
    // of pushing blind into an auth failure. Best-effort — never block a push
    // on the guard itself failing.
    try {
      const eff = await api.resolveEffectiveIdentity(activeRepoPath, "origin");
      if (eff.host_mismatch) {
        setPushIdentityWarning(eff);
        return;
      }
    } catch {
      // ignore — fall through to the normal push
    }
    await runPush();
  }, [activeRepoPath, networkOp, runPush]);

  const dismissPushIdentityWarning = useCallback(() => {
    setPushIdentityWarning(null);
  }, []);

  const proceedPendingPush = useCallback(async () => {
    setPushIdentityWarning(null);
    await runPush();
  }, [runPush]);

  const doForcePush = useCallback(async () => {
    if (!activeRepoPath || networkOp !== null) return;
    // Busy flag first — see runPush. A lease push is the last operation that
    // should be allowed to run twice concurrently.
    verifyGenRef.current++; // a fresh push supersedes any in-flight verify
    setNetworkOp("push");
    setNetworkError(null);
    // Same freshness rule as runPush: a lease push is the last place we want
    // to act on a branch name that changed under us.
    let forceStatus = status;
    try {
      forceStatus = await api.getRepoStatus(activeRepoPath);
      if (activeRepoPathRef.current === activeRepoPath) setStatus(forceStatus);
    } catch (e) {
      if (activeRepoPathRef.current === activeRepoPath && handleMaybeRepoMissing(e)) {
        setNetworkOp(null);
        return;
      }
    }
    const branch = forceStatus?.current_branch ?? null;
    const destination = await api.pushRemoteName(activeRepoPath).catch(() => null);
    try {
      if (!branch) throw new Error("No branch checked out (detached HEAD)");
      // --force-with-lease: overwrite the diverged remote branch, but abort if
      // the remote moved since we last saw it.
      await api.push(activeRepoPath, null, null, true, false);
    } catch (e) {
      if (activeRepoPathRef.current !== activeRepoPath) return;
      const parsed = parseAppError(e);
      // A stale lease must keep its own message, so no Pull offer here: a force
      // push that's non-fast-forward means the lease failed.
      const raw = parsed.kind === "git_auth" ? parsed.raw : appErrorMessage(e);
      if (branch && (await reportMissingRemote(activeRepoPath, branch, false, raw))) {
        return;
      }
      if (activeRepoPathRef.current !== activeRepoPath) return;
      const rejection =
        parsed.kind === "git_auth" ? null : classifyPushRejection(raw);
      if (branch && rejection && rejection.kind !== "non_fast_forward") {
        verifyGenRef.current++;
        setNetworkError({
          op: "push",
          authFailure: null,
          message: raw,
          branch,
          force: true,
          pushRejection: rejection,
        });
        return;
      }
      // Auth / repo-missing keep their dedicated banners. A transport failure
      // (e.g. the 504 on a big rewrite) routes into the recovery banner marked
      // `force`, so the chunked-push action force-chunks it.
      if (
        branch &&
        parsed.kind !== "git_auth" &&
        parsed.kind !== "repo_path_missing" &&
        parsed.kind !== "api_auth" &&
        parsed.kind !== "oauth_invalid_grant"
      ) {
        await reconcilePush(activeRepoPath, branch, false, appErrorMessage(e), destination, true);
      } else {
        handleNetworkError("push", e, true);
      }
    } finally {
      setNetworkOp(null);
      await refreshAll();
    }
  }, [
    activeRepoPath,
    networkOp,
    refreshAll,
    status,
    reconcilePush,
    reportMissingRemote,
    handleMaybeRepoMissing,
  ]);

  const verifyPush = useCallback(async () => {
    if (!activeRepoPath || networkOp !== null) return;
    const ne = networkError;
    if (!ne || ne.op !== "push" || !ne.branch) return;
    setNetworkOp("push");
    try {
      // Re-derive upstream so a confirmed-succeeded first-publish still records
      // tracking on a manual re-check.
      // The button only shows for a push to origin (`otherPushRemote` hides it).
      await reconcilePush(activeRepoPath, ne.branch, !status?.upstream, ne.message, "origin");
    } finally {
      setNetworkOp(null);
    }
  }, [activeRepoPath, networkOp, networkError, status, reconcilePush]);

  const switchToSshAndRetry = useCallback(async () => {
    if (!activeRepoPath || networkOp !== null) return;
    const ne = networkError;
    if (!ne || ne.op !== "push" || !ne.branch) return;
    const branch = ne.branch;
    let switched = false;
    verifyGenRef.current++; // supersede any in-flight verify
    setNetworkOp("push");
    try {
      // Re-derive the SSH URL from origin's current fetch URL (don't trust a
      // stale stored value if the user edited the remote meanwhile).
      const origin = (await api.listRemotes(activeRepoPath)).find(
        (r) => r.name === "origin"
      );
      const sshUrl = deriveSshUrl(origin?.fetch_url);
      if (!sshUrl) {
        setNetworkError({
          ...ne,
          message:
            "Couldn't derive an SSH URL for origin — switch it manually in Repository Settings → Remote.",
        });
        return;
      }
      // Preflight: prove SSH transport + auth work BEFORE mutating origin, so a
      // missing key / wrong port never strands the user on a broken remote.
      try {
        await api.lsRemoteUrl(activeRepoPath, sshUrl, "refs/heads/" + branch);
      } catch (e) {
        setNetworkError({
          ...ne,
          state: "indeterminate",
          message: `Couldn't reach origin over SSH (${sshUrl}). If your server uses a custom SSH port, set the SSH URL manually in Repository Settings → Remote.\n\n${appErrorMessage(e)}`,
        });
        return;
      }
      // Reachable — switch origin to SSH (persistent; the permanent fix).
      await api.setRemoteFetchUrl(activeRepoPath, "origin", sshUrl);
      switched = true;
    } finally {
      setNetworkOp(null);
    }
    // Retry over the now-SSH remote. Preserve force for a rewrite; otherwise the
    // normal reconciled path (runPush, not doPush, so the identity guard doesn't
    // re-fire — this path is about transport, not identity).
    if (switched) await (ne.force ? doForcePush() : runPush());
  }, [activeRepoPath, networkOp, networkError, runPush, doForcePush]);

  const doChunkedPush = useCallback(async () => {
    if (!activeRepoPath || networkOp !== null) return;
    const ne = networkError;
    if (!ne || ne.op !== "push" || !ne.branch) return;
    const branch = ne.branch;
    const repoPath = activeRepoPath;
    cancelChunkRef.current = false;
    verifyGenRef.current++; // supersede any in-flight verify
    setNetworkOp("push");
    const force = ne.force ?? false;
    const base = {
      op: "push" as const,
      authFailure: null,
      message: ne.message,
      branch,
      hint: ne.hint,
      isHttps: ne.isHttps,
      sshUrl: ne.sshUrl,
      force,
    };
    try {
      // Determine the pending range. First publish (no remote ref) → all of
      // HEAD; existing branch → remoteSha..HEAD. A normal chunked push is
      // fast-forward only; in force mode we accept a diverged remote and force
      // just the first chunk (below) to move the ref onto the new history.
      const remoteSha = await api.lsRemoteSha(
        repoPath,
        "origin",
        "refs/heads/" + branch
      );
      // Lease for the first forced chunk (force mode + an existing remote tip).
      const firstChunkLease =
        force && remoteSha ? `refs/heads/${branch}:${remoteSha}` : null;
      let range = "HEAD";
      if (remoteSha) {
        if (!force) {
          const ff = await api.isAncestor(repoPath, remoteSha, "HEAD");
          if (!ff) {
            setNetworkError({
              ...base,
              state: "failed",
              message:
                "Local branch has diverged from origin — a normal chunked push is fast-forward only. Use a force push to overwrite the remote.",
            });
            return;
          }
        }
        // `remoteSha..HEAD` lists HEAD-side commits even when diverged (force).
        range = remoteSha + "..HEAD";
      }

      const pending = await api.revListPending(repoPath, range);
      const total = pending.length;
      if (total === 0) {
        // Nothing to push — the remote already matches.
        setNetworkError({ ...base, state: "succeeded" });
        await refreshAll();
        return;
      }

      let idx = 0; // index of the next unpushed commit in `pending`
      let chunkSize = Math.min(total, 32);
      setNetworkError({ ...base, state: "chunking", chunk: { done: 0, total } });

      while (idx < total) {
        if (cancelChunkRef.current) {
          setNetworkError({
            ...base,
            state: "indeterminate",
            message: `Chunked push cancelled after ${idx}/${total} commits. origin/${branch} is at the last pushed chunk; retry to resume.`,
          });
          return;
        }
        const boundaryIdx = Math.min(idx + chunkSize - 1, total - 1);
        const boundary = pending[boundaryIdx];
        // Force only the first chunk (idx 0): it moves the ref off the diverged
        // tip. Once it lands, later chunks fast-forward the new tip (lease null).
        // On a halving retry idx is still 0, so the lease (vs the unchanged
        // remoteSha) still holds.
        const lease = idx === 0 ? firstChunkLease : null;
        try {
          await api.pushRefspec(
            repoPath,
            "origin",
            `${boundary}:refs/heads/${branch}`,
            lease
          );
          idx = boundaryIdx + 1;
          setNetworkError({ ...base, state: "chunking", chunk: { done: idx, total } });
        } catch (e) {
          const msg = appErrorMessage(e);
          if (!isTransportFailure(msg)) {
            // Real rejection (non-fast-forward race, hook, protection) — stop.
            setNetworkError({ ...base, state: "failed", message: msg });
            return;
          }
          // Transport failure: the chunk may have landed before the reply
          // timed out. Re-check the remote before halving.
          let landed = false;
          try {
            const now = await api.lsRemoteSha(
              repoPath,
              "origin",
              "refs/heads/" + branch
            );
            if (now) {
              // Remote reached/passed this boundary? (a commit is its own
              // ancestor, so this also covers now === boundary.)
              if (await api.isAncestor(repoPath, boundary, now)) {
                idx = boundaryIdx + 1;
                landed = true;
              }
            }
          } catch {
            // ls-remote unreachable — can't confirm; fall through to halve.
          }
          if (landed) {
            setNetworkError({ ...base, state: "chunking", chunk: { done: idx, total } });
            continue;
          }
          if (chunkSize === 1) {
            // Halving has bottomed out on a single commit that still won't go.
            setNetworkError({
              ...base,
              state: "failed",
              message:
                "This commit is too large to push under the server's time limit, even on its own — chunking can't split a single commit. Use Switch to SSH (no proxy timeout) or move large files to Git LFS.",
            });
            return;
          }
          chunkSize = Math.max(1, Math.floor(chunkSize / 2));
        }
      }

      // All chunks landed. Record upstream tracking (refspec pushes don't):
      // a wire no-op now that the ref matches.
      try {
        await api.push(repoPath, "origin", branch, false, true, true);
      } catch {
        // best-effort; the next push/fetch also sets tracking
      }
      setNetworkError({ ...base, state: "succeeded" });
      await refreshAll();
    } catch (e) {
      // Setup failure (ls-remote/rev-list/ancestor) — can't safely chunk.
      setNetworkError({
        ...base,
        state: "indeterminate",
        message: `Couldn't start chunked push: ${appErrorMessage(e)}`,
      });
    } finally {
      setNetworkOp(null);
    }
  }, [activeRepoPath, networkOp, networkError, refreshAll]);

  const cancelChunkedPush = useCallback(() => {
    cancelChunkRef.current = true;
  }, []);

  // Conflict-paused operations (merge / cherry-pick / revert / pull). `status.
  // operation` is derived from .git on every refresh, so these reflect the real
  // on-disk state (and survive an app restart mid-merge).
  const continueOperation = useCallback(async () => {
    const op = status?.operation;
    if (!activeRepoPath || !op) return;
    await api.continueOperation(activeRepoPath, op.kind);
    await refreshAll();
  }, [activeRepoPath, status, refreshAll]);

  const [pendingRewrite, setPendingRewrite] = useState<PendingRewrite | null>(
    null
  );

  // A rewrite is remembered for one repository. Switching away leaves the
  // pause behind, and offering to reset *this* branch to a sha from another
  // one would be actively dangerous.
  useEffect(() => {
    setPendingRewrite(null);
  }, [activeRepoPath]);

  const skipOperation = useCallback(async () => {
    const op = status?.operation;
    if (!activeRepoPath || !op) return;
    await api.skipOperation(activeRepoPath, op.kind);
    await refreshAll();
  }, [activeRepoPath, status, refreshAll]);

  const abortOperation = useCallback(async (): Promise<string | null> => {
    const op = status?.operation;
    if (!activeRepoPath || !op) return null;
    const note = await api.abortOperation(activeRepoPath, op.kind);
    // The abort put the branch back itself, so there is nothing left to undo
    // and offering it would be a second, confusing rollback.
    setPendingRewrite(null);
    await refreshAll();
    return note;
  }, [activeRepoPath, status, refreshAll]);

  // Surface the conflict UI when an operation pauses: jump to the Changes tab so
  // the Conflicts section is visible. Fires on the transition into an op.
  const prevOpKindRef = useRef<string | null>(null);
  useEffect(() => {
    const kind = status?.operation?.kind ?? null;
    if (kind && prevOpKindRef.current !== kind) {
      setTab("changes");
    }
    prevOpKindRef.current = kind;
  }, [status?.operation?.kind]);

  // Clear the banner when the active repo changes so it doesn't follow the user.
  useEffect(() => {
    setNetworkError(null);
    setPushIdentityWarning(null);
  }, [activeRepoPath]);

  // Save the view of the repository being left. A cleanup of its own, ahead of
  // the reset below: that effect's deps include the refresh callbacks, so it
  // isn't a clean signal that the repository changed. The ref is written during
  // render, and in the render that changes the repository these are still the
  // old repository's values, because only the reset below clears them.
  const liveViewRef = useRef<RepoView>({
    sha: null,
    range: null,
    filePath: null,
    changePath: null,
    commitFilter: "",
    changesFilter: "",
  });
  liveViewRef.current = {
    sha: selectedSha,
    range: selectedRange,
    filePath: selectedFilePath,
    changePath: selectedChange?.path ?? null,
    commitFilter,
    changesFilter,
  };
  useEffect(() => {
    if (!activeRepoPath) return;
    const key = activeRepoPath;
    return () => {
      const live = liveViewRef.current;
      // Left before the reads came back: what was waiting to be restored is
      // still the view, not the blank state on screen.
      const p =
        pendingViewRef.current?.path === key ? pendingViewRef.current : null;
      repoViewRef.current[key] = {
        sha: p && !p.commitsDone ? p.sha : live.sha,
        range: p && !p.commitsDone ? p.range : live.range,
        filePath: p && !p.fileDone ? p.filePath : live.filePath,
        changePath: p && !p.changesDone ? p.changePath : live.changePath,
        commitFilter: live.commitFilter,
        changesFilter: live.changesFilter,
      };
    };
  }, [activeRepoPath]);

  // reset state on repo change
  useEffect(() => {
    const saved = activeRepoPath ? repoViewRef.current[activeRepoPath] : undefined;
    pendingViewRef.current =
      activeRepoPath && saved
        ? {
            ...saved,
            path: activeRepoPath,
            commitsDone: false,
            changesDone: false,
            fileDone: false,
          }
        : null;
    amendTargetRef.current = null;
    setStatus(null);
    commitLimitRef.current = COMMIT_PAGE;
    setCommits([]);
    setTotalCommits(0);
    setChanges([]);
    setBranches([]);
    setSelectedSha(null);
    // Never cleared here before, so a range appeared to follow the user between
    // repositories. Its shas are validated before it comes back.
    setSelectedRange(null);
    setSelectedDiff(null);
    setSelectedFilePath(null);
    setSelectedChange(null);
    setSelectedChangeDiff(null);
    setCommitFilter(saved?.commitFilter ?? "");
    setChangesFilter(saved?.changesFilter ?? "");
    setPullChooser(null);
    setRepoMissing(false);
    setRepoUntrusted(false);
    setHasRemote(null);
    setAmending(false);
    setError(null);
    setCommitsError(null);
    setDiffError(null);
    refreshStatus();
    refreshCommits();
    refreshChanges();
    refreshBranches();
    refreshRemotes();
  }, [
    activeRepoPath,
    refreshStatus,
    refreshCommits,
    refreshChanges,
    refreshBranches,
    refreshRemotes,
  ]);

  // Fetch diff for the selected change when it changes.
  useEffect(() => {
    if (!activeRepoPath || !selectedChange) {
      setSelectedChangeDiff(null);
      return;
    }
    let cancelled = false;
    setLoadingChangeDiff(true);
    const staged = selectedChange.kind === "staged";
    const isUntracked = selectedChange.kind === "untracked";
    api
      .getWorkingDiff(
        activeRepoPath,
        selectedChange.path,
        staged,
        isUntracked,
        hideWhitespace
      )
      .then((diff) => {
        if (cancelled) return;
        setSelectedChangeDiff(diff);
      })
      .catch((e) => {
        if (cancelled) return;
        setError(String(e));
        setSelectedChangeDiff(null);
      })
      .finally(() => {
        if (!cancelled) setLoadingChangeDiff(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeRepoPath, selectedChange, hideWhitespace]);

  // Drop the selected-change reference when the changes list refreshes and the
  // path is no longer present.
  useEffect(() => {
    if (!selectedChange) return;
    const stillThere = changes.find((c) => c.path === selectedChange.path);
    if (!stillThere) {
      setSelectedChange(null);
    } else if (stillThere.kind !== selectedChange.kind) {
      // Same path but kind changed (e.g., was staged, now unstaged). Refresh ref.
      setSelectedChange(stillThere);
    }
  }, [changes, selectedChange]);

  // Load the diff when the selected commit — or the selected range — changes.
  // A range takes precedence: it loads the combined `from^..to` diff.
  useEffect(() => {
    if (!activeRepoPath || (!selectedSha && !selectedRange)) {
      setSelectedDiff(null);
      setSelectedFilePath(null);
      return;
    }
    let cancelled = false;
    setDiffError(null);
    setLoadingDiff(true);
    const load = selectedRange
      ? api.getRangeDiff(
          activeRepoPath,
          selectedRange.from,
          selectedRange.to,
          hideWhitespace
        )
      : api.getCommitDiff(activeRepoPath, selectedSha!, hideWhitespace);
    load
      .then((diff) => {
        if (cancelled) return;
        setSelectedDiff(diff);
        const pending = pendingViewRef.current;
        let file = diff.files[0]?.path ?? null;
        if (
          pending?.path === activeRepoPath &&
          pending.commitsDone &&
          !pending.fileDone &&
          diffKey(pending.sha, pending.range) === diffKey(selectedSha, selectedRange)
        ) {
          pending.fileDone = true;
          const wanted = diff.files.find((f) => f.path === pending.filePath);
          if (wanted) file = wanted.path;
        }
        setSelectedFilePath(file);
      })
      .catch((e) => {
        if (cancelled) return;
        setDiffError(appErrorMessage(e));
        setSelectedDiff(null);
        setSelectedFilePath(null);
      })
      .finally(() => {
        if (!cancelled) setLoadingDiff(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    activeRepoPath,
    selectedSha,
    selectedRange?.from,
    selectedRange?.to,
    hideWhitespace,
  ]);

  // Choosing something by hand beats whatever was waiting to be restored.
  const selectCommit = useCallback((sha: string | null) => {
    if (sha) setCompareState(null);
    if (pendingViewRef.current) {
      pendingViewRef.current.commitsDone = true;
      pendingViewRef.current.fileDone = true;
    }
    // A single-commit selection always clears any active range.
    setSelectedRange(null);
    setSelectedSha(sha);
  }, []);

  const selectCommitRange = useCallback((range: SelectedRange | null) => {
    if (range) setCompareState(null);
    if (pendingViewRef.current) {
      pendingViewRef.current.commitsDone = true;
      pendingViewRef.current.fileDone = true;
    }
    setSelectedRange(range);
    // Mirror the newest commit into selectedSha so MainPane still renders the
    // detail pane (which switches to range mode when selectedRange is set).
    setSelectedSha(range ? range.to : null);
  }, []);
  const selectFile = useCallback((path: string | null) => {
    if (pendingViewRef.current) pendingViewRef.current.fileDone = true;
    setSelectedFilePath(path);
  }, []);
  const selectChange = useCallback((c: WorkingChange | null) => {
    if (c) setCompareState(null);
    if (pendingViewRef.current) pendingViewRef.current.changesDone = true;
    setSelectedChange(c);
  }, []);

  const openCompare = useCallback(
    (base: string, head: string) => {
      if (activeRepoPath) setCompareState({ base, head, repoPath: activeRepoPath });
    },
    [activeRepoPath]
  );
  const closeCompare = useCallback(() => setCompareState(null), []);
  const setTabAndLeaveCompare = useCallback((t: SidebarTab) => {
    setCompareState(null);
    setTab(t);
  }, []);
  const compare = useMemo(
    () =>
      compareState && compareState.repoPath === activeRepoPath
        ? { base: compareState.base, head: compareState.head }
        : null,
    [compareState, activeRepoPath]
  );

  const value: RepoContextValue = {
    compare,
    openCompare,
    closeCompare,
    status,
    commits,
    totalCommits,
    hasMoreCommits: commits.length < totalCommits,
    loadMoreCommits,
    loadingMoreCommits,
    changes,
    branches,
    selectedSha,
    selectedRange,
    selectedDiff,
    selectedFilePath,
    selectedChange,
    selectedChangeDiff,
    loadingChangeDiff,
    commitFilter,
    changesFilter,
    tab,
    setTab: setTabAndLeaveCompare,
    setCommitFilter,
    setChangesFilter,
    selectCommit,
    selectCommitRange,
    selectFile,
    selectChange,
    refreshStatus,
    refreshCommits,
    refreshChanges,
    refreshBranches,
    refreshStashes,
    refreshRemotes,
    hasRemote,
    refreshAll,
    stashes,
    loadingStashes,
    loadingCommits,
    loadingChanges,
    loadingBranches,
    loadingDiff,
    commitsError,
    diffError,
    error,
    networkOp,
    autoFetchTick,
    doFetch,
    doPull,
    requestPull,
    pullChooser,
    closePullChooser,
    upstreamGone,
    closeUpstreamGone,
    updateFromDefault,
    queuePull: setQueuedPullPath,
    doPush,
    doForcePush,
    pushIdentityWarning,
    dismissPushIdentityWarning,
    proceedPendingPush,
    verifyPush,
    switchToSshAndRetry,
    doChunkedPush,
    cancelChunkedPush,
    continueOperation,
    skipOperation,
    abortOperation,
    pendingRewrite,
    setPendingRewrite,
    repoMissing,
    repoUntrusted,
    networkError,
    dismissNetworkError,
    pendingCommitDraft,
    setPendingCommitDraft,
    commitDraftsRef,
    amendTargetRef,
    amending,
    setAmending,
    historyRewritten:
      !!activeRepoPath &&
      !!status?.current_branch &&
      rewrittenBranches.get(activeRepoPath) === status.current_branch &&
      status.upstream !== null &&
      status.behind > 0,
    markHistoryRewritten: useCallback(() => {
      if (!activeRepoPath || !status?.current_branch) return;
      const branch = status.current_branch;
      setRewrittenBranches((prev) => new Map(prev).set(activeRepoPath, branch));
    }, [activeRepoPath, status?.current_branch]),
  };

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useRepo() {
  const v = useContext(Ctx);
  if (!v) throw new Error("useRepo must be used inside RepoProvider");
  return v;
}
