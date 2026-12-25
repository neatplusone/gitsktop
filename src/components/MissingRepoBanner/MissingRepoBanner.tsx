import { useState } from "react";
import { FolderSearch, GitBranch, RefreshCw, Trash2 } from "lucide-react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { useRepo } from "../../contexts/RepoContext";
import { useUI } from "../../contexts/UIContext";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import styles from "./MissingRepoBanner.module.css";

export function MissingRepoBanner() {
  const { refreshAll } = useRepo();
  const { openClone } = useUI();
  const {
    activeRepoPath,
    activeWorkspaceId,
    relocateActiveRepo,
    removeRepoFromWorkspace,
  } = useWorkspaces();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!activeRepoPath) return null;

  const handleCheckAgain = async () => {
    setBusy(true);
    setError(null);
    try {
      await refreshAll();
    } finally {
      setBusy(false);
    }
  };

  const handleLocate = async () => {
    setError(null);
    const sel = await openDialog({
      directory: true,
      multiple: false,
      title: "Locate the moved repository folder",
    });
    if (typeof sel !== "string") return;
    setBusy(true);
    try {
      await relocateActiveRepo(activeRepoPath, sel);
      await refreshAll();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleCloneAgain = () => {
    openClone();
  };

  const handleRemove = async () => {
    if (!activeWorkspaceId) return;
    setBusy(true);
    setError(null);
    try {
      await removeRepoFromWorkspace(activeWorkspaceId, activeRepoPath);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.wrap} role="alert">
      <div className={styles.card}>
        <h2 className={styles.title}>Can't find this repository</h2>
        <p className={styles.path} title={activeRepoPath}>
          {activeRepoPath}
        </p>
        <p className={styles.body}>
          The folder Gitsktop has on file isn't there anymore. If you moved
          it, point Gitsktop at the new location. If it's coming back, just
          check again. If you deleted it, you can clone a fresh copy or
          remove it from this workspace.
        </p>
        <div className={styles.actions}>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnPrimary}`}
            onClick={handleCheckAgain}
            disabled={busy}
          >
            <RefreshCw size={14} aria-hidden />
            <span>Check again</span>
          </button>
          <button
            type="button"
            className={styles.btn}
            onClick={handleLocate}
            disabled={busy}
          >
            <FolderSearch size={14} aria-hidden />
            <span>Locate…</span>
          </button>
          <button
            type="button"
            className={styles.btn}
            onClick={handleCloneAgain}
            disabled={busy}
          >
            <GitBranch size={14} aria-hidden />
            <span>Clone again…</span>
          </button>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnDanger}`}
            onClick={handleRemove}
            disabled={busy || !activeWorkspaceId}
          >
            <Trash2 size={14} aria-hidden />
            <span>Remove from workspace</span>
          </button>
        </div>
        {error && <pre className={styles.error}>{error}</pre>}
      </div>
    </div>
  );
}
