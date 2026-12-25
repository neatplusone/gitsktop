import { useEffect, useMemo, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import changelog from "../../changelog.json";
import { useUI } from "../../contexts/UIContext";
import { useEscapeKey } from "../../hooks/useEscapeKey";
import {
  entriesSince,
  releasedEntries,
  type ChangelogEntry,
} from "../../utils/changelog";
import styles from "./AppShell.module.css";

const LAST_SEEN_KEY = "gitsktop.lastSeenVersion";
const LOG = changelog as ChangelogEntry[];

/** Help → Release notes, and by itself once after an upgrade. */
export function ReleaseNotesDialog() {
  const { releaseNotesOpen, openReleaseNotes, closeReleaseNotes } = useUI();
  const [justNew, setJustNew] = useState<ChangelogEntry[] | null>(null);
  useEscapeKey(releaseNotesOpen, closeReleaseNotes);

  useEffect(() => {
    let cancelled = false;
    getVersion()
      .then((current) => {
        if (cancelled) return;
        const fresh = entriesSince(LOG, localStorage.getItem(LAST_SEEN_KEY), current);
        localStorage.setItem(LAST_SEEN_KEY, current);
        if (fresh.length > 0) {
          setJustNew(fresh);
          openReleaseNotes();
        }
      })
      .catch((e) => console.warn("[release-notes] no version", e));
    return () => {
      cancelled = true;
    };
  }, [openReleaseNotes]);

  const all = useMemo(() => releasedEntries(LOG), []);
  if (!releaseNotesOpen) return null;
  const entries = justNew ?? all;
  const close = () => {
    setJustNew(null);
    closeReleaseNotes();
  };

  return (
    <div className={styles.backdrop} onClick={close}>
      <div
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-label="Release notes"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className={styles.modalTitle}>{justNew ? "What's new" : "Release notes"}</h2>
        <div className={styles.modalBody}>
          {entries.map((e) => (
            <section key={e.version} className={styles.release}>
              <div className={styles.releaseTitle}>
                {e.version}
                {e.date && <span className={styles.releaseDate}>{e.date}</span>}
              </div>
              <ul className={styles.releaseList}>
                {e.notes.map((n) => (
                  <li key={n}>{n}</li>
                ))}
              </ul>
            </section>
          ))}
        </div>
        <footer className={styles.modalFooter}>
          <button type="button" className={`${styles.btn} ${styles.btnPrimary}`} onClick={close}>
            Close
          </button>
        </footer>
      </div>
    </div>
  );
}
