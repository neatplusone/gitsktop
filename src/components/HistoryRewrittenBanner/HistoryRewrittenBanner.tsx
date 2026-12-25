import { useRepo } from "../../contexts/RepoContext";
import { usePreferences } from "../../contexts/PreferencesContext";
import styles from "./HistoryRewrittenBanner.module.css";

/** Persistent (non-dismissable) strip shown after an in-app history rewrite
 *  (squash / reorder / toast-undo of a pushed op) while upstream still holds
 *  the pre-rewrite commits. Clears itself once a status refresh sees
 *  behind == 0 — an in-app force push, a terminal push + refocus, or an undo
 *  back to the original tip all count. RepoContext owns the flag + gating
 *  (`historyRewritten` is already false unless upstream exists and behind>0).
 */
export function HistoryRewrittenBanner() {
  const { historyRewritten, status, networkOp, doForcePush } = useRepo();
  const { prefs } = usePreferences();

  if (!historyRewritten || !status) return null;
  const upstream = status.upstream ?? "upstream";

  const handleForcePush = () => {
    const ok = window.confirm(
      `Force push will overwrite ${upstream} with your rewritten history. Continue?`
    );
    if (ok) void doForcePush();
  };

  return (
    <div className={styles.banner} role="status">
      <div className={styles.row}>
        <span className={styles.label}>
          This branch's history was rewritten — pushing will force-update{" "}
          <code>{upstream}</code>.
        </span>
        <button
          type="button"
          className={styles.btn}
          onClick={handleForcePush}
          disabled={networkOp !== null}
        >
          {networkOp === "push" ? "Pushing…" : "Force push…"}
        </button>
      </div>
      {prefs.hint_mode && (
        <div className={styles.hint}>git push --force-with-lease</div>
      )}
    </div>
  );
}
