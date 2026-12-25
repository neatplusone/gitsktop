import { useEffect, useMemo, useState } from "react";
import { api } from "../../api";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import { useRepo } from "../../contexts/RepoContext";
import type { Workspace } from "../../types";
import styles from "./RemoveRepositoryDialog.module.css";
import { useEscapeKey } from "../../hooks/useEscapeKey";

interface Props {
  open: boolean;
  repoPath: string | null;
  onClose: () => void;
}

/// "Recycle Bin" on Windows, "Trash" everywhere else. Computed from
/// `navigator.platform` since we don't carry the OS through the prefs
/// payload and this is purely a label.
function trashLabel(): string {
  const p =
    typeof navigator !== "undefined"
      ? (navigator.platform || "").toLowerCase()
      : "";
  return p.startsWith("win") ? "Recycle Bin" : "Trash";
}

/// Best-effort folder-name extraction from a full path. Used only for the
/// confirmation prompt — falls back to the full path if there's no
/// separator (already-trimmed name).
function deriveRepoName(p: string): string {
  const trimmed = p.replace(/[\\/]+$/, "");
  const idx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

export function RemoveRepositoryDialog({ open, repoPath, onClose }: Props) {
  const {
    workspaces,
    activeWorkspaceId,
    activeWorkspace,
    activeRepoPath,
    setActiveRepoPath,
    refresh,
  } = useWorkspaces();
  const { refreshAll } = useRepo();

  const [moveToTrash, setMoveToTrash] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setMoveToTrash(false);
      setBusy(false);
      setError(null);
    }
  }, [open]);

  // Which workspaces hold this repo? Used to warn the user when the
  // checkbox is on (we'll have to unlink everywhere — the folder is
  // gone) and when off (we're only unlinking from the current one).
  const containingWorkspaces: Workspace[] = useMemo(() => {
    if (!repoPath) return [];
    return workspaces.filter((w) =>
      w.repositories.some((r) => r.path === repoPath)
    );
  }, [workspaces, repoPath]);

  const otherWorkspaces = useMemo(
    () =>
      containingWorkspaces.filter((w) => w.id !== activeWorkspaceId),
    [containingWorkspaces, activeWorkspaceId]
  );

  // Escape closes when idle.
  useEscapeKey(open && !busy, onClose);

  if (!open || !repoPath) return null;

  const repoName = deriveRepoName(repoPath);
  const trash = trashLabel();

  const handleConfirm = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      if (moveToTrash) {
        // Trash the folder first so we don't end up with stale workspace
        // entries pointing at a path we then couldn't delete.
        await api.deletePathToTrash(repoPath);
        // Then sweep every workspace that referenced this path. The repo
        // no longer exists on disk; orphans in other workspaces would
        // only confuse the user later.
        for (const w of containingWorkspaces) {
          try {
            await api.removeRepoFromWorkspace(w.id, repoPath);
          } catch (e) {
            // Swallow per-workspace errors after the trash succeeded —
            // partial cleanup is still better than leaving the folder
            // alive. Surface the first failure for visibility.
            console.warn(
              "[RemoveRepository] failed to detach from",
              w.name,
              e
            );
          }
        }
      } else {
        // Keep the folder on disk. Only unlink from the active workspace,
        // matching the prior right-click "Remove from workspace" semantics.
        if (!activeWorkspaceId) {
          throw new Error("No active workspace to remove from.");
        }
        await api.removeRepoFromWorkspace(activeWorkspaceId, repoPath);
      }

      if (activeRepoPath === repoPath) setActiveRepoPath(null);
      await refresh();
      await refreshAll();
      onClose();
    } catch (e) {
      setError(String(e));
      setBusy(false);
    }
  };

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
        onClick={(e) => e.stopPropagation()}
      >
        <header className={styles.header}>
          <h2 className={styles.title}>Remove repository</h2>
        </header>

        <div className={styles.body}>
          <p className={styles.prompt}>
            Remove <span className={styles.repoName}>"{repoName}"</span> from
            {activeWorkspace ? ` "${activeWorkspace.name}"` : " this workspace"}
            ?
          </p>
          <div className={styles.pathBlock} title={repoPath}>
            {repoPath}
          </div>

          {moveToTrash ? (
            <div className={styles.note}>
              The folder will be moved to {trash}.
              {otherWorkspaces.length > 0 && (
                <>
                  {" "}
                  This repo is also in{" "}
                  <strong>
                    {otherWorkspaces.map((w) => `"${w.name}"`).join(", ")}
                  </strong>{" "}
                  — those entries will be removed too, since the folder will
                  no longer exist.
                </>
              )}
            </div>
          ) : (
            <div className={styles.note}>
              The folder on disk is untouched.
              {otherWorkspaces.length > 0 && (
                <>
                  {" "}
                  This repo is also in{" "}
                  <strong>
                    {otherWorkspaces.map((w) => `"${w.name}"`).join(", ")}
                  </strong>{" "}
                  — those entries stay.
                </>
              )}
            </div>
          )}

          <label
            className={`${styles.checkboxRow} ${busy ? styles.disabled : ""}`}
          >
            <input
              type="checkbox"
              checked={moveToTrash}
              disabled={busy}
              onChange={(e) => setMoveToTrash(e.target.checked)}
            />
            <span>Also move this folder to {trash}</span>
          </label>

          {error && <div className={styles.error}>{error}</div>}
        </div>

        <footer className={styles.footer}>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnCancel}`}
            onClick={onClose}
            disabled={busy}
          >
            Cancel
          </button>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnConfirm}`}
            onClick={handleConfirm}
            disabled={busy}
          >
            {busy ? "Removing…" : "Remove"}
          </button>
        </footer>
      </div>
    </div>
  );
}
