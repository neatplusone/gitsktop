import { useEscapeKey } from "../../hooks/useEscapeKey";
import type { HookFailure } from "../../types";
import styles from "../PrecommitWarningDialog/PrecommitWarningDialog.module.css";

/**
 * A hook refused a commit. Abort is focused, so a stray Enter can't skip the
 * checks: going past a hook is one click per commit, every time, and nothing here
 * can remember that choice.
 */
export function HookFailureDialog({
  failure,
  onAbort,
  onIgnore,
}: {
  failure: HookFailure;
  onAbort: () => void;
  onIgnore: () => void;
}) {
  useEscapeKey(true, onAbort);
  return (
    <div className={styles.backdrop}>
      <div className={styles.modal} role="dialog" aria-modal="true" aria-labelledby="hook-failure-title">
        <div className={styles.body}>
          <h2 id="hook-failure-title" className={styles.title}>
            The {failure.hook} hook failed
          </h2>
          <p className={styles.message}>Nothing was committed. Your message is still in the form.</p>
          {failure.output ? (
            <pre className={styles.commands} style={{ maxHeight: 240, overflow: "auto" }}>
              {failure.output}
            </pre>
          ) : (
            <p className={styles.message}>The hook printed nothing.</p>
          )}
          {failure.bypassable ? (
            <p className={styles.warn}>
              Ignore and continue commits with <code>--no-verify</code>, which skips the pre-commit
              and commit-msg hooks for this one commit. The hooks stay on for the next one.
            </p>
          ) : (
            <p className={styles.warn}>
              <code>--no-verify</code> doesn't skip this hook, so it has to be fixed or removed.
            </p>
          )}
        </div>
        <div className={styles.actions}>
          <button type="button" className={styles.btn} onClick={onAbort} autoFocus>
            {failure.bypassable ? "Abort" : "Close"}
          </button>
          {failure.bypassable && (
            <button type="button" className={styles.btn} onClick={onIgnore}>
              Ignore and continue
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
