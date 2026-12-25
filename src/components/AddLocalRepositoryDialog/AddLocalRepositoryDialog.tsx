import { useEffect, useState } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { api, appErrorMessage, parseAppError, type ParsedAppError } from "../../api";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import { usePreferences } from "../../contexts/PreferencesContext";
import { WorkspacePicker } from "../WorkspacePicker";
import type { Uuid } from "../../types";
import styles from "./AddLocalRepositoryDialog.module.css";
import { useEscapeKey } from "../../hooks/useEscapeKey";

interface Props {
  open: boolean;
  onClose: () => void;
  onAdded: (absolutePath: string, workspaceId: Uuid) => void;
  /** From `gitsktop open <path>`. Fills the field; adding still takes a click. */
  seedPath?: string | null;
  onSeedConsumed?: () => void;
}

export function AddLocalRepositoryDialog({
  open,
  onClose,
  onAdded,
  seedPath,
  onSeedConsumed,
}: Props) {
  const { workspaces, activeWorkspaceId, ensureWorkspace, refresh } =
    useWorkspaces();
  const { prefs } = usePreferences();
  const [path, setPath] = useState("");
  const [workspaceId, setWorkspaceId] = useState<Uuid | "auto">(
    activeWorkspaceId ?? "auto"
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ParsedAppError | null>(null);

  useEffect(() => {
    if (!open) return;
    setPath("");
    setError(null);
    setBusy(false);
    setWorkspaceId(activeWorkspaceId ?? "auto");
  }, [open, activeWorkspaceId]);

  // After the reset above, so it wins on the render that opens the dialog.
  useEffect(() => {
    if (!open || !seedPath || busy) return;
    setPath(seedPath);
    setError(null);
    onSeedConsumed?.();
  }, [open, seedPath, busy, onSeedConsumed]);

  useEscapeKey(open && !busy, onClose);

  if (!open) return null;

  const handleBrowse = async () => {
    const sel = await openDialog({
      directory: true,
      multiple: false,
      title: "Pick an existing git repository",
    });
    if (sel && typeof sel === "string") setPath(sel);
  };

  const attachToWorkspace = async (absolutePath: string) => {
    const ws =
      workspaceId === "auto" ? await ensureWorkspace() : { id: workspaceId };
    await api.addRepoToWorkspace(ws.id, absolutePath);
    await refresh();
    onAdded(absolutePath, ws.id);
    onClose();
  };

  const handleAdd = async () => {
    if (!path.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await attachToWorkspace(path.trim());
    } catch (e) {
      setError(parseAppError(e));
    } finally {
      setBusy(false);
    }
  };

  // Recovery path when the chosen folder is a real directory but has no
  // `.git`. Init the repo in place, then re-run the add. `init_repo` is
  // idempotent — if a concurrent process already initialised it, the
  // attach still succeeds.
  const handleInitAndAdd = async () => {
    if (!path.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const canon = await api.initRepo(path.trim());
      await attachToWorkspace(canon);
    } catch (e) {
      setError(parseAppError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.backdrop} onClick={() => !busy && onClose()}>
      <div
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-labelledby="add-local-title"
        onClick={(e) => e.stopPropagation()}
      >
        <header className={styles.header}>
          <h2 id="add-local-title" className={styles.title}>
            Add an existing local repository
          </h2>
        </header>
        <div className={styles.body}>
          <p className={styles.hint}>
            Point Gitsktop at a folder that's already a git repository.
            Nothing on disk changes.
          </p>
          <div className={styles.row}>
            <label className={styles.label} htmlFor="add-local-ws">
              Add to workspace
            </label>
            <WorkspacePicker
              id="add-local-ws"
              workspaces={workspaces}
              value={workspaceId}
              onChange={setWorkspaceId}
              activeWorkspaceId={activeWorkspaceId}
              disabled={busy}
            />
          </div>
          <div className={styles.row}>
            <label className={styles.label} htmlFor="add-local-path">
              Local path
            </label>
            <div className={styles.pathRow}>
              <input
                id="add-local-path"
                className={styles.input}
                value={path}
                onChange={(e) => setPath(e.target.value)}
                placeholder="/home/you/Code/my-project"
                spellCheck={false}
                disabled={busy}
              />
              <button
                type="button"
                className={styles.btn}
                onClick={handleBrowse}
                disabled={busy}
              >
                Choose folder…
              </button>
            </div>
          </div>
          {error && <div className={styles.error}>{appErrorMessage(error)}</div>}
          {error?.kind === "not_a_git_repository" && (
            <div className={styles.recover}>
              <div className={styles.recoverTitle}>
                This folder isn't a git repository yet.
              </div>
              <div className={styles.recoverBody}>
                Initialize a new git repository here and add it to the
                workspace? Nothing else on disk is touched.
              </div>
              {prefs.hint_mode && (
                <div className={styles.cmdHint}>git init {error.path}</div>
              )}
              <div className={styles.recoverActions}>
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnPrimary}`}
                  onClick={handleInitAndAdd}
                  disabled={busy}
                >
                  {busy ? "Initializing…" : "Initialize and add"}
                </button>
              </div>
            </div>
          )}
        </div>
        <footer className={styles.footer}>
          <button
            type="button"
            className={styles.btn}
            onClick={onClose}
            disabled={busy}
          >
            Cancel
          </button>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnPrimary}`}
            onClick={handleAdd}
            disabled={busy || !path.trim()}
          >
            {busy ? "Adding…" : "Add repository"}
          </button>
        </footer>
      </div>
    </div>
  );
}
