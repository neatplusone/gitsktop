import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, Clipboard } from "lucide-react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { join } from "@tauri-apps/api/path";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { api, parseAppError } from "../../api";
import { useDefaultParent } from "../../hooks/useDefaultParent";
import { usePreferences } from "../../contexts/PreferencesContext";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import { AuthRecoveryActions } from "../AuthRecoveryActions/AuthRecoveryActions";
import { AccountReposPicker } from "../AccountReposPicker/AccountReposPicker";
import { Avatar } from "../Avatar/Avatar";
import { WorkspacePicker } from "../WorkspacePicker";
import { buildAccountTabs } from "../../accountTabs";
import { deriveRepoName } from "../../utils/repoUrl";
import type {
  GitAuthFailure,
  Identity,
  RemoteRepoSummary,
  Uuid,
} from "../../types";
import styles from "./CloneDialog.module.css";
import { TextBox } from "../TextBox/TextBox";
import { useEscapeKey } from "../../hooks/useEscapeKey";

interface Props {
  open: boolean;
  onClose: () => void;
  onCloned: (absolutePath: string, workspaceId: Uuid | "auto") => void;
  /** From `gitsktop clone <url>`. Fills the field; cloning still takes a click. */
  seedUrl?: string | null;
  onSeedConsumed?: () => void;
}

type ClonePhase =
  | "connecting"
  | "counting"
  | "enumerating"
  | "compressing"
  | "receiving"
  | "resolving"
  | "checking-out"
  | "done"
  | "cancelled"
  | "failed";

interface CloneProgressEvent {
  flow_id: string;
  phase: ClonePhase;
  overall_percent: number | null;
  phase_percent: number | null;
  value: number | null;
  total: number | null;
  bytes_per_sec_text: string | null;
  received_text: string | null;
  raw: string;
  error: string | null;
}

function phaseLabel(phase: ClonePhase): string {
  switch (phase) {
    case "connecting":
      return "Connecting";
    case "counting":
      return "Counting objects";
    case "enumerating":
      return "Enumerating objects";
    case "compressing":
      return "Compressing objects";
    case "receiving":
      return "Receiving objects";
    case "resolving":
      return "Resolving deltas";
    case "checking-out":
      return "Checking out files";
    case "done":
      return "Done";
    case "cancelled":
      return "Cancelled";
    case "failed":
      return "Failed";
  }
}

function isTerminalPhase(p: ClonePhase): boolean {
  return p === "done" || p === "cancelled" || p === "failed";
}

function HintCopyBlock({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch (e) {
      console.warn("[CloneDialog] clipboard write failed", e);
    }
  };
  return (
    <div className={styles.hintBlock} title="hint mode is on">
      <code className={styles.hintText}>{text}</code>
      <button
        type="button"
        className={styles.hintCopyBtn}
        onClick={handleCopy}
        disabled={copied}
        title={copied ? "Copied" : "Copy command"}
        aria-label="Copy command"
      >
        {copied ? (
          <Check size={12} strokeWidth={1.6} aria-hidden="true" />
        ) : (
          <Clipboard size={12} strokeWidth={1.5} aria-hidden="true" />
        )}
      </button>
    </div>
  );
}

export function CloneDialog({
  open,
  onClose,
  onCloned,
  seedUrl,
  onSeedConsumed,
}: Props) {
  const { prefs } = usePreferences();
  const { workspaces, activeWorkspaceId } = useWorkspaces();
  const [identities, setIdentities] = useState<Identity[]>([]);
  const [activeTab, setActiveTab] = useState<"url" | Uuid>("url");
  const [busy, setBusy] = useState(false);
  // Where the cloned repo should be assigned. "auto" → active workspace
  // (or "Inbox" if none); a Uuid → that specific workspace. Mirrors the
  // pattern used by NewRepositoryDialog / AddLocalRepositoryDialog.
  const [workspaceId, setWorkspaceId] = useState<Uuid | "auto">("auto");
  const [parent, setParent] = useDefaultParent(open, workspaceId);

  // URL-pane state
  const [url, setUrl] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [authFailure, setAuthFailure] = useState<GitAuthFailure | null>(null);
  const [pendingIdentityId, setPendingIdentityId] = useState<Uuid | null>(null);
  const [pendingIdentityLabel, setPendingIdentityLabel] = useState<string | null>(
    null
  );
  // The identity the backend will infer for this URL (host match against
  // signed-in accounts). Purely informative — clone_repo runs the same
  // inference server-side; an explicit recovery pick (pendingIdentityId)
  // always wins.
  const [inferredIdentity, setInferredIdentity] = useState<Identity | null>(
    null
  );
  // Every account that could authenticate this URL, best first — the head is
  // `inferredIdentity`. Two logins on one forge is ordinary, and until this
  // existed the second was unreachable from here: the dialog stated which
  // account it would use and offered no way to say otherwise.
  const [identityChoices, setIdentityChoices] = useState<Identity[]>([]);

  // Clone-flow state. cloneFlowId is non-null exactly when a clone is in
  // flight; we listen to Tauri's `git:clone-progress` events filtered by
  // this id and drive the progress block off the most recent event.
  // The pending-progress ref + flush timer throttles re-renders to ~16fps
  // so a fast clone doesn't spam React with hundreds of state updates.
  // Terminal events (done/cancelled/failed) flush synchronously.
  const [cloneFlowId, setCloneFlowId] = useState<string | null>(null);
  const [progress, setProgress] = useState<CloneProgressEvent | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [cancelledNotice, setCancelledNotice] = useState<string | null>(null);
  const pendingProgressRef = useRef<CloneProgressEvent | null>(null);
  const flushTimerRef = useRef<number | null>(null);
  const flushProgress = () => {
    if (pendingProgressRef.current) {
      setProgress(pendingProgressRef.current);
      pendingProgressRef.current = null;
    }
    flushTimerRef.current = null;
  };
  const queueProgress = (evt: CloneProgressEvent) => {
    pendingProgressRef.current = evt;
    if (isTerminalPhase(evt.phase)) {
      if (flushTimerRef.current !== null) {
        window.clearTimeout(flushTimerRef.current);
        flushTimerRef.current = null;
      }
      flushProgress();
      return;
    }
    if (flushTimerRef.current === null) {
      flushTimerRef.current = window.setTimeout(flushProgress, 60);
    }
  };

  // Account-tab state (per-identity caches keyed by identity id)
  const [repos, setRepos] = useState<Map<Uuid, RemoteRepoSummary[]>>(new Map());
  const [reposLoading, setReposLoading] = useState<Set<Uuid>>(new Set());
  const [reposError, setReposError] = useState<Map<Uuid, string>>(new Map());

  const tabs = useMemo(() => buildAccountTabs(identities), [identities]);

  // Initial load + reset on open.
  useEffect(() => {
    if (!open) return;
    setUrl("");
    setError(null);
    setAuthFailure(null);
    setPendingIdentityId(null);
    setPendingIdentityLabel(null);
    setInferredIdentity(null);
    setIdentityChoices([]);
    setWorkspaceId("auto");
    setBusy(false);
    setActiveTab("url");
    setRepos(new Map());
    setReposError(new Map());
    setReposLoading(new Set());
    setCloneFlowId(null);
    setProgress(null);
    setCancelling(false);
    setCancelledNotice(null);
    pendingProgressRef.current = null;
    if (flushTimerRef.current !== null) {
      window.clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
    api
      .listIdentities()
      .then(setIdentities)
      .catch(() => setIdentities([]));
  }, [open, prefs.repos_base_dir]);

  // Runs after the reset above, so it wins on the render that opens the
  // dialog. Waits out a running clone rather than changing the URL under it.
  useEffect(() => {
    if (!open || !seedUrl || busy || cloneFlowId) return;
    setUrl(seedUrl);
    setError(null);
    setAuthFailure(null);
    setActiveTab("url");
    onSeedConsumed?.();
  }, [open, seedUrl, busy, cloneFlowId, onSeedConsumed]);

  // Subscribe to `git:clone-progress` events for the current flow only.
  useEffect(() => {
    if (!cloneFlowId) return;
    let unlisten: UnlistenFn | null = null;
    let cancelled = false;
    listen<CloneProgressEvent>("git:clone-progress", (evt) => {
      if (evt.payload.flow_id !== cloneFlowId) return;
      queueProgress(evt.payload);
    })
      .then((u) => {
        if (cancelled) {
          u();
        } else {
          unlisten = u;
        }
      })
      .catch((e) => console.warn("[CloneDialog] listen failed", e));
    return () => {
      cancelled = true;
      if (unlisten) unlisten();
      if (flushTimerRef.current !== null) {
        window.clearTimeout(flushTimerRef.current);
        flushTimerRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cloneFlowId]);

  // Escape closes when idle. When a clone is running, Escape routes to
  // Cancel — same as clicking the dialog backdrop or the X. The dialog
  // stays open through `cancelling → cancelled` so the user can adjust
  // and retry without re-typing the URL/path.
  useEscapeKey(open, () => {
    if (cloneFlowId) {
      if (!cancelling) void handleCancelClone();
    } else if (!busy) {
      onClose();
    }
  });

  // Shared fetch path — used by both the lazy-load on first tab
  // activation and the manual Refresh button. The previous list (if any)
  // stays in `repos` until the refetch completes, so the user sees the
  // stale list while loading instead of an empty pane.
  const fetchReposForIdentity = useCallback((id: Uuid) => {
    setReposLoading((s) => {
      if (s.has(id)) return s;
      return new Set(s).add(id);
    });
    api
      .listUserRepos(id)
      .then((list) => {
        setRepos((m) => new Map(m).set(id, list));
        setReposError((m) => {
          const next = new Map(m);
          next.delete(id);
          return next;
        });
      })
      .catch((e) => {
        // `list_user_repos` now surfaces a 401/403 as the structured
        // `api_auth` error; pull out its human message so the recovery
        // banner's regex matches and the raw output isn't "[object Object]".
        const parsed = parseAppError(e);
        const msg =
          parsed.kind === "api_auth" || parsed.kind === "git_auth"
            ? parsed.raw
            : parsed.kind === "generic"
              ? parsed.message
              : String(e);
        setReposError((m) => new Map(m).set(id, msg));
      })
      .finally(() => {
        setReposLoading((s) => {
          const next = new Set(s);
          next.delete(id);
          return next;
        });
      });
  }, []);

  // Lazy-load repos when an account tab is activated for the first time.
  useEffect(() => {
    if (activeTab === "url") return;
    const id = activeTab;
    if (repos.has(id) || reposLoading.has(id)) return;
    fetchReposForIdentity(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, fetchReposForIdentity]);

  // Debounced host-match preview for the URL tab.
  useEffect(() => {
    if (!open) return;
    const trimmed = url.trim();
    if (!trimmed) {
      setInferredIdentity(null);
      setIdentityChoices([]);
      return;
    }
    const t = window.setTimeout(() => {
      api
        .listIdentitiesForUrl(trimmed)
        .then((list) => {
          setIdentityChoices(list);
          setInferredIdentity(list[0] ?? null);
          // A pick made for a different host is not a pick for this one.
          // Dropping it here rather than on every keystroke means editing the
          // tail of a URL does not throw away a deliberate choice.
          setPendingIdentityId((cur) =>
            cur && !list.some((i) => i.id === cur) ? null : cur
          );
        })
        .catch(() => {
          setIdentityChoices([]);
          setInferredIdentity(null);
        });
    }, 300);
    return () => window.clearTimeout(t);
  }, [open, url]);

  if (!open) return null;

  const repoName = deriveRepoName(url);
  const target =
    parent && repoName ? `${parent.replace(/\/+$/, "")}/${repoName}` : "";

  const handleBrowse = async () => {
    const sel = await openDialog({
      directory: true,
      multiple: false,
      title: "Choose parent directory for the clone",
      defaultPath: parent || undefined,
    });
    if (sel && typeof sel === "string") setParent(sel);
  };

  const runClone = async (
    cloneUrl: string,
    repoForName: string,
    identityForRun: Uuid | null
  ) => {
    if (!parent || !repoForName) return;
    const flowId = (
      crypto.randomUUID?.() ??
      // Fallback for older webviews — unlikely on Tauri 2 but safe.
      `${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    setBusy(true);
    setError(null);
    setAuthFailure(null);
    setCancelledNotice(null);
    setCancelling(false);
    setProgress(null);
    setCloneFlowId(flowId);
    try {
      const targetPath = await join(parent, repoForName);
      const cloned = await api.cloneRepo(
        flowId,
        cloneUrl,
        targetPath,
        identityForRun
      );
      // Done — onCloned() will close the parent shell after a brief
      // 100% beat.
      setBusy(false);
      setCloneFlowId(null);
      const wsForRun = workspaceId;
      window.setTimeout(() => onCloned(cloned, wsForRun), 250);
    } catch (e) {
      const parsed = parseAppError(e);
      const cancelledByUs =
        parsed.kind === "generic" &&
        /clone cancelled/i.test(parsed.message);
      if (cancelledByUs) {
        setCancelledNotice("Clone cancelled.");
      } else if (parsed.kind === "git_auth") {
        setAuthFailure(parsed);
      } else if (parsed.kind === "git_missing") {
        // Git isn't installed — the GitMissingBanner at the top of the
        // window has the install button. Point users there instead of
        // showing the cryptic raw spawn error.
        setError(
          "Git isn’t installed on this system — see the banner at the top of the window to install it."
        );
      } else if (parsed.kind === "generic") {
        setError(parsed.message);
      } else {
        setError(String(e));
      }
      setBusy(false);
      setCloneFlowId(null);
      setCancelling(false);
    }
  };

  const handleCloneUrl = async () => {
    if (!url.trim() || !parent || !repoName) return;
    await runClone(url.trim(), repoName, pendingIdentityId);
  };

  const handleCloneRepoFromAccount = async (
    repo: RemoteRepoSummary,
    identityId: Uuid
  ) => {
    if (!parent) return;
    await runClone(repo.clone_url, repo.name, identityId);
  };

  const handleCancelClone = async () => {
    if (!cloneFlowId || cancelling) return;
    setCancelling(true);
    try {
      await api.cancelClone(cloneFlowId);
    } catch (e) {
      console.warn("[CloneDialog] cancel failed", e);
      setCancelling(false);
    }
    // The invoke promise for clone_repo will reject with "clone cancelled"
    // once the backend reaps the child; the catch in runClone handles
    // restoring the form and surfacing the inline notice.
  };

  const handleUseExistingIdentity = (identity: Identity) => {
    setPendingIdentityId(identity.id);
    setPendingIdentityLabel(identity.display_name);
    setAuthFailure(null);
    setError(null);
  };
  const handleClearPendingIdentity = () => {
    setPendingIdentityId(null);
    setPendingIdentityLabel(null);
  };

  // ─── Render ─────────────────────────────────────────────────────────────

  const renderTabs = () => (
    <div className={styles.tabsRow} role="tablist">
      <button
        type="button"
        role="tab"
        className={`${styles.tab} ${activeTab === "url" ? styles.tabActive : ""}`}
        onClick={() => setActiveTab("url")}
        disabled={busy}
      >
        URL
      </button>
      {tabs.map((t) => (
        <button
          key={t.identityId}
          type="button"
          role="tab"
          className={`${styles.tab} ${activeTab === t.identityId ? styles.tabActive : ""}`}
          onClick={() => setActiveTab(t.identityId)}
          disabled={busy}
          title={`Sign-in: ${t.identity.display_name}`}
        >
          <Avatar
            name={t.identity.display_name}
            email={t.identity.email}
            url={t.identity.display_avatar_url}
            size={16}
          />
          <span className={styles.tabLabel}>{t.label}</span>
        </button>
      ))}
    </div>
  );

  const renderUrlPane = () => (
    <form
      className={styles.body}
      onSubmit={(e) => {
        e.preventDefault();
        handleCloneUrl();
      }}
    >
      <div className={styles.row}>
        <label className={styles.label} htmlFor="clone-url">
          Repository URL
        </label>
        <TextBox
          id="clone-url"
          className={styles.input}
          value={url}
          onValueChange={setUrl}
          placeholder="https://github.com/user/repo.git  or  git@github.com:user/repo.git"
          autoComplete="off"
          spellCheck={false}
          autoFocus
          disabled={busy}
        />
      </div>
      <div className={styles.row}>
        <label className={styles.label} htmlFor="clone-parent">
          Parent directory
        </label>
        <div className={styles.parentRow}>
          <TextBox
            id="clone-parent"
            className={styles.input}
            value={parent}
            onValueChange={setParent}
            placeholder="/home/you/Documents"
            spellCheck={false}
            disabled={busy}
          />
          <button
            type="button"
            className={styles.btn}
            onClick={handleBrowse}
            disabled={busy}
          >
            Browse…
          </button>
        </div>
      </div>
      <div className={styles.row}>
        <label className={styles.label} htmlFor="clone-workspace">
          Add to workspace
        </label>
        <WorkspacePicker
          id="clone-workspace"
          workspaces={workspaces}
          value={workspaceId}
          onChange={setWorkspaceId}
          activeWorkspaceId={activeWorkspaceId}
          disabled={busy}
        />
      </div>
      {target && (
        <div className={styles.row}>
          <span className={styles.label}>Will clone to</span>
          <div className={styles.computed} title={target}>
            {target}
          </div>
        </div>
      )}
      {prefs.hint_mode && url.trim() && target && (
        <div className={styles.row}>
          <span className={styles.label}>Equivalent git command</span>
          <HintCopyBlock text={`git clone ${url.trim()} ${target}`} />
        </div>
      )}
      {error && !authFailure && <div className={styles.error}>{error}</div>}
      {authFailure && (
        <div className={styles.recovery}>
          <div className={styles.recoveryHead}>
            Authentication required — clone was rejected.
          </div>
          <details className={styles.recoveryDetails} open>
            <summary>Raw output</summary>
            <pre className={styles.recoveryRaw}>{authFailure.raw}</pre>
          </details>
          <AuthRecoveryActions
            remoteUrl={authFailure.remote_url ?? url}
            isSsh={authFailure.scheme === "ssh"}
            hint={authFailure.hint}
            onUseExisting={handleUseExistingIdentity}
            onAccountChanged={() => setAuthFailure(null)}
          />
        </div>
      )}
      {/* One account on this host is a statement; more than one has to be a
          question. The picker replaces both lines rather than sitting beside
          them, so there is exactly one place saying who will be used. */}
      {identityChoices.length > 1 ? (
        <label className={styles.pending}>
          Authenticate as{" "}
          <select
            className={styles.identitySelect}
            value={pendingIdentityId ?? inferredIdentity?.id ?? ""}
            disabled={busy}
            onChange={(e) => {
              const picked = identityChoices.find((i) => i.id === e.target.value);
              setPendingIdentityId(picked?.id ?? null);
              setPendingIdentityLabel(picked?.display_name ?? null);
            }}
          >
            {identityChoices.map((i) => (
              <option key={i.id} value={i.id}>
                {i.display_name}
                {i.email ? ` <${i.email}>` : ""}
                {i.needs_reauth ? " · session expired" : ""}
              </option>
            ))}
          </select>
        </label>
      ) : pendingIdentityId && pendingIdentityLabel ? (
        <div className={styles.pending}>
          Next attempt will use <strong>{pendingIdentityLabel}</strong>.{" "}
          <button
            type="button"
            className={styles.linkClear}
            onClick={handleClearPendingIdentity}
          >
            clear
          </button>
        </div>
      ) : inferredIdentity ? (
        <div className={styles.pending}>
          Will authenticate as{" "}
          <strong>{inferredIdentity.display_name}</strong> (account matches
          this host).
        </div>
      ) : null}
      {cancelledNotice && (
        <div className={styles.cancelledNotice}>
          <span>{cancelledNotice}</span>
          <button
            type="button"
            className={styles.linkClear}
            onClick={() => setCancelledNotice(null)}
            aria-label="Dismiss"
          >
            ×
          </button>
        </div>
      )}
    </form>
  );

  const renderProgressPane = () => {
    const p = progress;
    const phase = p?.phase ?? "connecting";
    const overall = p?.overall_percent ?? null;
    const indeterminate =
      overall === null ||
      phase === "connecting" ||
      phase === "counting" ||
      phase === "enumerating";
    const repoNameDisplay = repoName || url || "repository";
    // Derive the host for the connecting hint. crypto.URL gives us a
    // best-effort host even for SSH URLs (which won't parse) — fall
    // back to a slice.
    let host = "remote";
    try {
      host = new URL(url).host || host;
    } catch {
      const m = url.match(/^[^@]+@([^:]+)[:/]/);
      if (m) host = m[1];
    }
    const subline = (() => {
      if (cancelling) return "Cancelling…";
      if (phase === "connecting") return `Connecting to ${host}…`;
      if (phase === "counting" || phase === "enumerating") {
        return `${phaseLabel(phase)}${p?.value != null ? `: ${p.value.toLocaleString()}` : "…"}`;
      }
      const v = p?.value != null ? p.value.toLocaleString() : "?";
      const t = p?.total != null ? p.total.toLocaleString() : "?";
      const rate = p?.bytes_per_sec_text ? ` · ${p.bytes_per_sec_text}` : "";
      const recv = p?.received_text ? ` · ${p.received_text}` : "";
      return `${phaseLabel(phase)}: ${v} / ${t}${recv}${rate}`;
    })();
    return (
      <div className={styles.body}>
        <div className={styles.progressBlock}>
          <div className={styles.progressTitle}>
            Cloning {repoNameDisplay}
          </div>
          <div className={styles.progressSubtitle} title={url}>
            {url}
            {pendingIdentityLabel && (
              <>
                {" "}
                · <span className={styles.identityChip}>{pendingIdentityLabel}</span>
              </>
            )}
          </div>
          <div
            className={`${styles.progressBar} ${
              indeterminate ? styles.progressBarIndeterminate : ""
            }`}
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={overall ?? undefined}
          >
            <div
              className={styles.progressFill}
              style={{ width: indeterminate ? "30%" : `${overall ?? 0}%` }}
            />
          </div>
          <div className={styles.progressSubline}>{subline}</div>
        </div>
      </div>
    );
  };

  const activeAccountTab =
    activeTab !== "url" ? tabs.find((t) => t.identityId === activeTab) : null;

  const renderAccountPane = () => {
    if (!activeAccountTab) return null;
    const id = activeAccountTab.identityId;
    const list = repos.get(id);
    const loading = reposLoading.has(id);
    const err = reposError.get(id);
    // `list_user_repos` surfaces a 401/403 as the structured `api_auth`
    // error, whose `raw` we stash in `reposError`. Matching that text swaps
    // the bare error line for the same sign-in recovery surface clone-time
    // auth failures get. (The backend already tried a token refresh first;
    // reaching here means the refresh token is also dead.)
    const isAuthErr =
      !!err && /\b401\b|\b403\b|bad credentials|token was rejected|missing required scopes/i.test(err);

    const errorSlot = err ? (
      isAuthErr ? (
        <div className={styles.recovery}>
          <div className={styles.recoveryHead}>
            Authentication required — the saved token was rejected.
          </div>
          <details className={styles.recoveryDetails} open>
            <summary>Raw output</summary>
            <pre className={styles.recoveryRaw}>{err}</pre>
          </details>
          <AuthRecoveryActions
            remoteUrl={`https://${activeAccountTab.host}/`}
            onAccountChanged={() => {
              setReposError((m) => {
                const next = new Map(m);
                next.delete(id);
                return next;
              });
              fetchReposForIdentity(id);
            }}
          />
        </div>
      ) : undefined
    ) : undefined;

    return (
      <div className={styles.body}>
        <div className={styles.row}>
          <label className={styles.label} htmlFor="clone-parent-acc">
            Parent directory
          </label>
          <div className={styles.parentRow}>
            <TextBox
              id="clone-parent-acc"
              className={styles.input}
              value={parent}
              onValueChange={setParent}
              placeholder="/home/you/Documents"
              spellCheck={false}
              disabled={busy}
            />
            <button
              type="button"
              className={styles.btn}
              onClick={handleBrowse}
              disabled={busy}
            >
              Browse…
            </button>
          </div>
        </div>
        <div className={styles.row}>
          <label className={styles.label} htmlFor="clone-workspace-acc">
            Add to workspace
          </label>
          <WorkspacePicker
            id="clone-workspace-acc"
            workspaces={workspaces}
            value={workspaceId}
            onChange={setWorkspaceId}
            activeWorkspaceId={activeWorkspaceId}
            disabled={busy}
          />
        </div>

        {authFailure && (
          <div className={styles.recovery}>
            <div className={styles.recoveryHead}>
              Authentication required — clone was rejected.
            </div>
            <details className={styles.recoveryDetails} open>
              <summary>Raw output</summary>
              <pre className={styles.recoveryRaw}>{authFailure.raw}</pre>
            </details>
            <AuthRecoveryActions
              remoteUrl={authFailure.remote_url ?? ""}
              isSsh={authFailure.scheme === "ssh"}
              hint={authFailure.hint}
              onAccountChanged={() => setAuthFailure(null)}
            />
          </div>
        )}

        <AccountReposPicker
          identityKey={id}
          host={activeAccountTab.host}
          list={list}
          loading={loading}
          error={err ?? null}
          errorSlot={errorSlot}
          onRefresh={() => fetchReposForIdentity(id)}
          disabled={busy}
          mode={{
            kind: "single",
            onClone: (r) => handleCloneRepoFromAccount(r, id),
            cloneDisabled: () => !parent,
            cloneTitle: (r) =>
              parent
                ? `Clone into ${parent.replace(/\/+$/, "")}/${r.name}`
                : "Pick a parent directory first",
          }}
        />
      </div>
    );
  };

  const cloning = cloneFlowId !== null;

  return (
    <div
      className={styles.backdrop}
      onClick={() => {
        if (cloning) {
          if (!cancelling) void handleCancelClone();
        } else if (!busy) {
          onClose();
        }
      }}
    >
      <div
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        onClick={(e) => e.stopPropagation()}
      >
        <header className={styles.header}>
          <h2 className={styles.title}>Clone a repository</h2>
          {!cloning && renderTabs()}
        </header>
        {cloning
          ? renderProgressPane()
          : activeTab === "url"
          ? renderUrlPane()
          : renderAccountPane()}
        <div className={styles.actions}>
          {cloning ? (
            <button
              type="button"
              className={styles.btn}
              onClick={handleCancelClone}
              disabled={cancelling}
            >
              {cancelling ? "Cancelling…" : "Cancel"}
            </button>
          ) : (
            <>
              <button
                type="button"
                className={styles.btn}
                onClick={onClose}
                disabled={busy}
              >
                Cancel
              </button>
              {activeTab === "url" ? (
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnPrimary}`}
                  onClick={handleCloneUrl}
                  disabled={busy || !url.trim() || !parent || !repoName}
                >
                  {busy ? "Cloning…" : "Clone"}
                </button>
              ) : null}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
