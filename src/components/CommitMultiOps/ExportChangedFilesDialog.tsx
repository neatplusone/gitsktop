import { useEffect, useState } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { openPath } from "@tauri-apps/plugin-opener";
import { api } from "../../api";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import { usePreferences } from "../../contexts/PreferencesContext";
import type { CommitSummary, ExportReport } from "../../types";
import styles from "./CommitMultiOps.module.css";
import local from "./ExportChangedFilesDialog.module.css";
import { useEscapeKey } from "../../hooks/useEscapeKey";

interface Props {
  open: boolean;
  /** Selected commits in log order (oldest first), or null when closed. */
  commits: CommitSummary[] | null;
  onClose: () => void;
}

export function ExportChangedFilesDialog({ open, commits, onClose }: Props) {
  const { activeRepoPath } = useWorkspaces();
  const { prefs } = usePreferences();
  const [dest, setDest] = useState("");
  const [writeNotes, setWriteNotes] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ExportReport | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setBusy(false);
    setResult(null);
    setWriteNotes(false);
    api
      .getLastExportTargetDir()
      .then((p) => setDest(p ?? ""))
      .catch(() => setDest(""));
  }, [open]);

  useEscapeKey(open && !busy, onClose);

  if (!open || !commits || commits.length === 0) return null;

  const oldest = commits[0];
  const newest = commits[commits.length - 1];
  const range =
    commits.length === 1
      ? oldest.short_sha
      : `${oldest.short_sha} … ${newest.short_sha}`;

  const chooseDir = async () => {
    const sel = await openDialog({
      directory: true,
      multiple: false,
      title: "Choose export destination folder",
      defaultPath: dest || undefined,
    });
    if (typeof sel === "string") setDest(sel);
  };

  const run = async () => {
    if (!activeRepoPath || !dest.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const summary = await api.exportChangedFiles(
        activeRepoPath,
        commits.map((c) => c.sha),
        dest.trim(),
        writeNotes
      );
      setResult(summary);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const hint = prefs.hint_mode
    ? `git -C <repo> show --name-status -M ${commits
        .map((c) => c.short_sha)
        .join(" ")} | cp into ${dest || "<dest>"}`
    : null;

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
          <h2 className={styles.title}>
            Export changed files from {commits.length}{" "}
            {commits.length === 1 ? "commit" : "commits"}
          </h2>
          <div className={styles.subtitle}>
            Copies the working-tree state of every file touched by these
            commits into a folder for manual patching elsewhere.
          </div>
        </header>

        <div className={styles.body}>
          <div className={styles.sectionLabel}>
            Commits ({commits.length}, oldest first)
          </div>
          <div className={local.commitsSummary} title={range}>
            {range}
          </div>

          {!result && (
            <>
              <div className={styles.sectionLabel}>Destination folder</div>
              <div className={local.destRow}>
                <input
                  type="text"
                  className={`${styles.input} ${local.destInput}`}
                  placeholder="/path/to/folder"
                  value={dest}
                  onChange={(e) => setDest(e.target.value)}
                  spellCheck={false}
                  disabled={busy}
                />
                <button
                  type="button"
                  className={local.chooseBtn}
                  onClick={chooseDir}
                  disabled={busy}
                >
                  Choose…
                </button>
              </div>

              <label className={local.checkboxRow}>
                <input
                  type="checkbox"
                  checked={writeNotes}
                  onChange={(e) => setWriteNotes(e.target.checked)}
                  disabled={busy}
                />
                Also write PATCH-NOTES.md
              </label>
              <div className={local.checkboxHint}>
                Sidecar with commit subjects + SHAs and a per-action file list
                (modified · added · renamed · deleted). Useful when handing the
                folder off to someone else — or to your future self.
              </div>
            </>
          )}

          {result && (
            <div className={local.resultPanel}>
              <div className={local.resultHeadline}>
                Exported {result.copied}{" "}
                {result.copied === 1 ? "file" : "files"} to {result.dest}
              </div>
              {result.renames > 0 && (
                <div className={local.resultLine}>
                  · {result.renames}{" "}
                  {result.renames === 1 ? "rename" : "renames"}
                </div>
              )}
              {result.skipped > 0 && (
                <div className={local.resultLine}>
                  · {result.skipped} skipped (absent in working tree)
                </div>
              )}
              {result.deletes > 0 && (
                <div className={local.resultLineWarn}>
                  · {result.deletes}{" "}
                  {result.deletes === 1 ? "deletion" : "deletions"} noted (not
                  copied — remove these in the target repo)
                </div>
              )}
              {result.errors.length > 0 && (
                <div className={local.resultLineErr}>
                  · {result.errors.length} errors
                </div>
              )}
              {result.notesPath && (
                <div className={local.resultLine}>
                  · PATCH-NOTES.md written
                </div>
              )}
            </div>
          )}

          {hint && !result && <pre className={local.hint}>{hint}</pre>}
          {error && <div className={styles.error}>{error}</div>}
        </div>

        <footer className={styles.footer}>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnCancel}`}
            onClick={onClose}
            disabled={busy}
          >
            {result ? "Close" : "Cancel"}
          </button>
          {result ? (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnPrimary}`}
              onClick={() => {
                void openPath(result.dest);
              }}
            >
              Open destination
            </button>
          ) : (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnPrimary}`}
              onClick={run}
              disabled={busy || !dest.trim()}
            >
              {busy ? "Exporting…" : "Export"}
            </button>
          )}
        </footer>
      </div>
    </div>
  );
}
