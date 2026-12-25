import { useEffect, useState } from "react";
import { api, appErrorMessage } from "../../api";
import { useRepoHooks } from "../../contexts/RepoHooksContext";
import { useUI } from "../../contexts/UIContext";
import { useEscapeKey } from "../../hooks/useEscapeKey";
import { armHooksOnce, peekHooksOnce, subscribeHooksOnce, clearHooksOnce } from "../../utils/hooksOnce";
import { foreignHooks, hooksSource } from "../../utils/hooksSummary";
import styles from "../PrecommitWarningDialog/PrecommitWarningDialog.module.css";

/**
 * Everything this repository would have git run by itself, readable before
 * deciding. Allow is for these exact files: if they change (a pull can rewrite a
 * tracked hooks folder), the allow lapses and this dialog is where it's renewed.
 */
export function HooksDialog() {
  const { hooksOpen, closeHooks } = useUI();
  const { hooks, path, set, refresh } = useRepoHooks();
  const [viewing, setViewing] = useState<{ name: string; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [armed, setArmed] = useState(peekHooksOnce());

  useEffect(() => subscribeHooksOnce(() => setArmed(peekHooksOnce())), []);
  useEffect(() => {
    if (hooksOpen) {
      setViewing(null);
      setError(null);
      void refresh();
    }
  }, [hooksOpen, refresh]);
  useEscapeKey(hooksOpen && !busy, closeHooks);
  if (!hooksOpen) return null;

  const view = async (name: string) => {
    if (!path) return;
    if (viewing?.name === name) {
      setViewing(null);
      return;
    }
    try {
      setViewing({ name, text: await api.readRepoHook(path, name) });
    } catch (e) {
      setError(appErrorMessage(e));
    }
  };

  const decide = async (allow: boolean) => {
    if (!path || !hooks) return;
    setBusy(true);
    setError(null);
    try {
      const next = allow
        ? await api.allowRepoHooks(path, hooks.fingerprint)
        : await api.revokeRepoHooks(path);
      set(path, next);
    } catch (e) {
      setError(appErrorMessage(e));
      void refresh();
    } finally {
      setBusy(false);
    }
  };

  const foreign = hooks ? foreignHooks(hooks) : [];
  const lfsOnly = hooks ? hooks.active.filter((h) => h.lfs_stock).map((h) => h.name) : [];
  const nothing = hooks && foreign.length === 0 && !hooks.fsmonitor;
  const armedHere = armed && armed.path === path && hooks && armed.fingerprint === hooks.fingerprint;

  return (
    <div className={styles.backdrop}>
      <div
        className={styles.modal}
        style={{ width: 640 }}
        role="dialog"
        aria-modal="true"
        aria-labelledby="hooks-dialog-title"
      >
        <div className={styles.body}>
          <h2 id="hooks-dialog-title" className={styles.title}>
            Git hooks in this repository
          </h2>
          {!hooks && <p className={styles.message}>Reading…</p>}
          {hooks && (
            <>
              <p className={styles.message}>
                {hooks.mode === "off"
                  ? "Hooks are off in Options, so none of this runs. You can run them for your next commit or push, or switch to Ask in Options to allow this repository."
                  : hooks.mode === "on"
                    ? "Hooks are on in Options, so this repository's hooks run. A repository's core.fsmonitor still needs allowing here."
                    : hooks.allowed
                      ? "Allowed. These exact files run; if they change, they stop running until you allow them again."
                      : hooks.lapsed
                        ? "You allowed this repository's hooks before, and they've changed since. Nothing runs until you look again."
                        : "Nothing here runs until you allow it."}
              </p>
              {hooks.users_own_hooks && (
                <p className={styles.message}>
                  Hooks come {hooksSource(hooks)}, which you set up, so they run without asking.
                </p>
              )}
              {nothing && !hooks.users_own_hooks && (
                <p className={styles.message}>This repository has no hooks of its own.</p>
              )}
              {foreign.length > 0 && (
                <>
                  <p className={styles.message}>
                    {foreign.length === 1 ? "One hook" : `${foreign.length} hooks`}, {hooksSource(hooks)}:
                  </p>
                  <ul className={styles.files}>
                    {foreign.map((name) => (
                      <li key={name}>
                        <button type="button" className={styles.btn} onClick={() => void view(name)}>
                          {viewing?.name === name ? "Hide" : "View"}
                        </button>{" "}
                        {name}
                      </li>
                    ))}
                  </ul>
                </>
              )}
              {hooks.fsmonitor && (
                <>
                  <p className={styles.warn}>
                    The repository's config sets <code>core.fsmonitor</code> to{" "}
                    <code>{hooks.fsmonitor.value}</code>. Git runs it on every status, which Gitsktop
                    does constantly.
                  </p>
                  <div>
                    <button type="button" className={styles.btn} onClick={() => void view("core.fsmonitor")}>
                      {viewing?.name === "core.fsmonitor" ? "Hide" : "View program"}
                    </button>
                  </div>
                </>
              )}
              {viewing && (
                <pre className={styles.commands} style={{ maxHeight: 280, overflow: "auto" }}>
                  {viewing.text}
                </pre>
              )}
              {lfsOnly.length > 0 && (
                <p className={styles.message}>
                  Git LFS ({lfsOnly.join(", ")}) runs through Gitsktop's own copy of its hooks
                  while these are blocked, so large files still upload.
                </p>
              )}
              {hooks.oversize && (
                <p className={styles.warn}>
                  The hooks folder is too large to copy, so it can't be allowed.
                </p>
              )}
              {!nothing && (
                <p className={styles.message}>
                  Hooks can run other files from the repository too (scripts, package.json).
                  Allowing trusts the repository, not only these files.
                </p>
              )}
              {armedHere && (
                <p className={styles.message}>
                  Hooks will run for the next {armed.op} in this repository.{" "}
                  <button type="button" className={styles.btn} onClick={clearHooksOnce}>
                    Cancel
                  </button>
                </p>
              )}
            </>
          )}
          {error && <p className={styles.error}>{error}</p>}
        </div>
        <div className={styles.actions}>
          <button type="button" className={styles.btn} onClick={closeHooks} autoFocus>
            Close
          </button>
          {hooks && path && !nothing && !hooks.allowed && !hooks.oversize && (
            <>
              <button
                type="button"
                className={styles.btn}
                disabled={busy}
                title="Runs these hooks for your next commit here, then blocks them again"
                onClick={() => armHooksOnce({ path, fingerprint: hooks.fingerprint, op: "commit" })}
              >
                Run for next commit
              </button>
              <button
                type="button"
                className={styles.btn}
                disabled={busy}
                title="Runs these hooks for your next push here, then blocks them again"
                onClick={() => armHooksOnce({ path, fingerprint: hooks.fingerprint, op: "push" })}
              >
                Run for next push
              </button>
              {hooks.mode !== "off" && (
                <button type="button" className={styles.btn} disabled={busy} onClick={() => void decide(true)}>
                  {hooks.lapsed ? "Allow the new version" : "Allow"}
                </button>
              )}
            </>
          )}
          {hooks && path && hooks.allowed && (
            <button type="button" className={styles.btn} disabled={busy} onClick={() => void decide(false)}>
              Stop allowing
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
