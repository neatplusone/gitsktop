import { useState } from "react";
import { useToast, type ToastItem } from "../../contexts/ToastContext";
import styles from "./ErrorToast.module.css";

function Toast({ t }: { t: ToastItem }) {
  const { dismissToast, holdToast } = useToast();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  return (
    <div
      className={`${styles.toast} ${t.kind === "info" ? styles.toastInfo : ""}`}
    >
      <div className={styles.body}>
        <span className={styles.message}>{t.message}</span>
        {t.details && (
          <div className={styles.detailsBar}>
            <button
              type="button"
              className={styles.detailsToggle}
              aria-expanded={open}
              onClick={() => {
                // Once opened it stays until dismissed, closed again or not.
                holdToast(t.id);
                setOpen((v) => !v);
              }}
            >
              {open ? "Hide details" : "Details"}
            </button>
            {open && (
              <button
                type="button"
                className={styles.detailsToggle}
                onClick={() => {
                  navigator.clipboard
                    .writeText(t.details ?? "")
                    .then(() => setCopied(true))
                    .catch(() => {});
                }}
              >
                {copied ? "Copied" : "Copy"}
              </button>
            )}
          </div>
        )}
        {t.details && open && <pre className={styles.details}>{t.details}</pre>}
      </div>
      {t.action && (
        <button
          type="button"
          className={styles.action}
          onClick={() => {
            dismissToast(t.id);
            t.action?.onClick();
          }}
        >
          {t.action.label}
        </button>
      )}
      <button
        type="button"
        className={styles.close}
        onClick={() => dismissToast(t.id)}
        aria-label="Dismiss"
      >
        ×
      </button>
    </div>
  );
}

/** Fixed bottom-right stack of toasts. Renders once in App.tsx next to
 *  GlobalModals; fire them from anywhere via useToast().showError(...),
 *  .showGitError(...) or .showInfo(...). Sits above the UndoToast slot so the
 *  two never overlap. */
export function ErrorToastHost() {
  const { toasts } = useToast();
  if (toasts.length === 0) return null;
  return (
    <div className={styles.stack} role="alert" aria-live="assertive">
      {toasts.map((t) => (
        <Toast key={t.id} t={t} />
      ))}
    </div>
  );
}
