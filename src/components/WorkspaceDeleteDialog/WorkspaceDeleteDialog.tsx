import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../api";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import { useToast } from "../../contexts/ToastContext";
import type { Workspace, WorkspaceRepo } from "../../types";
import styles from "./WorkspaceDeleteDialog.module.css";
import { useEscapeKey } from "../../hooks/useEscapeKey";

interface Props {
  open: boolean;
  workspaceId: string | null;
  onClose: () => void;
}

/// "Recycle Bin" on Windows, "Trash" everywhere else. Matches the label
/// used by RemoveRepositoryDialog so the user sees one consistent term.
function trashLabel(): string {
  const p =
    typeof navigator !== "undefined"
      ? (navigator.platform || "").toLowerCase()
      : "";
  return p.startsWith("win") ? "Recycle Bin" : "Trash";
}

function basename(p: string): string {
  const trimmed = p.replace(/[\\/]+$/, "");
  const idx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

interface RowState {
  path: string;
  name: string;
  /** Other workspaces (excluding the one being deleted) that reference
   *  this repo path. If non-empty, the trash checkbox is force-off and
   *  disabled — trashing would orphan the other workspaces' entries. */
  sharedWith: Workspace[];
}

export function WorkspaceDeleteDialog({ open, workspaceId, onClose }: Props) {
  const { workspaces, refresh } = useWorkspaces();
  const { showError } = useToast();
  const [trashChecks, setTrashChecks] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [partialFailures, setPartialFailures] = useState<string[]>([]);
  // Last exclusive row the user toggled. Used as the anchor for
  // shift-click range selection.
  const lastClickedPathRef = useRef<string | null>(null);
  // Ref for the master checkbox so we can set its `indeterminate`
  // property (HTML has no `indeterminate` attribute — it's DOM-only).
  const masterCheckboxRef = useRef<HTMLInputElement | null>(null);

  const target: Workspace | null = useMemo(
    () => workspaces.find((w) => w.id === workspaceId) ?? null,
    [workspaces, workspaceId]
  );

  const rows: RowState[] = useMemo(() => {
    if (!target) return [];
    return target.repositories.map((r: WorkspaceRepo) => {
      const sharedWith = workspaces.filter(
        (w) =>
          w.id !== target.id && w.repositories.some((rr) => rr.path === r.path)
      );
      return {
        path: r.path,
        name: basename(r.path),
        sharedWith,
      };
    });
  }, [workspaces, target]);

  // Reset state when the dialog opens (or the target changes). Pre-check
  // trash for repos exclusive to this workspace; leave shared repos
  // unchecked AND disabled (handled in the JSX).
  useEffect(() => {
    if (!open) {
      setTrashChecks({});
      setBusy(false);
      setError(null);
      setPartialFailures([]);
      return;
    }
    if (!target) return;
    const initial: Record<string, boolean> = {};
    for (const row of rows) {
      initial[row.path] = row.sharedWith.length === 0;
    }
    setTrashChecks(initial);
    setError(null);
    setPartialFailures([]);
    lastClickedPathRef.current = null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, target?.id]);

  // Escape closes when idle.
  useEscapeKey(open && !busy, onClose);

  const exclusiveRows = rows.filter((r) => r.sharedWith.length === 0);
  const exclusiveCount = exclusiveRows.length;
  const sharedCount = rows.length - exclusiveCount;
  const checkedCount = rows.filter((r) => trashChecks[r.path]).length;
  const exclusiveCheckedCount = exclusiveRows.filter(
    (r) => trashChecks[r.path]
  ).length;
  const allExclusiveChecked =
    exclusiveCount > 0 && exclusiveCheckedCount === exclusiveCount;
  const someExclusiveChecked =
    exclusiveCheckedCount > 0 && exclusiveCheckedCount < exclusiveCount;

  // Drive the master checkbox's `indeterminate` DOM property — HTML
  // has no attribute equivalent so React's `checked` prop can't express
  // tri-state on its own. Must sit above the early-return guard or hook
  // count diverges between closed/open renders.
  useEffect(() => {
    if (masterCheckboxRef.current) {
      masterCheckboxRef.current.indeterminate = someExclusiveChecked;
    }
  }, [someExclusiveChecked]);

  if (!open || !target) return null;

  const trash = trashLabel();

  const toggleAllExclusive = (next: boolean) => {
    setTrashChecks((prev) => {
      const merged = { ...prev };
      for (const row of exclusiveRows) {
        merged[row.path] = next;
      }
      return merged;
    });
  };

  // Master-checkbox click. Indeterminate or none-checked → check all.
  // All-checked → uncheck all. Matches the file-manager convention.
  const handleMasterToggle = () => {
    if (allExclusiveChecked) {
      toggleAllExclusive(false);
    } else {
      toggleAllExclusive(true);
    }
  };

  // Per-row checkbox click. Intercepts shift-click to do range
  // selection between the last toggled row and this one — same target
  // value across every exclusive row in between. Non-shift clicks fall
  // through to onChange; we just record the path as the new anchor.
  const handleRowClick = (
    path: string,
    isShared: boolean,
    e: React.MouseEvent<HTMLInputElement>
  ) => {
    if (isShared || busy) return;
    const anchor = lastClickedPathRef.current;
    if (e.shiftKey && anchor && anchor !== path) {
      e.preventDefault();
      const currentlyChecked = !!trashChecks[path];
      const nextValue = !currentlyChecked;
      const anchorIdx = rows.findIndex((r) => r.path === anchor);
      const currIdx = rows.findIndex((r) => r.path === path);
      if (anchorIdx < 0 || currIdx < 0) {
        lastClickedPathRef.current = path;
        return;
      }
      const [lo, hi] =
        anchorIdx <= currIdx ? [anchorIdx, currIdx] : [currIdx, anchorIdx];
      setTrashChecks((prev) => {
        const merged = { ...prev };
        for (let i = lo; i <= hi; i++) {
          const r = rows[i];
          if (r.sharedWith.length === 0) merged[r.path] = nextValue;
        }
        return merged;
      });
    }
    lastClickedPathRef.current = path;
  };

  const handleConfirm = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setPartialFailures([]);

    const toTrash = rows.filter(
      (r) => trashChecks[r.path] && r.sharedWith.length === 0
    );
    const failures: string[] = [];

    for (const row of toTrash) {
      try {
        await api.deletePathToTrash(row.path);
      } catch (e) {
        failures.push(`${row.name}: ${String(e)}`);
      }
    }

    try {
      await api.deleteWorkspace(target.id);
      await refresh();
      if (failures.length > 0) {
        // Workspace gone, but some folders couldn't be trashed. Surface
        // them so the user can clean up manually; don't keep the dialog
        // open — the workspace itself is already gone.
        showError(
          `Workspace deleted, but some folders couldn't be moved to ${trash}:\n\n${failures.join(
            "\n"
          )}`
        );
      }
      onClose();
    } catch (e) {
      // Workspace delete failed — keep the dialog open so the user can
      // see what happened. Surface any partial trash failures too.
      setError(String(e));
      setPartialFailures(failures);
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
        aria-labelledby="workspace-delete-title"
        onClick={(e) => e.stopPropagation()}
      >
        <header className={styles.header}>
          <h2 id="workspace-delete-title" className={styles.title}>
            Delete workspace
          </h2>
        </header>

        <div className={styles.body}>
          <p className={styles.prompt}>
            Delete <span className={styles.workspaceName}>"{target.name}"</span>
            ? The workspace and its grouping are removed from Gitsktop.
          </p>

          {rows.length === 0 ? (
            <div className={styles.note}>
              This workspace has no repositories.
            </div>
          ) : (
            <>
              <div className={styles.summaryRow}>
                {exclusiveCount > 0 ? (
                  <label className={styles.masterLabel}>
                    <input
                      ref={masterCheckboxRef}
                      type="checkbox"
                      checked={allExclusiveChecked}
                      disabled={busy}
                      onChange={handleMasterToggle}
                      aria-label="Toggle trash for all exclusive repositories"
                    />
                    <span>
                      {allExclusiveChecked
                        ? `Unselect all (${exclusiveCount})`
                        : someExclusiveChecked
                          ? `Select all (${exclusiveCheckedCount}/${exclusiveCount})`
                          : `Select all (${exclusiveCount})`}
                    </span>
                  </label>
                ) : (
                  <span />
                )}
                <span className={styles.summaryHint}>
                  {sharedCount > 0 ? (
                    <>
                      <strong>{sharedCount}</strong>{" "}
                      {sharedCount === 1 ? "is also in" : "are also in"} other
                      workspaces — kept on disk.
                    </>
                  ) : (
                    <>Shift-click to range-select.</>
                  )}
                </span>
              </div>

              <ul className={styles.repoList}>
                {rows.map((row) => {
                  const isShared = row.sharedWith.length > 0;
                  const checked = !!trashChecks[row.path];
                  return (
                    <li
                      key={row.path}
                      className={`${styles.repoRow} ${
                        isShared ? styles.repoRowShared : ""
                      }`}
                      title={row.path}
                    >
                      <label className={styles.repoLabel}>
                        <input
                          type="checkbox"
                          checked={checked && !isShared}
                          disabled={busy || isShared}
                          onClick={(e) => handleRowClick(row.path, isShared, e)}
                          onChange={(e) =>
                            setTrashChecks((prev) => ({
                              ...prev,
                              [row.path]: e.target.checked,
                            }))
                          }
                        />
                        <div className={styles.repoMeta}>
                          <div className={styles.repoName}>{row.name}</div>
                          <div className={styles.repoPath}>{row.path}</div>
                          {isShared && (
                            <div className={styles.repoShared}>
                              Also in:{" "}
                              {row.sharedWith
                                .map((w) => `"${w.name}"`)
                                .join(", ")}{" "}
                              — kept on disk so those entries don't break.
                            </div>
                          )}
                        </div>
                      </label>
                    </li>
                  );
                })}
              </ul>

              <div className={styles.note}>
                {checkedCount > 0
                  ? `${checkedCount} ${
                      checkedCount === 1 ? "folder" : "folders"
                    } will be moved to ${trash}. Others stay on disk.`
                  : `No folders will be touched on disk. Only the workspace grouping is removed.`}
              </div>
            </>
          )}

          {error && <div className={styles.error}>{error}</div>}
          {partialFailures.length > 0 && (
            <div className={styles.error}>
              Partial trash failures:
              {"\n"}
              {partialFailures.join("\n")}
            </div>
          )}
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
            {busy
              ? "Deleting…"
              : checkedCount > 0
                ? `Delete workspace + trash ${checkedCount}`
                : "Delete workspace"}
          </button>
        </footer>
      </div>
    </div>
  );
}
