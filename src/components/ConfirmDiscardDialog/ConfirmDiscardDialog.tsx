import styles from "./ConfirmDiscardDialog.module.css";
import { useEscapeKey } from "../../hooks/useEscapeKey";

/// "Recycle Bin" on Windows, "Trash" everywhere else. Computed from
/// `navigator.platform` since the OS isn't carried through the prefs
/// payload and this is purely a label. Mirrors RemoveRepositoryDialog.
function trashLabel(): string {
  const p =
    typeof navigator !== "undefined"
      ? (navigator.platform || "").toLowerCase()
      : "";
  return p.startsWith("win") ? "Recycle Bin" : "Trash";
}

/** How many paths to list before collapsing into "…and N more". */
const MAX_LISTED = 10;

interface Props {
  open: boolean;
  /** Tracked paths — their changes are discarded permanently via
   *  `git restore` (NOT recoverable from the Trash). */
  tracked: string[];
  /** Untracked paths — the files move to the OS Trash (recoverable). */
  untracked: string[];
  /** Mirrors `prefs.confirm_discard_changes`. The dialog renders the
   * checkbox as the inverse — "Do not show this message again" — and
   * bubbles the resulting pref value back when toggled. */
  confirmEnabled: boolean;
  onConfirmEnabledChange: (next: boolean) => void;
  onContinue: () => void;
  onCancel: () => void;
  /** Set for a line discard: says what goes and that it can be undone, and has
   * no "don't ask again", because selected lines are always confirmed. */
  lineCounts?: { added: number; removed: number };
}

function plural(n: number, word: string): string {
  return `${n} ${word} ${n === 1 ? "line" : "lines"}`;
}

export function ConfirmDiscardDialog({
  open,
  tracked,
  untracked,
  confirmEnabled,
  onConfirmEnabledChange,
  onContinue,
  onCancel,
  lineCounts,
}: Props) {
  useEscapeKey(open, onCancel);

  if (!open) return null;

  const trash = trashLabel();
  const total = tracked.length + untracked.length;
  const paths = [...tracked, ...untracked];
  const listed = paths.slice(0, MAX_LISTED);
  const overflow = paths.length - listed.length;

  // Honest per-mechanism wording: `git restore` on tracked files is
  // permanent; only untracked files go to the Trash.
  let message: string;
  if (tracked.length === 0) {
    message =
      untracked.length === 1
        ? `Are you sure you want to discard this file? It will be moved to the ${trash} and can be restored from there.`
        : `Are you sure you want to discard these ${untracked.length} files? They will be moved to the ${trash} and can be restored from there.`;
  } else if (untracked.length === 0) {
    message =
      tracked.length === 1
        ? "Are you sure you want to discard the changes to this file? The changes are discarded permanently — this cannot be undone."
        : `Are you sure you want to discard the changes to these ${tracked.length} files? The changes are discarded permanently — this cannot be undone.`;
  } else {
    message =
      `Are you sure you want to discard changes to ${total} files? ` +
      `Changes to ${tracked.length} tracked ${
        tracked.length === 1 ? "file are" : "files are"
      } discarded permanently (cannot be undone); ${untracked.length} untracked ${
        untracked.length === 1 ? "file moves" : "files move"
      } to the ${trash} (recoverable).`;
  }

  if (lineCounts) {
    const parts: string[] = [];
    if (lineCounts.added > 0) parts.push(`remove ${plural(lineCounts.added, "added")}`);
    if (lineCounts.removed > 0) parts.push(`bring back ${plural(lineCounts.removed, "deleted")}`);
    message = `This will ${parts.join(" and ")} in your working copy. You can undo it from the notice that appears, for 30 seconds, unless the file changes again first.`;
  }

  return (
    <div className={styles.backdrop} onClick={onCancel}>
      <div
        className={styles.modal}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="discard-warning-title"
        aria-describedby="discard-warning-message"
        onClick={(e) => e.stopPropagation()}
      >
        <div className={styles.body}>
          <h2 id="discard-warning-title" className={styles.title}>
            Discard changes
          </h2>
          <p id="discard-warning-message" className={styles.message}>
            {message}
          </p>
          {listed.map((p) => (
            <p key={p} className={styles.fileLine} title={p}>
              <span className={styles.fileLabel}>File:</span> {p}
            </p>
          ))}
          {overflow > 0 && (
            <p className={styles.fileLine}>…and {overflow} more</p>
          )}
          {!lineCounts && (
            <label className={styles.checkRow}>
              <input
                type="checkbox"
                checked={!confirmEnabled}
                onChange={(e) => onConfirmEnabledChange(!e.target.checked)}
              />
              <span>Do not show this message again</span>
            </label>
          )}
        </div>
        <div className={styles.actions}>
          <button type="button" className={styles.btn} onClick={onCancel}>
            Cancel
          </button>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnDanger}`}
            onClick={onContinue}
            autoFocus
          >
            {lineCounts
              ? "Discard lines"
              : total === 1
                ? "Discard changes"
                : `Discard ${total} files`}
          </button>
        </div>
      </div>
    </div>
  );
}
