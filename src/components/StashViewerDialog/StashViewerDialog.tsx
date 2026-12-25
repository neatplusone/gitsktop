import { useEffect, useState } from "react";
import { api } from "../../api";
import { DiffView } from "../DiffView/DiffView";
import { friendlyStashError } from "../../utils/leftStash";
import type { FileDiff, StashEntry } from "../../types";
import styles from "./StashViewerDialog.module.css";

interface Props {
  /** The stash being inspected; null keeps the dialog unmounted. */
  stash: StashEntry | null;
  repoPath: string | null;
  onClose: () => void;
  /** Called after a successful Apply/Pop so the parent can refresh. */
  onChanged: () => Promise<void> | void;
}

/**
 * Read-only look inside a stash before deciding to pop/apply/drop it —
 * stacked DiffViews per touched file. Lifted to Toolbar (modal-overlap
 * pattern): the StashPopover closes before this mounts.
 */
export function StashViewerDialog({ stash, repoPath, onClose, onChanged }: Props) {
  const [files, setFiles] = useState<FileDiff[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"pop" | "apply" | null>(null);

  useEffect(() => {
    if (!stash || !repoPath) return;
    let cancelled = false;
    setFiles(null);
    setLoadError(null);
    setActionError(null);
    api
      .stashShow(repoPath, stash.sha)
      .then((f) => {
        if (!cancelled) setFiles(f);
      })
      .catch((e) => {
        if (!cancelled) setLoadError(String(e));
      });
    return () => {
      cancelled = true;
    };
  }, [stash, repoPath]);

  useEffect(() => {
    if (!stash) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [stash, onClose]);

  if (!stash) return null;

  const runAction = async (kind: "pop" | "apply") => {
    if (!repoPath) return;
    setBusy(kind);
    setActionError(null);
    try {
      // By sha, not by stash.idx: this dialog can stay open across a
      // focus refresh that renumbers the list.
      if (kind === "pop") await api.stashPop(repoPath, stash.sha);
      else await api.stashApply(repoPath, stash.sha);
      await onChanged();
      onClose();
    } catch (e) {
      // Conflicted pops leave the conflicts in the tree AND keep the
      // stash — surface that, refresh, and keep the dialog open so the
      // message is read.
      setActionError(friendlyStashError(e));
      await onChanged();
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className={styles.backdrop} onClick={onClose}>
      <div
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-labelledby="stash-viewer-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className={styles.header}>
          <h2 id="stash-viewer-title" className={styles.title}>
            {stash.label}
            {stash.branch ? ` · ${stash.branch}` : ""}
          </h2>
          <div className={styles.subtitle} title={stash.message}>
            {stash.message}
          </div>
        </div>
        <div className={styles.body}>
          {loadError && <div className={styles.error}>{loadError}</div>}
          {!loadError && files === null && (
            <div className={styles.notice}>Loading stash contents…</div>
          )}
          {files !== null && files.length === 0 && (
            <div className={styles.notice}>
              This stash has no textual changes to show.
            </div>
          )}
          {files?.map((f) => (
            <div key={f.path} className={styles.fileBlock}>
              <DiffView file={f} />
            </div>
          ))}
        </div>
        {actionError && <div className={styles.error}>{actionError}</div>}
        <div className={styles.actions}>
          <button type="button" className={styles.btn} onClick={onClose}>
            Close
          </button>
          <button
            type="button"
            className={styles.btn}
            disabled={busy !== null}
            onClick={() => runAction("apply")}
            title="Apply the changes and keep the stash entry"
          >
            {busy === "apply" ? "Applying…" : "Apply"}
          </button>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnPrimary}`}
            disabled={busy !== null}
            onClick={() => runAction("pop")}
            title="Apply the changes and remove the stash entry"
          >
            {busy === "pop" ? "Popping…" : "Pop"}
          </button>
        </div>
      </div>
    </div>
  );
}
