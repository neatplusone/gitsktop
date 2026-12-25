import { useState } from "react";
import { useRepoHooks } from "../../contexts/RepoHooksContext";
import { useUI } from "../../contexts/UIContext";
import { hooksHeadline, hooksSource } from "../../utils/hooksSummary";
import styles from "../GitMissingBanner/GitMissingBanner.module.css";

/** Hooks (or a repository fsmonitor) this repository carries that aren't
 *  running. Shown with hooks Off too, which is the default: a repository whose
 *  hooks silently don't run is news either way. Dismissal is per fingerprint,
 *  so changed hooks raise it again. */
export function HooksBanner() {
  const { hooks, path } = useRepoHooks();
  const { openHooks } = useUI();
  const [dismissed, setDismissed] = useState<string | null>(null);
  if (!hooks || !path) return null;
  const headline = hooksHeadline(hooks);
  const key = `${path}\0${hooks.fingerprint}`;
  if (!headline || dismissed === key) return null;

  const detail = [
    hooks.active.length > 0 ? `They live ${hooksSource(hooks)}.` : null,
    hooks.fsmonitor
      ? `core.fsmonitor would run ${hooks.fsmonitor.value} on every status.`
      : null,
    hooks.mode === "off"
      ? "Hooks are off in Options; you can run them for one commit or push."
      : "Read them before allowing: they run with your account's access to everything.",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div className={styles.banner} role="status">
      <div className={styles.row}>
        <div className={styles.head}>
          <span className={styles.label}>{headline}</span>
          <span className={styles.detail}>{detail}</span>
        </div>
        <div className={styles.actions}>
          <button type="button" className={`${styles.btn} ${styles.btnPrimary}`} onClick={openHooks}>
            Review…
          </button>
          <button type="button" className={styles.btn} onClick={() => setDismissed(key)}>
            Dismiss
          </button>
        </div>
      </div>
    </div>
  );
}
