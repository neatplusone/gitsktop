import { useState } from "react";
import { useUpdates } from "../../contexts/UpdateContext";
import styles from "./AppShell.module.css";

/** Update available, failed, or (after asking) nothing new. Off builds show nothing
 *  here: they say why in Options → Advanced and on the Help menu item. */
export function UpdateBanner() {
  const { available, error, upToDate, installing, checking, check, install, dismiss } =
    useUpdates();
  const [showNotes, setShowNotes] = useState(false);

  if (error) {
    return (
      <div className={`${styles.banner} ${styles.bannerError}`} role="alert">
        <span className={styles.bannerText}>{error}</span>
        <span className={styles.actions}>
          <button type="button" className={styles.btn} disabled={checking} onClick={() => void check(true)}>
            Try again
          </button>
          <button type="button" className={styles.btn} onClick={dismiss}>
            Dismiss
          </button>
        </span>
      </div>
    );
  }
  if (available) {
    return (
      <>
        <div className={styles.banner} role="status">
          <span className={styles.bannerText}>
            Gitsktop {available.version} is available. You have {available.current_version}.
          </span>
          <span className={styles.actions}>
            {available.notes && (
              <button type="button" className={styles.btn} onClick={() => setShowNotes((v) => !v)}>
                {showNotes ? "Hide notes" : "Release notes"}
              </button>
            )}
            <button
              type="button"
              className={`${styles.btn} ${styles.btnPrimary}`}
              disabled={installing}
              onClick={() => void install()}
            >
              {installing ? "Installing…" : "Install and restart"}
            </button>
            <button type="button" className={styles.btn} disabled={installing} onClick={dismiss}>
              Later
            </button>
          </span>
        </div>
        {showNotes && available.notes && <pre className={styles.notes}>{available.notes}</pre>}
      </>
    );
  }
  if (upToDate) {
    return (
      <div className={styles.banner} role="status">
        <span className={styles.bannerText}>You have the newest version of Gitsktop.</span>
        <span className={styles.actions}>
          <button type="button" className={styles.btn} onClick={dismiss}>
            Dismiss
          </button>
        </span>
      </div>
    );
  }
  return null;
}
