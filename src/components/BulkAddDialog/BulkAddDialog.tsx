import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { api, parseAppError } from "../../api";
import { useDefaultParent } from "../../hooks/useDefaultParent";
import { usePreferences } from "../../contexts/PreferencesContext";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import { buildAccountTabs } from "../../accountTabs";
import { deriveRepoName, parseUrlList } from "../../utils/repoUrl";
import { AccountReposPicker } from "../AccountReposPicker/AccountReposPicker";
import { Avatar } from "../Avatar/Avatar";
import { WorkspacePicker } from "../WorkspacePicker";
import { useBulkAddOrchestrator } from "../../hooks/useBulkAddOrchestrator";
import type {
  BulkAddRowInput,
} from "../../hooks/useBulkAddOrchestrator";
import type {
  Identity,
  RemoteRepoSummary,
  Uuid,
} from "../../types";
import type { UrlsTabSelection } from "./UrlsTab";
import { UrlsTab } from "./UrlsTab";
import { LocalTab } from "./LocalTab";
import { BulkRowList } from "./BulkRowList";
import styles from "./BulkAddDialog.module.css";

interface Props {
  open: boolean;
  onClose: () => void;
  /** Fires after the batch finishes with at least one repo added — caller
   *  refreshes its workspace state. (Idempotent if called multiple times.) */
  onCompleted: () => void;
}

type Mode = "url" | Uuid | "local";

/** One array for "no batch". The orchestrator resets, and re-renders us, whenever
 *  `rows` changes identity, and this dialog is mounted for the life of the app: a
 *  fresh `[]` per render is an endless loop that runs with the dialog closed. */
const NO_ROWS: BulkAddRowInput[] = [];

export function BulkAddDialog({ open, onClose, onCompleted }: Props) {
  const { prefs } = usePreferences();
  const { workspaces, activeWorkspaceId } = useWorkspaces();

  const [mode, setMode] = useState<Mode>("url");
  const [workspaceId, setWorkspaceId] = useState<Uuid | "auto">("auto");
  const [parent, setParent] = useDefaultParent(open, workspaceId);
  const [identities, setIdentities] = useState<Identity[]>([]);

  // URL tab state
  const [urlText, setUrlText] = useState<string>("");
  const [urlsSelection, setUrlsSelection] = useState<UrlsTabSelection>({
    overrides: new Map(),
  });

  // Account tab state — same per-identity cache shape as CloneDialog.
  const [repos, setRepos] = useState<Map<Uuid, RemoteRepoSummary[]>>(new Map());
  const [reposLoading, setReposLoading] = useState<Set<Uuid>>(new Set());
  const [reposError, setReposError] = useState<Map<Uuid, string>>(new Map());
  const [accountSelected, setAccountSelected] = useState<
    Map<Uuid, Map<string, RemoteRepoSummary>>
  >(new Map());

  // Local tab state
  const [localSelected, setLocalSelected] = useState<Set<string>>(new Set());

  // Once the batch starts, the orchestrator owns the rows array (it's
  // immutable while running). `batchRows` is null in configure mode.
  const [batchRows, setBatchRows] = useState<BulkAddRowInput[] | null>(null);
  const [batchAuditMode, setBatchAuditMode] = useState<string>("mixed");

  // Reset everything when the dialog opens.
  useEffect(() => {
    if (!open) return;
    setMode("url");
    setWorkspaceId("auto");
    setUrlText("");
    setUrlsSelection({ overrides: new Map() });
    setRepos(new Map());
    setReposLoading(new Set());
    setReposError(new Map());
    setAccountSelected(new Map());
    setLocalSelected(new Set());
    setBatchRows(null);
    setBatchAuditMode("mixed");
    api.listIdentities().then(setIdentities).catch(() => setIdentities([]));
  }, [open, prefs.repos_base_dir]);

  const tabs = useMemo(() => buildAccountTabs(identities), [identities]);

  // Resolved workspace (so we know its default_identity_id and current repo
  // paths for the Local-tab dedupe).
  const resolvedWorkspace = useMemo(() => {
    if (workspaceId === "auto") {
      if (activeWorkspaceId) {
        const w = workspaces.find((x) => x.id === activeWorkspaceId);
        if (w) return w;
      }
      return workspaces[0] ?? null;
    }
    return workspaces.find((w) => w.id === workspaceId) ?? null;
  }, [workspaceId, activeWorkspaceId, workspaces]);

  // Identity that gets pinned as identity_override_id on every WorkspaceRepo
  // we register. For URLs/Local tabs: workspace default (null = git config).
  // For Account tab: the picked account's identityId per row.
  const workspaceDefaultIdentityId = resolvedWorkspace?.default_identity_id ?? null;

  // Set of canonical paths already in the resolved workspace — Local tab
  // pre-filters its scan against this so the user can't double-add.
  const workspaceRepoPaths = useMemo(() => {
    const s = new Set<string>();
    if (resolvedWorkspace) {
      for (const r of resolvedWorkspace.repositories) s.add(r.path);
    }
    return s;
  }, [resolvedWorkspace]);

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

  // Lazy-load when an account tab is activated for the first time.
  useEffect(() => {
    if (mode === "url" || mode === "local") return;
    const id = mode;
    if (repos.has(id) || reposLoading.has(id)) return;
    fetchReposForIdentity(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, fetchReposForIdentity]);

  const handleBrowseParent = async () => {
    const sel = await openDialog({
      directory: true,
      multiple: false,
      title: "Choose parent directory for the clones",
      defaultPath: parent || undefined,
    });
    if (sel && typeof sel === "string") setParent(sel);
  };

  // Build the immutable BulkAddRowInput[] from the current configure state.
  const buildRowsFromConfig = (): {
    rows: BulkAddRowInput[];
    auditMode: string;
  } | null => {
    const rows: BulkAddRowInput[] = [];
    if (!resolvedWorkspace) return null;
    if (mode === "url") {
      if (!parent) return null;
      const parsed = parseUrlList(urlText).filter((p) => p.valid);
      const sel = urlsSelection;
      for (const p of parsed) {
        const override = sel.overrides.get(p.url);
        if (override && !override.included) continue;
        const name = p.name || deriveRepoName(p.url);
        if (!name) continue;
        const targetDir = `${parent.replace(/\/+$/, "")}/${name}`;
        rows.push({
          key: `url:${p.url}`,
          displayName: name,
          identityId: workspaceDefaultIdentityId,
          source: { kind: "clone", url: p.url, targetDir },
        });
      }
      return { rows, auditMode: "url" };
    }
    if (mode === "local") {
      for (const path of localSelected) {
        if (workspaceRepoPaths.has(path)) continue;
        rows.push({
          key: `local:${path}`,
          displayName: path.split("/").filter(Boolean).pop() ?? path,
          identityId: workspaceDefaultIdentityId,
          source: { kind: "local", path },
        });
      }
      return { rows, auditMode: "local" };
    }
    // Account mode — `mode` is an identity Uuid.
    if (!parent) return null;
    const identityId = mode;
    const selected = accountSelected.get(identityId);
    if (!selected) return null;
    for (const r of selected.values()) {
      const name = r.name || deriveRepoName(r.clone_url);
      if (!name) continue;
      const targetDir = `${parent.replace(/\/+$/, "")}/${name}`;
      rows.push({
        key: `account:${identityId}:${r.clone_url}`,
        displayName: r.full_name || name,
        identityId,
        source: { kind: "clone", url: r.clone_url, targetDir },
      });
    }
    return { rows, auditMode: "account" };
  };

  const handleStartBatch = async () => {
    if (!resolvedWorkspace) return;
    const built = buildRowsFromConfig();
    if (!built || built.rows.length === 0) return;
    setBatchAuditMode(built.auditMode);
    setBatchRows(built.rows);
  };

  // The orchestrator hook needs a stable workspaceId. Pass the resolved id;
  // when "auto" with no workspaces, the Start button is disabled so this
  // branch is never reached.
  const orchestratorWorkspaceId =
    resolvedWorkspace?.id ?? ("00000000-0000-0000-0000-000000000000" as Uuid);
  const orchestrator = useBulkAddOrchestrator({
    workspaceId: orchestratorWorkspaceId,
    identityOverrideId: workspaceDefaultIdentityId,
    rows: batchRows ?? NO_ROWS,
    audit: true,
    auditMode: batchAuditMode,
  });

  // Start the batch once the rows are committed.
  useEffect(() => {
    if (!batchRows || orchestrator.batchStatus !== "idle") return;
    void orchestrator.start();
  }, [batchRows, orchestrator]);

  // When the batch finishes with any successes, tell the parent to refresh. Read
  // through a ref: the refresh re-renders the parent, whose inline callback is then
  // a new one, and depending on it would refresh again without end.
  const onCompletedRef = useRef(onCompleted);
  onCompletedRef.current = onCompleted;
  useEffect(() => {
    if (orchestrator.batchStatus === "done" && orchestrator.doneCount > 0) {
      onCompletedRef.current();
    }
  }, [orchestrator.batchStatus, orchestrator.doneCount]);

  // Close — confirm if active work remains.
  const handleAttemptClose = async () => {
    if (orchestrator.hasActiveWork) {
      const remaining =
        orchestrator.inFlightCount +
        orchestrator.queuedCount +
        orchestrator.pausedCount;
      const confirmed = window.confirm(
        `Cancel ${remaining} in-flight or queued clone${remaining === 1 ? "" : "s"}? Already-added repositories will stay in the workspace.`,
      );
      if (!confirmed) return;
      await orchestrator.cancelAll();
    }
    onClose();
  };

  // Toggling repo selection per identity for the Account tab.
  const toggleAccountRepo = (identityId: Uuid, r: RemoteRepoSummary) => {
    setAccountSelected((prev) => {
      const next = new Map(prev);
      const cur = new Map(next.get(identityId) ?? new Map<string, RemoteRepoSummary>());
      if (cur.has(r.clone_url)) cur.delete(r.clone_url);
      else cur.set(r.clone_url, r);
      next.set(identityId, cur);
      return next;
    });
  };

  const setAccountSelection = (
    identityId: Uuid,
    list: RemoteRepoSummary[],
  ) => {
    setAccountSelected((prev) => {
      const next = new Map(prev);
      const cur = new Map<string, RemoteRepoSummary>();
      for (const r of list) cur.set(r.clone_url, r);
      next.set(identityId, cur);
      return next;
    });
  };

  const clearAccountSelection = (identityId: Uuid) => {
    setAccountSelected((prev) => {
      const next = new Map(prev);
      next.set(identityId, new Map());
      return next;
    });
  };

  if (!open) return null;

  const inRunningView = batchRows !== null;
  const built = inRunningView ? null : buildRowsFromConfig();
  const selectableCount = built?.rows.length ?? 0;

  // ─── Render ────────────────────────────────────────────────────────────

  return (
    <div className={styles.backdrop} onClick={() => void handleAttemptClose()}>
      <div
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        onClick={(e) => e.stopPropagation()}
      >
        <header className={styles.header}>
          <div className={styles.titleRow}>
            <h2 className={styles.title}>Bulk add to workspace</h2>
            <span className={styles.subtitle}>
              Clones in parallel · 3 at a time
            </span>
          </div>
          {!inRunningView && (
            <div className={styles.tabsRow} role="tablist">
              <button
                type="button"
                role="tab"
                className={`${styles.tab} ${mode === "url" ? styles.tabActive : ""}`}
                onClick={() => setMode("url")}
              >
                URLs
              </button>
              {tabs.map((t) => (
                <button
                  key={t.identityId}
                  type="button"
                  role="tab"
                  className={`${styles.tab} ${mode === t.identityId ? styles.tabActive : ""}`}
                  onClick={() => setMode(t.identityId)}
                  title={`Sign-in: ${t.identity.display_name}`}
                >
                  <Avatar
                    name={t.identity.display_name}
                    email={t.identity.email}
                    url={t.identity.display_avatar_url}
                    size={16}
                  />
                  <span>{t.label}</span>
                </button>
              ))}
              <button
                type="button"
                role="tab"
                className={`${styles.tab} ${mode === "local" ? styles.tabActive : ""}`}
                onClick={() => setMode("local")}
              >
                Local folders
              </button>
            </div>
          )}
        </header>

        <div className={styles.body}>
          {inRunningView ? (
            <BulkRowList rows={batchRows!} orchestrator={orchestrator} />
          ) : mode === "url" ? (
            <UrlsTab
              text={urlText}
              onTextChange={setUrlText}
              parent={parent}
              collisions={new Map()}
              selection={urlsSelection}
              onSelectionChange={setUrlsSelection}
            />
          ) : mode === "local" ? (
            <LocalTab
              alreadyInWorkspace={workspaceRepoPaths}
              selectedPaths={localSelected}
              onSelectedChange={setLocalSelected}
            />
          ) : (
            (() => {
              const id = mode;
              const tab = tabs.find((t) => t.identityId === id);
              if (!tab) return null;
              const list = repos.get(id);
              const loading = reposLoading.has(id);
              const err = reposError.get(id) ?? null;
              const selected =
                accountSelected.get(id) ?? new Map<string, RemoteRepoSummary>();
              const selectedUrls = new Set(selected.keys());
              return (
                <AccountReposPicker
                  identityKey={id}
                  host={tab.host}
                  list={list}
                  loading={loading}
                  error={err}
                  onRefresh={() => fetchReposForIdentity(id)}
                  mode={{
                    kind: "multi",
                    selected: selectedUrls,
                    onToggle: (r) => toggleAccountRepo(id, r),
                    onSelectAll: (rs) => setAccountSelection(id, rs),
                    onSelectNone: () => clearAccountSelection(id),
                  }}
                />
              );
            })()
          )}

          {inRunningView && orchestrator.pausedIdentities.size > 0 && (
            <div className={styles.bannerAuth}>
              <span>
                Authentication required — paused {orchestrator.pausedCount} row
                {orchestrator.pausedCount === 1 ? "" : "s"}. Re-authenticate the
                affected account in Identities, then resume.
              </span>
              <button
                type="button"
                className={styles.smallBtn}
                onClick={() => {
                  for (const pid of Array.from(orchestrator.pausedIdentities)) {
                    orchestrator.resumeIdentity(pid);
                  }
                }}
              >
                Resume
              </button>
            </div>
          )}

          {inRunningView && orchestrator.diskPaused && (
            <div className={styles.bannerDisk}>
              <span>
                Disk full — batch paused. Free space and click Resume.
              </span>
              <button
                type="button"
                className={styles.smallBtn}
                onClick={() => orchestrator.resumeDisk()}
              >
                Resume
              </button>
            </div>
          )}

          {inRunningView && orchestrator.batchStatus === "done" && (
            <div className={styles.summaryBlock}>
              <div>
                <strong>Batch finished.</strong>
              </div>
              <div className={styles.summaryStats}>
                <span>added: {orchestrator.doneCount}</span>
                <span>failed: {orchestrator.failedCount}</span>
                <span>cancelled: {orchestrator.cancelledCount}</span>
              </div>
            </div>
          )}
        </div>

        <footer className={styles.footer}>
          {!inRunningView && (
            <>
              <div className={styles.footerRow}>
                <span className={styles.footerLabel}>Add to workspace:</span>
                <div style={{ flex: 1 }}>
                  <WorkspacePicker
                    workspaces={workspaces}
                    value={workspaceId}
                    onChange={setWorkspaceId}
                    activeWorkspaceId={activeWorkspaceId}
                  />
                </div>
              </div>
              {mode !== "local" && (
                <div className={styles.footerRow}>
                  <span className={styles.footerLabel}>Parent folder:</span>
                  <div className={`${styles.parentRow}`} style={{ flex: 1 }}>
                    <input
                      className={styles.input}
                      value={parent}
                      onChange={(e) => setParent(e.target.value)}
                      placeholder="/home/you/Documents"
                      spellCheck={false}
                    />
                    <button
                      type="button"
                      className={styles.btn}
                      onClick={handleBrowseParent}
                    >
                      Browse…
                    </button>
                  </div>
                </div>
              )}
              {prefs.hint_mode && selectableCount > 0 && built && (
                <details>
                  <summary
                    className={styles.helperLine}
                    style={{ cursor: "pointer" }}
                  >
                    Show equivalent git commands ({selectableCount})
                  </summary>
                  <div className={styles.hintBlock}>
                    {built.rows
                      .map((r) =>
                        r.source.kind === "clone"
                          ? `git clone ${r.source.url} ${r.source.targetDir}`
                          : `# already on disk: ${r.source.path}`,
                      )
                      .join("\n")}
                  </div>
                </details>
              )}
            </>
          )}
          <div className={styles.footerActions}>
            <span className={styles.footerSummary}>
              {inRunningView ? (
                <>
                  {orchestrator.doneCount + orchestrator.failedCount + orchestrator.cancelledCount} of {batchRows!.length} finished
                  {orchestrator.inFlightCount > 0 && (
                    <> · {orchestrator.inFlightCount} running</>
                  )}
                </>
              ) : (
                <>
                  {selectableCount} ready · 3 will run in parallel
                </>
              )}
            </span>
            <div className={styles.footerButtons}>
              {inRunningView && orchestrator.batchStatus === "running" && (
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnDanger}`}
                  onClick={() => void orchestrator.cancelAll()}
                >
                  Cancel all
                </button>
              )}
              <button
                type="button"
                className={styles.btn}
                onClick={() => void handleAttemptClose()}
              >
                {inRunningView && orchestrator.batchStatus === "done"
                  ? "Close"
                  : "Cancel"}
              </button>
              {!inRunningView && (
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnPrimary}`}
                  onClick={() => void handleStartBatch()}
                  disabled={
                    selectableCount === 0 ||
                    !resolvedWorkspace ||
                    (mode !== "local" && !parent)
                  }
                >
                  {mode === "local"
                    ? `Add ${selectableCount} to workspace`
                    : `Clone & add ${selectableCount} to workspace`}
                </button>
              )}
            </div>
          </div>
        </footer>
      </div>
    </div>
  );
}
