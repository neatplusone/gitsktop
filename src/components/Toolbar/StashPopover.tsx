import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../api";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import { useRepo } from "../../contexts/RepoContext";
import { usePreferences } from "../../contexts/PreferencesContext";
import { friendlyStashError } from "../../utils/leftStash";
import type { StashEntry } from "../../types";
import { formatAbsolute, displayTime } from "../../utils/time";
import styles from "./StashPopover.module.css";
import { useEscapeKey } from "../../hooks/useEscapeKey";

interface Props {
  anchor: DOMRect;
  onClose: () => void;
  /** Fires when the user clicks "+ Stash current changes…". Parent should
   * open its own PromptModal — keeping it at a higher level lets the
   * popover unmount cleanly so the two never overlap. */
  onCreateNew: () => void;
  /** Fires when the user clicks "View" on a stash row. Parent lifts the
   * StashViewerDialog (same modal-overlap pattern as create). */
  onRequestView: (stash: StashEntry) => void;
  /** Fires when the user clicks "Rename". Same modal-overlap pattern as
   * create and view — the parent owns the PromptModal. */
  onRequestRename: (stash: StashEntry) => void;
}

export function StashPopover({
  anchor,
  onClose,
  onCreateNew,
  onRequestView,
  onRequestRename,
}: Props) {
  const { activeRepoPath } = useWorkspaces();
  const { stashes, loadingStashes, refreshAll, refreshStashes } = useRepo();
  const { prefs } = usePreferences();
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    refreshStashes();
  }, [refreshStashes]);

  // Escape and outside-click used to share one effect. Escape moved to the
  // hook for its IME guard; the effect below keeps the click half.
  useEscapeKey(true, onClose);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const t = e.target as HTMLElement;
      if (ref.current && ref.current.contains(t)) return;
      if (t.closest("[data-stash-trigger]")) return;
      onClose();
    };
    document.addEventListener("mousedown", onDown);
    return () => {
      document.removeEventListener("mousedown", onDown);
    };
  }, [onClose]);

  const filtered = useMemo(() => {
    const q = filter.toLowerCase().trim();
    if (!q) return stashes;
    return stashes.filter(
      (s) =>
        s.message.toLowerCase().includes(q) ||
        s.label.toLowerCase().includes(q) ||
        (s.branch && s.branch.toLowerCase().includes(q))
    );
  }, [stashes, filter]);

  // Handlers take the entry, not its row index: `stash@{n}` renumbers
  // whenever anything else pushes or drops a stash, so the sha is the only
  // stable way to name the one the user clicked.
  const handlePop = async (s: StashEntry) => {
    if (!activeRepoPath) return;
    setBusy(s.sha);
    setError(null);
    try {
      await api.stashPop(activeRepoPath, s.sha);
      await refreshAll();
    } catch (e) {
      // A conflicted pop leaves the conflicts in the tree and keeps the
      // stash — say so, and refresh so the Conflicts section appears.
      setError(friendlyStashError(e));
      await refreshAll();
    } finally {
      setBusy(null);
    }
  };

  const handleApply = async (s: StashEntry) => {
    if (!activeRepoPath) return;
    setBusy(s.sha);
    setError(null);
    try {
      await api.stashApply(activeRepoPath, s.sha);
      await refreshAll();
    } catch (e) {
      setError(friendlyStashError(e));
      await refreshAll();
    } finally {
      setBusy(null);
    }
  };

  const handleDrop = async (s: StashEntry) => {
    if (!activeRepoPath) return;
    if (
      prefs.confirm_discard_stash &&
      // Name the stash by its content and sha, not by stash@{n} — that
      // position is exactly what can have shifted since the list was read.
      !window.confirm(
        `Drop "${s.message}" (${s.sha.slice(0, 7)})? This cannot be undone.`
      )
    ) {
      return;
    }
    setBusy(s.sha);
    setError(null);
    try {
      await api.stashDrop(activeRepoPath, s.sha);
      await refreshStashes();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(null);
    }
  };

  const top = anchor.bottom + 4;
  const left = Math.max(8, anchor.left);

  return (
    <div
      ref={ref}
      className={styles.popover}
      style={{ top, left }}
      role="dialog"
      aria-label="Stashes"
    >
      <div className={styles.filterRow}>
        <input
          className={styles.filterInput}
          placeholder="Filter stashes…"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          autoFocus
          spellCheck={false}
        />
      </div>
      {error && <div className={styles.error}>{error}</div>}
      <div className={styles.list}>
        {loadingStashes && <div className={styles.loading}>Loading stashes…</div>}
        {!loadingStashes && filtered.length === 0 && (
          <div className={styles.empty}>
            {filter ? "No stashes match." : "No stashes."}
          </div>
        )}
        {!loadingStashes &&
          filtered.map((s) => (
            <div key={s.sha} className={styles.item}>
              <div className={styles.itemBody}>
                <span className={styles.label} title={s.label}>
                  {s.label}
                  {s.branch ? ` · ${s.branch}` : ""}
                  {s.created_at && (
                    <span
                      className={styles.age}
                      title={formatAbsolute(s.created_at) ?? undefined}
                    >
                      {" · "}
                      {displayTime(s.created_at)}
                    </span>
                  )}
                </span>
                <span className={styles.message} title={s.message}>
                  {s.message}
                </span>
              </div>
              <div className={styles.actions}>
                <button
                  type="button"
                  className={styles.actionBtn}
                  disabled={busy !== null}
                  onClick={() => {
                    onClose();
                    onRequestView(s);
                  }}
                  title="Inspect the stash's changes before deciding"
                >
                  View
                </button>
                <button
                  type="button"
                  className={styles.actionBtn}
                  disabled={busy !== null}
                  onClick={() => handlePop(s)}
                  title="Apply and remove from stash list"
                >
                  Pop
                </button>
                <button
                  type="button"
                  className={styles.actionBtn}
                  disabled={busy !== null}
                  onClick={() => handleApply(s)}
                  title="Apply and keep in stash list"
                >
                  Apply
                </button>
                <button
                  type="button"
                  className={styles.actionBtn}
                  disabled={busy !== null}
                  onClick={() => {
                    onClose();
                    onRequestRename(s);
                  }}
                  title="Give this stash a message you'll recognise later"
                >
                  Rename
                </button>
                <button
                  type="button"
                  className={`${styles.actionBtn} ${styles.dangerBtn}`}
                  disabled={busy !== null}
                  onClick={() => handleDrop(s)}
                  title="Discard this stash"
                >
                  Drop
                </button>
              </div>
            </div>
          ))}
      </div>
      <div className={styles.footer}>
        <button
          type="button"
          className={styles.footerBtn}
          onClick={() => {
            onClose();
            onCreateNew();
          }}
        >
          + Stash current changes…
        </button>
      </div>
    </div>
  );
}
