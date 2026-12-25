import { DefaultBranchField } from "./DefaultBranchField";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, appErrorMessage, isConfigLockError } from "../../api";
import { useToast } from "../../contexts/ToastContext";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import { usePreferences } from "../../contexts/PreferencesContext";
import { ToolPicker } from "../PreferencesModal/PreferencesModal";
import { editorDisplayName } from "../../utils/editorLabels";
import type { DetectedEditor, Identity, LfsStatus, RemoteInfo, RepoGitUser } from "../../types";
import { PrivateEmail } from "../PrivateEmail/PrivateEmail";
import styles from "./RepositorySettings.module.css";
import { useEscapeKey } from "../../hooks/useEscapeKey";

interface Props {
  open: boolean;
  /** If null, use the active repo from WorkspaceContext. */
  repoPath?: string | null;
  onClose: () => void;
}

type Tab = "remote" | "ignored" | "gitconfig" | "lfs";
type IgnoredSubTab = "gitignore" | "private";

function basename(p: string) {
  const norm = p.replace(/[\\/]+$/, "");
  const idx = Math.max(norm.lastIndexOf("/"), norm.lastIndexOf("\\"));
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

export function RepositorySettings({ open, repoPath, onClose }: Props) {
  const {
    activeRepoPath,
    activeWorkspace,
    workspaces,
    setRepoExcludedPaths,
    refresh,
  } = useWorkspaces();
  const { showGitError } = useToast();
  const { prefs } = usePreferences();
  const path = repoPath ?? activeRepoPath ?? null;
  // The workspace this repo lives in. Prefer the active workspace if it
  // contains the path; otherwise fall back to the first one that does.
  const owningWorkspace = useMemo(() => {
    if (!path) return null;
    if (
      activeWorkspace &&
      activeWorkspace.repositories.some((r) => r.path === path)
    ) {
      return activeWorkspace;
    }
    return (
      workspaces.find((w) => w.repositories.some((r) => r.path === path)) ??
      null
    );
  }, [path, activeWorkspace, workspaces]);
  const owningRepo = useMemo(
    () =>
      owningWorkspace?.repositories.find((r) => r.path === path) ?? null,
    [owningWorkspace, path]
  );

  const [tab, setTab] = useState<Tab>("remote");
  const [remotes, setRemotes] = useState<RemoteInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [detectedEditors, setDetectedEditors] = useState<DetectedEditor[]>([]);
  const [customEditor, setCustomEditor] = useState("");
  const editorOverride = owningRepo?.external_editor ?? null;
  useEffect(() => setCustomEditor(editorOverride ?? ""), [editorOverride]);
  useEffect(() => {
    if (!open || tab !== "gitconfig") return;
    let cancelled = false;
    api
      .detectEditors()
      .then((list) => !cancelled && setDetectedEditors(list))
      // The custom command still works with nothing detected.
      .catch(() => !cancelled && setDetectedEditors([]));
    return () => {
      cancelled = true;
    };
  }, [open, tab]);
  const [error, setError] = useState<string | null>(null);

  // Git LFS tab.
  const [lfs, setLfs] = useState<LfsStatus | null>(null);
  const [lfsError, setLfsError] = useState<string | null>(null);
  useEffect(() => {
    if (!open || tab !== "lfs" || !path) return;
    let cancelled = false;
    setLfs(null);
    setLfsError(null);
    api
      .lfsStatus(path)
      .then((s) => !cancelled && setLfs(s))
      .catch((e) => !cancelled && setLfsError(appErrorMessage(e)));
    return () => {
      cancelled = true;
    };
  }, [open, tab, path]);

  // Ignored files tab.
  const [ignoredSubTab, setIgnoredSubTab] = useState<IgnoredSubTab>("gitignore");
  const [gitignore, setGitignore] = useState<string>("");
  const [gitignoreInitial, setGitignoreInitial] = useState<string>("");
  const [newExcludePath, setNewExcludePath] = useState<string>("");

  // Git config tab.
  const [repoUser, setRepoUser] = useState<RepoGitUser>({
    name: null,
    email: null,
    shared_across_worktrees: false,
    sibling_worktrees: [],
  });
  const [editName, setEditName] = useState<string>("");
  const [editEmail, setEditEmail] = useState<string>("");
  const [identities, setIdentities] = useState<Identity[]>([]);
  const [activeIdentity, setActiveIdentity] = useState<Identity | null>(null);
  void activeIdentity;

  const [newRemoteName, setNewRemoteName] = useState("");
  const [newRemoteUrl, setNewRemoteUrl] = useState("");

  // Per-remote local edit state.
  const [editingName, setEditingName] = useState<Record<string, string>>({});
  const [editingFetch, setEditingFetch] = useState<Record<string, string>>({});
  const [newPushUrl, setNewPushUrl] = useState<Record<string, string>>({});

  const reload = useCallback(async () => {
    if (!path) {
      setRemotes([]);
      return;
    }
    setLoading(true);
    try {
      const list = await api.listRemotes(path);
      setRemotes(list);
      setError(null);
    } catch (e) {
      setError(appErrorMessage(e));
    } finally {
      setLoading(false);
    }
  }, [path]);

  useEffect(() => {
    if (!open) return;
    reload();
  }, [open, reload]);

  // Load .gitignore + identities + repo git config when modal opens (or path
  // / tab changes). The Remote tab reload above handles its own data.
  useEffect(() => {
    if (!open || !path) return;
    let cancelled = false;
    api
      .readGitignore(path)
      .then((s) => {
        if (cancelled) return;
        setGitignore(s);
        setGitignoreInitial(s);
      })
      .catch(() => {});
    api
      .getRepoGitUser(path)
      .then((u) => {
        if (cancelled) return;
        setRepoUser(u);
        setEditName(u.name ?? "");
        setEditEmail(u.email ?? "");
      })
      .catch(() => {});
    api
      .listIdentities()
      .then((list) => {
        if (cancelled) return;
        setIdentities(list);
        const overrideId = owningRepo?.identity_override_id ?? null;
        setActiveIdentity(list.find((i) => i.id === overrideId) ?? null);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [open, path, owningRepo?.identity_override_id]);

  useEscapeKey(open, onClose);

  if (!open) return null;

  const wrap = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
      await reload();
    } catch (e) {
      // A crashed git can leave `.git/config.lock` behind, wedging every
      // subsequent config write. Offer to clear the stale lock and retry
      // once rather than dead-ending on an opaque "could not lock" error.
      if (
        path &&
        isConfigLockError(e) &&
        window.confirm(
          "A leftover lock file (.git/config.lock) is blocking git config writes — " +
            "usually a previous git process that crashed. Delete it and retry?\n\n" +
            "Only do this if no other git operation is running on this repository."
        )
      ) {
        try {
          await api.clearConfigLock(path);
          await fn();
          await reload();
        } catch (e2) {
          showGitError(e2);
        } finally {
          setBusy(false);
        }
        return;
      }
      showGitError(e);
    } finally {
      setBusy(false);
    }
  };

  const handleLfsSetUp = () =>
    wrap(async () => {
      if (!path) return;
      await api.lfsInstallLocal(path);
      setLfs(await api.lfsStatus(path));
    });

  const handleSaveGitignore = () =>
    wrap(async () => {
      if (!path) return;
      await api.writeGitignore(path, gitignore);
      setGitignoreInitial(gitignore);
    });

  const handleAddExcludedPath = () =>
    wrap(async () => {
      if (!owningWorkspace || !path) return;
      const trimmed = newExcludePath.trim();
      if (!trimmed) return;
      const current = owningRepo?.excluded_paths ?? [];
      if (current.includes(trimmed)) return;
      await setRepoExcludedPaths(owningWorkspace.id, path, [...current, trimmed]);
      setNewExcludePath("");
    });

  const handleRemoveExcludedPath = (p: string) =>
    wrap(async () => {
      if (!owningWorkspace || !path) return;
      const current = owningRepo?.excluded_paths ?? [];
      await setRepoExcludedPaths(
        owningWorkspace.id,
        path,
        current.filter((x) => x !== p)
      );
    });

  const handleSaveRepoUser = () =>
    wrap(async () => {
      if (!path) return;
      await api.setRepoGitUser(
        path,
        editName.trim() || null,
        editEmail.trim() || null
      );
      // Keep the worktree facts from the last read — saving values doesn't
      // change whether this checkout shares its config.
      setRepoUser((prev) => ({
        ...prev,
        name: editName.trim() || null,
        email: editEmail.trim() || null,
      }));
    });

  const handleClearRepoUser = () =>
    wrap(async () => {
      if (!path) return;
      await api.setRepoGitUser(path, null, null);
      setRepoUser((prev) => ({ ...prev, name: null, email: null }));
      setEditName("");
      setEditEmail("");
    });

  const handleSetRepoOverride = (identityId: string | null) =>
    wrap(async () => {
      if (!owningWorkspace || !path) return;
      await api.setRepoIdentityOverride(owningWorkspace.id, path, identityId);
      await refresh();
    });

  const handleSetEditorOverride = (command: string | null) =>
    wrap(async () => {
      if (!owningWorkspace || !path) return;
      await api.setRepoExternalEditor(owningWorkspace.id, path, command);
      await refresh();
    });

  const handleSetRemoteOverride = (remoteName: string, identityId: string | null) =>
    wrap(async () => {
      if (!owningWorkspace || !path) return;
      await api.setRemoteIdentityOverride(owningWorkspace.id, path, remoteName, identityId);
      await refresh();
    });

  // The identity a remote falls back to with no per-remote override: repo
  // override → workspace default.
  const repoDefaultIdentityId =
    owningRepo?.identity_override_id ?? owningWorkspace?.default_identity_id ?? null;
  const repoDefaultIdentityLabel = repoDefaultIdentityId
    ? identities.find((i) => i.id === repoDefaultIdentityId)?.display_name ?? null
    : null;

  const fillFromGitsktopIdentity = (id: Identity) => {
    setEditName(id.display_name);
    setEditEmail(id.email);
  };

  const gitignoreDirty = gitignore !== gitignoreInitial;
  const repoUserDirty =
    (editName.trim() || null) !== repoUser.name ||
    (editEmail.trim() || null) !== repoUser.email;

  const handleAddRemote = () =>
    wrap(async () => {
      if (!path) return;
      const n = newRemoteName.trim();
      const u = newRemoteUrl.trim();
      if (!n || !u) return;
      await api.addRemote(path, n, u);
      setNewRemoteName("");
      setNewRemoteUrl("");
    });

  const handleRenameRemote = (r: RemoteInfo) => {
    const next = (editingName[r.name] ?? r.name).trim();
    if (!next || next === r.name) return;
    wrap(async () => {
      if (!path) return;
      await api.renameRemote(path, r.name, next);
      setEditingName((m) => ({ ...m, [r.name]: "" }));
    });
  };

  const handleChangeFetchUrl = (r: RemoteInfo) => {
    const next = (editingFetch[r.name] ?? r.fetch_url ?? "").trim();
    if (!next || next === (r.fetch_url ?? "")) return;
    wrap(async () => {
      if (!path) return;
      await api.setRemoteFetchUrl(path, r.name, next);
    });
  };

  const handleRemoveRemote = (r: RemoteInfo) => {
    if (!window.confirm(`Remove remote "${r.name}"? This doesn't touch the actual server.`)) return;
    wrap(async () => {
      if (!path) return;
      await api.removeRemote(path, r.name);
    });
  };

  const handleAddPushUrl = (r: RemoteInfo) => {
    const u = (newPushUrl[r.name] ?? "").trim();
    if (!u) return;
    wrap(async () => {
      if (!path) return;
      await api.addRemotePushUrl(path, r.name, u);
      setNewPushUrl((m) => ({ ...m, [r.name]: "" }));
    });
  };

  const handleRemovePushUrl = (r: RemoteInfo, url: string) => {
    wrap(async () => {
      if (!path) return;
      await api.removeRemotePushUrl(path, r.name, url);
    });
  };

  return (
    <div className={styles.backdrop} onClick={onClose}>
      <div
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-labelledby="repo-settings-title"
        onClick={(e) => e.stopPropagation()}
      >
        <header className={styles.header}>
          <h2 id="repo-settings-title" className={styles.title}>
            Repository settings
          </h2>
          {path && (
            <div className={styles.subtitle}>
              {basename(path)} · {path}
            </div>
          )}
        </header>
        <div className={styles.tabs}>
          <button
            type="button"
            className={`${styles.tab} ${tab === "remote" ? styles.tabActive : ""}`}
            onClick={() => setTab("remote")}
          >
            Remote
          </button>
          <button
            type="button"
            className={`${styles.tab} ${tab === "ignored" ? styles.tabActive : ""}`}
            onClick={() => setTab("ignored")}
          >
            Ignored files
          </button>
          <button
            type="button"
            className={`${styles.tab} ${tab === "gitconfig" ? styles.tabActive : ""}`}
            onClick={() => setTab("gitconfig")}
          >
            Git config
          </button>
          <button
            type="button"
            className={`${styles.tab} ${tab === "lfs" ? styles.tabActive : ""}`}
            onClick={() => setTab("lfs")}
          >
            Git LFS
          </button>
        </div>
        <div className={styles.body}>
          {tab === "remote" && (
            <>
              {path && <DefaultBranchField path={path} />}
              <div className={styles.hint}>
                Each remote can have <strong>multiple push URLs</strong> — one
                <code> git push {`<remote>`} </code>
                fans out to all of them. Use this to mirror a repository to
                multiple hosts (a primary forge plus a backup, or a public
                mirror) without changing your daily push workflow.
              </div>
              {loading && <div className={styles.empty}>Loading remotes…</div>}
              {!loading && error && (
                <div className={styles.empty} style={{ color: "var(--danger)" }}>
                  {error}
                </div>
              )}
              {!loading && remotes.length === 0 && (
                <div className={styles.empty}>
                  No remotes yet. Add one below.
                </div>
              )}
              {!loading &&
                remotes.map((r) => (
                  <section key={r.name} className={styles.remoteCard}>
                    <header className={styles.remoteHeader}>
                      <input
                        className={styles.remoteName}
                        value={editingName[r.name] ?? r.name}
                        onChange={(e) =>
                          setEditingName((m) => ({
                            ...m,
                            [r.name]: e.target.value,
                          }))
                        }
                        spellCheck={false}
                        disabled={busy}
                      />
                      {(editingName[r.name] ?? r.name) !== r.name && (
                        <button
                          type="button"
                          className={styles.tinyBtn}
                          disabled={busy}
                          onClick={() => handleRenameRemote(r)}
                        >
                          Save name
                        </button>
                      )}
                      <button
                        type="button"
                        className={`${styles.tinyBtn} ${styles.tinyBtnDanger}`}
                        disabled={busy}
                        onClick={() => handleRemoveRemote(r)}
                      >
                        Remove remote
                      </button>
                    </header>
                    <div className={styles.urlRow}>
                      <span className={styles.urlLabel}>Fetch</span>
                      <input
                        className={`${styles.urlValue} ${styles.urlInput}`}
                        value={editingFetch[r.name] ?? r.fetch_url ?? ""}
                        onChange={(e) =>
                          setEditingFetch((m) => ({
                            ...m,
                            [r.name]: e.target.value,
                          }))
                        }
                        spellCheck={false}
                        disabled={busy}
                      />
                      {(editingFetch[r.name] ?? r.fetch_url ?? "") !==
                        (r.fetch_url ?? "") && (
                        <button
                          type="button"
                          className={styles.tinyBtn}
                          disabled={busy}
                          onClick={() => handleChangeFetchUrl(r)}
                        >
                          Save URL
                        </button>
                      )}
                      {(editingFetch[r.name] ?? r.fetch_url ?? "") ===
                        (r.fetch_url ?? "") && <span />}
                    </div>
                    {r.push_urls.map((u, i) => (
                      <div key={`${r.name}-push-${i}-${u}`} className={styles.urlRow}>
                        <span className={styles.urlLabel}>Push {i + 1}</span>
                        <span className={styles.urlValue} title={u}>
                          {u}
                        </span>
                        {r.push_urls.length > 1 ? (
                          <button
                            type="button"
                            className={`${styles.tinyBtn} ${styles.tinyBtnDanger}`}
                            disabled={busy}
                            onClick={() => handleRemovePushUrl(r, u)}
                          >
                            Remove
                          </button>
                        ) : (
                          <span
                            style={{
                              fontSize: 10,
                              color: "var(--text-subtle)",
                            }}
                            title="Implicit (matches fetch URL). Add a second push URL below to enable removal."
                          >
                            implicit
                          </span>
                        )}
                      </div>
                    ))}
                    <div className={styles.addPushUrlBox}>
                      <input
                        className={`${styles.urlValue} ${styles.urlInput}`}
                        placeholder="Add another push URL (mirror to a second host)"
                        value={newPushUrl[r.name] ?? ""}
                        onChange={(e) =>
                          setNewPushUrl((m) => ({
                            ...m,
                            [r.name]: e.target.value,
                          }))
                        }
                        spellCheck={false}
                        disabled={busy}
                      />
                      <button
                        type="button"
                        className={styles.tinyBtn}
                        disabled={busy || !(newPushUrl[r.name] ?? "").trim()}
                        onClick={() => handleAddPushUrl(r)}
                      >
                        Add push URL
                      </button>
                    </div>
                    {owningRepo && identities.length > 0 && (
                      <div
                        style={{
                          display: "flex",
                          flexDirection: "column",
                          gap: 4,
                          marginTop: "var(--space-2)",
                          borderTop: "1px solid var(--border)",
                          paddingTop: "var(--space-2)",
                        }}
                      >
                        <span className={styles.urlLabel}>
                          Identity for this remote
                        </span>
                        <span
                          style={{ fontSize: 10, color: "var(--text-subtle)" }}
                        >
                          Only set this if {r.name} needs a different account
                          than the repo/workspace default — e.g. pushing a fork
                          as a personal identity.
                        </span>
                        <label
                          style={{
                            display: "flex",
                            alignItems: "center",
                            gap: 6,
                            fontSize: 12,
                            cursor: "pointer",
                          }}
                        >
                          <input
                            type="radio"
                            name={`remote-id-${r.name}`}
                            checked={!owningRepo.remote_identity_overrides?.[r.name]}
                            onChange={() => handleSetRemoteOverride(r.name, null)}
                            disabled={busy}
                          />
                          <span>
                            Use repo default
                            {repoDefaultIdentityLabel
                              ? ` (${repoDefaultIdentityLabel})`
                              : " (none set)"}
                          </span>
                        </label>
                        {identities.map((id) => (
                          <label
                            key={id.id}
                            style={{
                              display: "flex",
                              alignItems: "center",
                              gap: 6,
                              fontSize: 12,
                              cursor: "pointer",
                            }}
                          >
                            <input
                              type="radio"
                              name={`remote-id-${r.name}`}
                              checked={
                                owningRepo.remote_identity_overrides?.[r.name] ===
                                id.id
                              }
                              onChange={() => handleSetRemoteOverride(r.name, id.id)}
                              disabled={busy}
                            />
                            <span style={{ flex: 1 }}>
                              {id.display_name}{" "}
                              <PrivateEmail>
                                <code
                                  style={{
                                    fontSize: 10,
                                    color: "var(--text-muted)",
                                  }}
                                >
                                  {id.email}
                                </code>
                              </PrivateEmail>
                            </span>
                          </label>
                        ))}
                      </div>
                    )}
                  </section>
                ))}
              <div className={styles.addRemoteCard}>
                <strong style={{ fontSize: 12 }}>Add a new remote</strong>
                <div className={styles.addRemoteRow}>
                  <input
                    placeholder="Name (e.g. backup)"
                    value={newRemoteName}
                    onChange={(e) => setNewRemoteName(e.target.value)}
                    spellCheck={false}
                    disabled={busy}
                  />
                  <input
                    placeholder="URL (https://… or git@…)"
                    value={newRemoteUrl}
                    onChange={(e) => setNewRemoteUrl(e.target.value)}
                    spellCheck={false}
                    disabled={busy}
                  />
                  <button
                    type="button"
                    className={`${styles.btn} ${styles.btnPrimary}`}
                    disabled={
                      busy || !newRemoteName.trim() || !newRemoteUrl.trim()
                    }
                    onClick={handleAddRemote}
                  >
                    Add remote
                  </button>
                </div>
              </div>
            </>
          )}

          {tab === "ignored" && (
            <>
              <div className={styles.subTabs} role="tablist">
                <button
                  type="button"
                  role="tab"
                  className={`${styles.subTab} ${ignoredSubTab === "gitignore" ? styles.subTabActive : ""}`}
                  onClick={() => setIgnoredSubTab("gitignore")}
                >
                  <code>.gitignore</code>
                  <span className={styles.subTabHint}>versioned</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  className={`${styles.subTab} ${ignoredSubTab === "private" ? styles.subTabActive : ""}`}
                  onClick={() => setIgnoredSubTab("private")}
                >
                  Private exclude list
                  {(owningRepo?.excluded_paths ?? []).length > 0 && (
                    <span className={styles.subTabCount}>
                      {owningRepo!.excluded_paths.length}
                    </span>
                  )}
                  <span className={styles.subTabHint}>local only</span>
                </button>
              </div>

              {ignoredSubTab === "gitignore" && (
                <section style={{ display: "flex", flexDirection: "column", gap: "var(--space-2)" }}>
                  <div className={styles.hint}>
                    Committed and shared with everyone who clones the repo.
                    One pattern per line; <code>#</code> starts a comment.
                  </div>
                  <textarea
                    value={gitignore}
                    onChange={(e) => setGitignore(e.target.value)}
                    spellCheck={false}
                    style={{
                      width: "100%",
                      minHeight: 240,
                      maxHeight: 420,
                      fontFamily: "var(--font-mono)",
                      fontSize: 11,
                      padding: 8,
                      resize: "vertical",
                    }}
                    disabled={busy}
                    placeholder="# one pattern per line, e.g.&#10;node_modules/&#10;.env"
                  />
                  <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                    <button
                      type="button"
                      className={styles.tinyBtn}
                      disabled={busy || !gitignoreDirty}
                      onClick={() => setGitignore(gitignoreInitial)}
                    >
                      Revert
                    </button>
                    <button
                      type="button"
                      className={`${styles.tinyBtn} ${styles.btnPrimary}`}
                      disabled={busy || !gitignoreDirty}
                      onClick={handleSaveGitignore}
                    >
                      Save <code>.gitignore</code>
                    </button>
                  </div>
                </section>
              )}

              {ignoredSubTab === "private" && (
                <section style={{ display: "flex", flexDirection: "column", gap: "var(--space-2)" }}>
                  <div className={styles.hint}>
                    Gitsktop-only filter stored in your config — paths here
                    don't show up in the Changes view on this install but are
                    never written to <code>.gitignore</code>. Invisible to
                    anyone else who clones the repo.
                  </div>
                  {!owningWorkspace ? (
                    <div className={styles.empty} style={{ padding: "var(--space-3)" }}>
                      This repo isn't in any workspace — Gitsktop-only excludes
                      are per-workspace.
                    </div>
                  ) : (
                    <>
                      {(owningRepo?.excluded_paths ?? []).length === 0 && (
                        <div className={styles.empty} style={{ padding: "var(--space-3)" }}>
                          Nothing excluded yet. Right-click a file in Changes →
                          "Exclude from commits…" or add one below.
                        </div>
                      )}
                      {(owningRepo?.excluded_paths ?? []).map((p) => (
                        <div
                          key={p}
                          className={styles.urlRow}
                          style={{ gridTemplateColumns: "1fr auto" }}
                        >
                          <span className={styles.urlValue} title={p}>
                            {p}
                          </span>
                          <button
                            type="button"
                            className={`${styles.tinyBtn} ${styles.tinyBtnDanger}`}
                            disabled={busy}
                            onClick={() => handleRemoveExcludedPath(p)}
                          >
                            Remove
                          </button>
                        </div>
                      ))}
                      <div style={{ display: "flex", gap: 8 }}>
                        <input
                          className={styles.urlInput}
                          style={{ flex: 1 }}
                          placeholder="path relative to repo root, e.g. notes/scratch.md"
                          value={newExcludePath}
                          onChange={(e) => setNewExcludePath(e.target.value)}
                          spellCheck={false}
                          disabled={busy}
                        />
                        <button
                          type="button"
                          className={styles.tinyBtn}
                          disabled={busy || !newExcludePath.trim()}
                          onClick={handleAddExcludedPath}
                        >
                          Add to private list
                        </button>
                      </div>
                    </>
                  )}
                </section>
              )}
            </>
          )}

          {tab === "lfs" && (
            <>
              <div className={styles.hint}>
                Files matching these patterns are committed as small pointers,
                with their content kept in LFS storage. Patterns live in{" "}
                <code>.gitattributes</code>. Tracking a pattern doesn't change
                commits already made.
              </div>
              {lfsError && (
                <div className={styles.empty} style={{ color: "var(--danger)" }}>
                  {lfsError}
                </div>
              )}
              {!lfs && !lfsError && <div className={styles.empty}>Loading…</div>}
              {lfs && (
                <>
                  <div style={{ fontSize: 12 }}>
                    {lfs.installed
                      ? lfs.version
                      : "git-lfs isn't installed on this machine."}
                  </div>
                  {lfs.mismatch === "attributes_without_setup" && (
                    <div className={styles.warnBox}>
                      This repository tracks files with LFS, but it isn't set up
                      in this checkout, so they could be committed whole or never
                      uploaded.
                    </div>
                  )}
                  {lfs.mismatch === "setup_without_attributes" && (
                    <div className={styles.hint}>
                      LFS is set up in this checkout, but nothing is tracked yet.
                    </div>
                  )}
                  {lfs.installed && lfs.mismatch === "attributes_without_setup" && (
                    <div>
                      <button
                        type="button"
                        className={styles.tinyBtn}
                        disabled={busy}
                        onClick={handleLfsSetUp}
                        title="Runs git lfs install --local, which only changes this repository"
                      >
                        Set up for this repository
                      </button>
                    </div>
                  )}
                  {lfs.patterns.length === 0 ? (
                    <div className={styles.empty}>No tracked patterns.</div>
                  ) : (
                    lfs.patterns.map((p) => (
                      <div
                        key={`${p.source}:${p.pattern}`}
                        className={styles.urlRow}
                        style={{ gridTemplateColumns: "1fr auto" }}
                      >
                        <span className={styles.urlValue} title={p.pattern}>
                          {p.pattern}
                        </span>
                        <span style={{ fontSize: 10, color: "var(--text-subtle)" }}>
                          {p.source}
                        </span>
                      </div>
                    ))
                  )}
                </>
              )}
            </>
          )}

          {tab === "gitconfig" && (
            <>
              <div className={styles.hint}>
                For this repository I wish to commit as a specific identity.
                Two layers: <strong>Gitsktop's identity override</strong>{" "}
                (used when you commit through Gitsktop) and{" "}
                <strong>this repo's <code>.git/config</code> user.name +
                user.email</strong> (used by every other client, including a
                terminal). Both can be set independently.
              </div>

              {owningWorkspace && (
                <section style={{ display: "flex", flexDirection: "column", gap: "var(--space-2)" }}>
                  <h3 style={{ fontSize: 12, margin: 0 }}>External editor</h3>
                  <ToolPicker
                    entries={detectedEditors.filter((e) => e.installed)}
                    value={editorOverride}
                    noneLabel={`Use the default (${
                      editorDisplayName(prefs.external_editor) ?? "none set"
                    })`}
                    customValue={customEditor}
                    setCustomValue={setCustomEditor}
                    customPlaceholder="e.g. /opt/myeditor/bin/me --open <PATH>"
                    emptyHint="No editors detected. Pick Custom command to set one manually."
                    onChange={(next) => void handleSetEditorOverride(next)}
                  />
                </section>
              )}

              <section style={{ display: "flex", flexDirection: "column", gap: "var(--space-2)" }}>
                <h3 style={{ fontSize: 12, margin: 0 }}>
                  Gitsktop identity override
                </h3>
                {!owningWorkspace ? (
                  <div className={styles.empty} style={{ padding: "var(--space-3)" }}>
                    Repo isn't in a workspace, so there's nothing to override.
                  </div>
                ) : identities.length === 0 ? (
                  <div className={styles.empty} style={{ padding: "var(--space-3)" }}>
                    No identities yet. Add some from the sidebar identity row.
                  </div>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <label
                      style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, cursor: "pointer" }}
                    >
                      <input
                        type="radio"
                        name="repo-identity-override"
                        checked={!owningRepo?.identity_override_id}
                        onChange={() => handleSetRepoOverride(null)}
                        disabled={busy}
                      />
                      <span>
                        Use workspace default
                        {owningWorkspace.default_identity_id
                          ? ` (${identities.find((i) => i.id === owningWorkspace.default_identity_id)?.display_name ?? "?"})`
                          : " (no default set)"}
                      </span>
                    </label>
                    {identities.map((id) => (
                      <label
                        key={id.id}
                        style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, cursor: "pointer" }}
                      >
                        <input
                          type="radio"
                          name="repo-identity-override"
                          checked={owningRepo?.identity_override_id === id.id}
                          onChange={() => handleSetRepoOverride(id.id)}
                          disabled={busy}
                        />
                        <span style={{ flex: 1 }}>
                          {id.display_name}{" "}
                          <PrivateEmail>
                            <code
                              style={{
                                fontSize: 10,
                                color: "var(--text-muted)",
                              }}
                            >
                              {id.email}
                            </code>
                          </PrivateEmail>
                        </span>
                        <button
                          type="button"
                          className={styles.tinyBtn}
                          onClick={() => fillFromGitsktopIdentity(id)}
                          disabled={busy}
                          title="Copy this identity into the git config fields below"
                        >
                          Copy ↓
                        </button>
                      </label>
                    ))}
                  </div>
                )}
              </section>

              <section style={{ display: "flex", flexDirection: "column", gap: "var(--space-2)" }}>
                <h3 style={{ fontSize: 12, margin: 0 }}>
                  This repository's <code>.git/config</code>
                </h3>
                <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                  Writes <code>user.name</code> and <code>user.email</code> to{" "}
                  <code>.git/config</code> with{" "}
                  <code>git config --local</code> — terminal commits in this
                  repo use these values. Empty fields = unset (falls back to
                  global git config).
                </div>
                {repoUser.shared_across_worktrees && (
                  <div className={styles.warnBox}>
                    <strong>This is a linked worktree.</strong>{" "}
                    <code>--local</code> config is not local to it —{" "}
                    <code>.git/config</code> lives in the main checkout, so
                    saving here also changes
                    {repoUser.sibling_worktrees.length > 0 ? (
                      <>
                        {" "}
                        {repoUser.sibling_worktrees.length === 1
                          ? "the other worktree"
                          : `the other ${repoUser.sibling_worktrees.length} worktrees`}{" "}
                        of this repository:{" "}
                        <code>{repoUser.sibling_worktrees.join(", ")}</code>.
                      </>
                    ) : (
                      " every other worktree of this repository."
                    )}{" "}
                    Gitsktop's own identity override above is per-worktree and
                    is not affected.
                  </div>
                )}
                <div className={styles.urlRow}>
                  <span className={styles.urlLabel}>Name</span>
                  <input
                    className={`${styles.urlValue} ${styles.urlInput}`}
                    value={editName}
                    onChange={(e) => setEditName(e.target.value)}
                    placeholder={repoUser.name ?? "(unset)"}
                    spellCheck={false}
                    disabled={busy}
                  />
                  <span />
                </div>
                <div className={styles.urlRow}>
                  <span className={styles.urlLabel}>Email</span>
                  <input
                    className={`${styles.urlValue} ${styles.urlInput}`}
                    value={editEmail}
                    onChange={(e) => setEditEmail(e.target.value)}
                    placeholder={repoUser.email ?? "(unset)"}
                    spellCheck={false}
                    disabled={busy}
                    type="email"
                  />
                  <span />
                </div>
                <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                  <button
                    type="button"
                    className={`${styles.tinyBtn} ${styles.tinyBtnDanger}`}
                    onClick={handleClearRepoUser}
                    disabled={busy || (!repoUser.name && !repoUser.email)}
                    title="Unsets both keys in this repo's .git/config (falls back to global)"
                  >
                    Clear local
                  </button>
                  <button
                    type="button"
                    className={`${styles.tinyBtn} ${styles.btnPrimary}`}
                    onClick={handleSaveRepoUser}
                    disabled={busy || !repoUserDirty}
                  >
                    Save to <code>.git/config</code>
                  </button>
                </div>
              </section>
            </>
          )}
        </div>
        <footer className={styles.footer}>
          <span className={styles.footerNote}>
            {tab === "remote" &&
              "Changes go straight to .git/config via git remote."}
            {tab === "ignored" && ignoredSubTab === "gitignore" &&
              ".gitignore lives in the repo — every collaborator sees it after they pull."}
            {tab === "ignored" && ignoredSubTab === "private" &&
              "Private excludes live in ~/.config/gitsktop/config.json — only this install honours them."}
            {tab === "lfs" && "Only git lfs install --local is ever run from here."}
            {tab === "gitconfig" &&
              "Resolution order at commit time: repo override → workspace default → .git/config."}
          </span>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnPrimary}`}
            onClick={onClose}
          >
            Done
          </button>
        </footer>
      </div>
    </div>
  );
}
