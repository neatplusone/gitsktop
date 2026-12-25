import { useCallback, useEffect, useState } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { api, appErrorMessage } from "../../api";
import type { WorktreeEntry } from "../../types";
import { usePreferences } from "../../contexts/PreferencesContext";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import { useToast } from "../../contexts/ToastContext";
import { validateRefName } from "../../utils/refName";
import { basename, joinRepoPath } from "../../utils/path";
import styles from "./WorktreesDialog.module.css";
import { useEscapeKey } from "../../hooks/useEscapeKey";
import { TextBox } from "../TextBox/TextBox";

/**
 * Manage a repository's worktrees — additional checkouts of the same repo,
 * so you can build one branch while reviewing another without stashing.
 *
 * The payoff specific to Gitsktop: a worktree added to a workspace is its
 * own `WorkspaceRepo` row, so it gets its own identity override. The main
 * checkout can commit as your work address while a review worktree of the
 * same repository commits as your personal one — which neither GitHub
 * Desktop nor Desktop Plus can do, because both key identity on the
 * repository rather than the checkout.
 */
export function WorktreesDialog({
  open,
  repoPath,
  onClose,
  onChanged,
}: {
  open: boolean;
  repoPath: string | null;
  onClose: () => void;
  onChanged: () => void;
}) {
  const { prefs } = usePreferences();
  const {
    activeWorkspaceId,
    activeWorkspace,
    addRepoToWorkspaceById,
    removeRepoFromWorkspace,
    refresh,
  } = useWorkspaces();
  const { showError } = useToast();

  const [list, setList] = useState<WorktreeEntry[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  // Add form.
  const [adding, setAdding] = useState(false);
  const [newPath, setNewPath] = useState("");
  const [newBranch, setNewBranch] = useState("");
  const [addToWorkspace, setAddToWorkspace] = useState(true);

  const load = useCallback(async () => {
    if (!repoPath) return;
    try {
      setList(await api.listWorktrees(repoPath));
      setLoadError(null);
    } catch (e) {
      setList(null);
      setLoadError(appErrorMessage(e));
    }
  }, [repoPath]);

  useEffect(() => {
    if (!open) return;
    setAdding(false);
    setNewPath("");
    setNewBranch("");
    void load();
  }, [open, load]);

  useEscapeKey(open && !busy, onClose);

  if (!open || !repoPath) return null;

  const branchError = newBranch.trim()
    ? validateRefName(newBranch, "branch")
    : null;
  const canAdd = !!newPath.trim() && !!newBranch.trim() && !branchError;

  const chooseFolder = async () => {
    const picked = await openDialog({
      directory: true,
      multiple: false,
      title: "Where should the new worktree live?",
    });
    if (typeof picked === "string") {
      // The picker returns a parent; the worktree goes in a new directory
      // under it named after the branch, which is what people expect and
      // what `git worktree add` requires (the path must not exist).
      // joinRepoPath, not a hardcoded "/": a Windows picker returns
      // `C:\dev`, and `C:\dev/review` is a different string from the
      // `C:\dev\review` the backend canonicalizes and stores — which
      // would make every WorkspaceRepo lookup miss, and silently cost the
      // per-worktree identity this feature exists for.
      const leaf = newBranch.trim().replace(/[\\/]/g, "-") || "worktree";
      setNewPath(joinRepoPath(picked, leaf));
    }
  };

  const handleAdd = async () => {
    if (!canAdd) return;
    setBusy("add");
    const target = newPath.trim();
    try {
      await api.addWorktree(repoPath, target, newBranch.trim(), null);
    } catch (e) {
      showError(`Couldn't create the worktree: ${appErrorMessage(e)}`);
      setBusy(null);
      return;
    }
    // The worktree now exists. Everything below is follow-up, and must not
    // be reported as a creation failure — doing so left the form filled in
    // with a path whose obvious retry then failed with "already exists".
    setAdding(false);
    setNewPath("");
    setNewBranch("");
    await load();
    onChanged();
    if (addToWorkspace && activeWorkspaceId) {
      try {
        // Registering it as its own row is what unlocks a per-worktree
        // identity — see the note at the top of this file.
        await addRepoToWorkspaceById(activeWorkspaceId, target);
        await refresh();
      } catch (e) {
        showError(
          `The worktree was created, but adding it to this workspace failed: ${appErrorMessage(e)}`
        );
      }
    }
    setBusy(null);
  };

  /** Does this workspace have a row pointing at `p`? Paths are compared
   *  after normalising separators, since config stores a canonicalized
   *  path and git reports its own. */
  const workspaceRowFor = (p: string) =>
    (activeWorkspace?.repositories ?? []).find(
      (r) => r.path.replace(/\\/g, "/") === p.replace(/\\/g, "/")
    );

  const handleRemove = async (w: WorktreeEntry, force: boolean) => {
    setBusy(w.path);
    try {
      await api.removeWorktree(repoPath, w.path, force);
      // The dialog offers to add a new worktree to the workspace, so it
      // owes the reverse: leaving the row behind points the sidebar at a
      // directory that no longer exists, and if it was active every
      // subsequent repo query targets it.
      const row = workspaceRowFor(w.path);
      if (row && activeWorkspaceId) {
        await removeRepoFromWorkspace(activeWorkspaceId, row.path);
        await refresh();
      }
      await load();
      onChanged();
    } catch (e) {
      const msg = appErrorMessage(e);
      // git's refusal on a dirty worktree is the guard rail, so it is
      // offered as a decision rather than swallowed or auto-forced.
      if (!force && /contains modified or untracked files|not empty/i.test(msg)) {
        if (
          window.confirm(
            `${basename(w.path)} has uncommitted changes.\n\nRemove it anyway? Those changes are not recoverable.`
          )
        ) {
          await handleRemove(w, true);
          return;
        }
      } else {
        showError(`Couldn't remove the worktree: ${msg}`);
      }
    } finally {
      setBusy(null);
    }
  };

  const handlePrune = async () => {
    setBusy("prune");
    try {
      await api.pruneWorktrees(repoPath);
      await load();
      onChanged();
    } catch (e) {
      showError(`Couldn't prune: ${appErrorMessage(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const hasPrunable = (list ?? []).some((w) => w.is_prunable);

  /** The checkout this dialog was opened on. */
  const isCurrent = (w: WorktreeEntry) =>
    w.path.replace(/\\/g, "/") === (repoPath ?? "").replace(/\\/g, "/");

  return (
    <div
      className={styles.backdrop}
      onClick={() => {
        if (!busy) onClose();
      }}
    >
      <div
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-labelledby="worktrees-title"
        onClick={(e) => e.stopPropagation()}
      >
        <header className={styles.header}>
          <h2 id="worktrees-title" className={styles.title}>
            Worktrees
          </h2>
          <p className={styles.subtitle}>
            Extra checkouts of this repository, so you can work on one branch
            while another stays checked out. Add one to this workspace and it
            gets its own identity, independent of the main checkout.
          </p>
        </header>

        <div className={styles.body}>
          {loadError && <div className={styles.error}>{loadError}</div>}
          {!list && !loadError && (
            <div className={styles.muted}>Loading worktrees…</div>
          )}

          {list?.map((w) => (
            <div key={w.path} className={styles.row}>
              <div className={styles.rowMain}>
                <span className={styles.path} title={w.path}>
                  {basename(w.path)}
                  {w.is_main && <span className={styles.tag}>main</span>}
                  {w.is_locked && (
                    <span
                      className={styles.tag}
                      title={w.lock_reason ?? "Locked"}
                    >
                      locked
                    </span>
                  )}
                  {w.is_prunable && (
                    <span className={`${styles.tag} ${styles.tagWarn}`}>
                      missing
                    </span>
                  )}
                </span>
                <span className={styles.meta}>
                  {w.is_detached
                    ? `detached at ${w.head.slice(0, 7)}`
                    : (w.branch ?? "no branch")}
                  {" · "}
                  {w.path}
                </span>
              </div>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnDanger}`}
                // Two things must not be removable from here. The main
                // checkout, because that is deleting the repository rather
                // than a worktree. And the checkout this dialog is *open
                // on* — git allows a worktree to remove itself, but every
                // command afterwards runs with `-C` pointed at a directory
                // that no longer exists, and the dialog collapses into its
                // load-error state. Creating a worktree makes it active, so
                // this is the common case, not a corner one.
                disabled={w.is_main || isCurrent(w) || busy !== null}
                title={
                  w.is_main
                    ? "The repository's own checkout can't be removed here"
                    : isCurrent(w)
                    ? "This is the checkout you're working in — switch to another repository first"
                    : "Remove this worktree"
                }
                onClick={() => void handleRemove(w, false)}
              >
                {busy === w.path ? "Removing…" : "Remove"}
              </button>
            </div>
          ))}

          {adding ? (
            <div className={styles.addForm}>
              <label className={styles.field}>
                <span className={styles.fieldLabel}>New branch</span>
                <TextBox
                  className={styles.input}
                  value={newBranch}
                  placeholder="e.g. review/pr-42"
                  spellCheck={false}
                  onValueChange={setNewBranch}
                  onEnter={() => {
                    if (canAdd) void handleAdd();
                  }}
                />
              </label>
              {branchError && <div className={styles.error}>{branchError}</div>}
              <label className={styles.field}>
                <span className={styles.fieldLabel}>Location</span>
                <div className={styles.pathRow}>
                  <TextBox
                    className={styles.input}
                    value={newPath}
                    placeholder="A directory that does not exist yet"
                    spellCheck={false}
                    onValueChange={setNewPath}
                    onEnter={() => {
                      if (canAdd) void handleAdd();
                    }}
                  />
                  <button
                    type="button"
                    className={styles.btn}
                    onClick={() => void chooseFolder()}
                  >
                    Choose…
                  </button>
                </div>
              </label>
              <label className={styles.checkRow}>
                <input
                  type="checkbox"
                  checked={addToWorkspace}
                  onChange={(e) => setAddToWorkspace(e.target.checked)}
                />
                Add it to this workspace, so it can have its own identity
              </label>
              {prefs.hint_mode && (
                <code className={styles.hint} title="hint mode">
                  {`git worktree add -b ${newBranch.trim() || "<branch>"} ${
                    newPath.trim() || "<path>"
                  }`}
                </code>
              )}
              <div className={styles.formActions}>
                <button
                  type="button"
                  className={styles.btn}
                  onClick={() => setAdding(false)}
                  disabled={busy !== null}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnPrimary}`}
                  onClick={() => void handleAdd()}
                  disabled={!canAdd || busy !== null}
                >
                  {busy === "add" ? "Creating…" : "Create worktree"}
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              className={styles.addBtn}
              onClick={() => setAdding(true)}
              disabled={busy !== null}
            >
              + New worktree…
            </button>
          )}
        </div>

        <footer className={styles.footer}>
          {hasPrunable && (
            <button
              type="button"
              className={styles.btn}
              onClick={() => void handlePrune()}
              disabled={busy !== null}
              title="Drop admin entries for worktrees whose directory is gone"
            >
              {busy === "prune" ? "Pruning…" : "Prune missing"}
            </button>
          )}
          <span className={styles.spacer} />
          <button
            type="button"
            className={styles.btn}
            onClick={onClose}
            disabled={busy !== null}
          >
            Close
          </button>
        </footer>
      </div>
    </div>
  );
}
