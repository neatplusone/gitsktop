import { useEffect, useState } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { api, appErrorMessage } from "../../api";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import { usePreferences } from "../../contexts/PreferencesContext";
import { useUI } from "../../contexts/UIContext";
import { useEscapeKey } from "../../hooks/useEscapeKey";
import type {
  LayoutCheckoutAction,
  LayoutImportPlan,
  LayoutImportReport,
} from "../../types";
import { basename } from "../../utils/path";
import { TextBox } from "../TextBox/TextBox";
import styles from "./dialogs.module.css";

const ACTION_BADGE: Record<LayoutCheckoutAction, { label: string; cls: string }> = {
  present: { label: "already here", cls: styles.badgeOk! },
  clone: { label: "will clone", cls: styles.badgeInfo! },
  occupied: { label: "folder in the way", cls: styles.badgeWarn! },
  unavailable: { label: "no remote", cls: styles.badgeWarn! },
};

/**
 * File → Import workspace layout. Three steps on one screen: pick the file
 * and a root folder, read the plan the backend computes, then clone what is
 * missing and link everything. Cloning happens here rather than in the
 * backend so it reuses the normal clone path — identity inference from the
 * URL's host, askpass, TLS trust — exactly as a clone from the Clone dialog.
 */
export function LayoutImportDialog() {
  const { layoutImportOpen, closeLayoutImport, openIdentities } = useUI();
  const { refresh } = useWorkspaces();
  const { prefs } = usePreferences();
  const [file, setFile] = useState<string | null>(null);
  const [root, setRoot] = useState("");
  const [plan, setPlan] = useState<LayoutImportPlan | null>(null);
  const [cloneMissing, setCloneMissing] = useState(true);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<string | null>(null);
  const [failures, setFailures] = useState<string[]>([]);
  const [report, setReport] = useState<LayoutImportReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEscapeKey(layoutImportOpen && !busy, closeLayoutImport);

  useEffect(() => {
    if (!layoutImportOpen) return;
    setFile(null);
    setPlan(null);
    setReport(null);
    setFailures([]);
    setError(null);
    setProgress(null);
    void api.resolveDefaultParent(prefs.repos_base_dir).then(setRoot);
  }, [layoutImportOpen, prefs.repos_base_dir]);

  if (!layoutImportOpen) return null;

  const loadPlan = async (f: string | null, r: string) => {
    if (!f || !r.trim()) return;
    setError(null);
    try {
      setPlan(await api.planLayoutImport(f, r.trim()));
    } catch (e) {
      setPlan(null);
      setError(appErrorMessage(e));
    }
  };

  const pickFile = async () => {
    const sel = await openDialog({
      multiple: false,
      directory: false,
      title: "Choose a Gitsktop layout file",
      filters: [{ name: "Gitsktop layout", extensions: ["json"] }],
    });
    if (typeof sel !== "string") return;
    setFile(sel);
    await loadPlan(sel, root);
  };

  const pickRoot = async () => {
    const sel = await openDialog({
      multiple: false,
      directory: true,
      title: "Where should the repositories go?",
      defaultPath: root || undefined,
    });
    if (typeof sel !== "string") return;
    setRoot(sel);
    await loadPlan(file, sel);
  };

  const handleImport = async () => {
    if (!file || !plan || busy) return;
    setBusy(true);
    setError(null);
    const cloned: string[] = [];
    const failed: string[] = [];
    const toClone = cloneMissing ? plan.checkouts.filter((c) => c.action === "clone") : [];
    for (const [i, c] of toClone.entries()) {
      setProgress(`Cloning ${i + 1} of ${toClone.length}: ${basename(c.target)}…`);
      try {
        await api.cloneRepo(crypto.randomUUID(), c.clone_url!, c.target, null);
        cloned.push(c.key);
      } catch (e) {
        failed.push(`${basename(c.target)}: ${appErrorMessage(e)}`);
      }
    }
    setProgress("Linking workspaces…");
    try {
      const r = await api.applyLayoutImport(file, plan.root, cloned);
      await refresh();
      setReport(r);
      setFailures(failed);
    } catch (e) {
      setError(appErrorMessage(e));
    } finally {
      setProgress(null);
      setBusy(false);
    }
  };

  const unmatched = plan?.identities.filter((i) => !i.matched) ?? [];
  const cloneCount = plan?.checkouts.filter((c) => c.action === "clone").length ?? 0;

  return (
    <div className={styles.backdrop} onClick={() => !busy && closeLayoutImport()}>
      <div
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-label="Import workspace layout"
        onClick={(e) => e.stopPropagation()}
      >
        <header className={styles.header}>
          <h2 className={styles.title}>Import workspace layout</h2>
          <p className={styles.subtitle}>
            Recreates workspaces from a layout file and clones what is missing.
            Nothing that is already on disk is moved, changed or deleted.
          </p>
        </header>

        <div className={styles.body}>
          <div className={styles.field}>
            <span>Layout file</span>
            <div className={styles.fieldRow}>
              <span className={styles.path} style={{ flex: "1 1 auto" }}>
                {file ?? "None chosen"}
              </span>
              <button type="button" className={styles.btn} onClick={() => void pickFile()} disabled={busy}>
                Choose file…
              </button>
            </div>
          </div>
          <div className={styles.field}>
            <span>Put repositories under</span>
            <div className={styles.fieldRow}>
              <TextBox
                value={root}
                onValueChange={setRoot}
                onEnter={() => void loadPlan(file, root)}
                onBlur={() => void loadPlan(file, root)}
                disabled={busy}
                spellCheck={false}
              />
              <button type="button" className={styles.btn} onClick={() => void pickRoot()} disabled={busy}>
                Choose…
              </button>
            </div>
          </div>

          {plan && !report && (
            <>
              <div className={styles.sectionLabel}>Workspaces</div>
              <div className={styles.list}>
                {plan.workspaces.map((w) => (
                  <div key={w.name} className={styles.row}>
                    <div className={styles.rowHead}>
                      <span className={styles.rowName}>{w.name}</span>
                      <span className={`${styles.badge} ${w.merge_into ? styles.badgeInfo : styles.badgeOk}`}>
                        {w.merge_into ? "merge into existing" : "new"}
                      </span>
                      <span className={styles.badge}>{w.repo_count} repos</span>
                    </div>
                  </div>
                ))}
              </div>

              <div className={styles.sectionLabel}>Repositories</div>
              <div className={styles.list}>
                {plan.checkouts.map((c) => {
                  const b = ACTION_BADGE[c.action];
                  return (
                    <div key={c.key} className={styles.row}>
                      <div className={styles.rowHead}>
                        <span className={styles.rowName}>{basename(c.target)}</span>
                        {c.outside_root && (
                          <span
                            className={styles.badge}
                            title="Lived outside the repositories folder on the other machine; placed by name here."
                          >
                            relocated
                          </span>
                        )}
                        <span className={`${styles.badge} ${b.cls}`}>{b.label}</span>
                      </div>
                      <span className={styles.path}>{c.target}</span>
                    </div>
                  );
                })}
              </div>

              {unmatched.length > 0 && (
                <div className={styles.warning}>
                  Not signed in here:{" "}
                  {unmatched
                    .map((i) =>
                      i.host && i.login ? `${i.login} on ${i.host}` : `${i.display_name} (${i.kind})`
                    )
                    .join(", ")}
                  . Repositories that used them import without an identity
                  override; sign in, then set it in Repository settings.
                  Clones from those hosts may also need the sign-in first.
                </div>
              )}

              {cloneCount > 0 && (
                <label className={styles.checkboxRow}>
                  <input
                    type="checkbox"
                    checked={cloneMissing}
                    onChange={(e) => setCloneMissing(e.target.checked)}
                    disabled={busy}
                  />
                  <span>Clone the {cloneCount} missing repositor{cloneCount === 1 ? "y" : "ies"}</span>
                </label>
              )}
              <p className={styles.note}>
                A clone brings what was pushed. Unpushed commits, stashes and
                uncommitted files on the other machine are not in the layout.
              </p>
            </>
          )}

          {report && (
            <div className={styles.summary}>
              {`Created ${report.workspaces_created} workspace(s), merged into ${report.workspaces_merged}, linked ${report.repos_linked} repositor${report.repos_linked === 1 ? "y" : "ies"}.`}
              {failures.length > 0 && `\n\nClone failures:\n${failures.join("\n")}`}
              {report.skipped.length > 0 && `\n\nSkipped:\n${report.skipped.join("\n")}`}
            </div>
          )}
          {progress && <p className={styles.note}>{progress}</p>}
          {error && <div className={styles.error}>{error}</div>}
        </div>

        <footer className={styles.footer}>
          {report && unmatched.length > 0 && (
            <button type="button" className={styles.btn} onClick={() => {
                closeLayoutImport();
                openIdentities("accounts");
              }}
            >
              Sign in…
            </button>
          )}
          <button type="button" className={styles.btn} onClick={closeLayoutImport} disabled={busy}>
            {report ? "Close" : "Cancel"}
          </button>
          {!report && (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnPrimary}`}
              onClick={() => void handleImport()}
              disabled={busy || !plan}
            >
              {busy ? "Importing…" : "Import"}
            </button>
          )}
        </footer>
      </div>
    </div>
  );
}
