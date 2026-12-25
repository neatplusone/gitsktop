import { useEffect, useState } from "react";
import { api, appErrorMessage } from "../../api";
import { useToast } from "../../contexts/ToastContext";
import { useUI } from "../../contexts/UIContext";
import { useEscapeKey } from "../../hooks/useEscapeKey";
import type { DetectedEditor } from "../../types";
import { TextBox } from "../TextBox/TextBox";
import styles from "./AppShell.module.css";

const CUSTOM = "__custom__";

/** Open this repository in something else, once. Writes no preference, which is
 *  the difference from choosing an editor in Options. */
export function OpenWithDialog() {
  const { openWithPath, closeOpenWith } = useUI();
  const { showError } = useToast();
  const [editors, setEditors] = useState<DetectedEditor[]>([]);
  const [choice, setChoice] = useState("");
  const [custom, setCustom] = useState("");
  const open = openWithPath !== null;
  useEscapeKey(open, closeOpenWith);

  useEffect(() => {
    if (!open) return;
    setCustom("");
    api
      .detectEditors()
      .then((list) => {
        const installed = list.filter((e) => e.installed);
        setEditors(installed);
        setChoice(installed[0]?.command ?? CUSTOM);
      })
      .catch((e) => {
        setEditors([]);
        setChoice(CUSTOM);
        showError(`Couldn't look for editors: ${appErrorMessage(e)}`);
      });
  }, [open, showError]);

  if (!open || openWithPath === null) return null;
  const command = choice === CUSTOM ? custom.trim() : choice;
  const launch = async () => {
    if (!command) return;
    try {
      await api.openInEditor(command, openWithPath);
      closeOpenWith();
    } catch (e) {
      showError(appErrorMessage(e));
    }
  };

  return (
    <div className={styles.backdrop} onClick={closeOpenWith}>
      <div
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-label="Open with"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className={styles.modalTitle}>Open with…</h2>
        <div className={styles.modalBody}>
          <div className={styles.hint}>
            Just this once. Your editor in Options stays as it is.
          </div>
          <select
            className={styles.field}
            value={choice}
            onChange={(e) => setChoice(e.target.value)}
            aria-label="Application"
          >
            {editors.map((e) => (
              <option key={e.kind} value={e.command}>
                {e.display_name}
              </option>
            ))}
            <option value={CUSTOM}>Another command…</option>
          </select>
          {choice === CUSTOM && (
            <TextBox
              className={styles.field}
              value={custom}
              onValueChange={setCustom}
              onEnter={() => void launch()}
              placeholder="Command. <PATH> is optional, and appended last if left out"
              spellCheck={false}
              autoFocus
            />
          )}
        </div>
        <footer className={styles.modalFooter}>
          <button type="button" className={styles.btn} onClick={closeOpenWith}>
            Cancel
          </button>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnPrimary}`}
            disabled={!command}
            onClick={() => void launch()}
          >
            Open
          </button>
        </footer>
      </div>
    </div>
  );
}
