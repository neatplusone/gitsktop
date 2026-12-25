import { useEffect, useState } from "react";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { api, appErrorMessage } from "../../api";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import { useUI } from "../../contexts/UIContext";
import { useEscapeKey } from "../../hooks/useEscapeKey";
import type { LayoutExportSummary, Uuid } from "../../types";
import styles from "./dialogs.module.css";

/** File → Export workspace layout. Picks workspaces, writes one JSON file. */
export function LayoutExportDialog() {
  const { layoutExportOpen, closeLayoutExport } = useUI();
  const { workspaces } = useWorkspaces();
  const [selected, setSelected] = useState<Set<Uuid>>(new Set());
  const [includeRemotes, setIncludeRemotes] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ path: string; summary: LayoutExportSummary } | null>(null);

  useEscapeKey(layoutExportOpen && !busy, closeLayoutExport);

  useEffect(() => {
    if (layoutExportOpen) {
      setSelected(new Set(workspaces.map((w) => w.id)));
      setResult(null);
      setError(null);
    }
    // Only on open: re-selecting everything whenever the list refreshes
    // would undo the user's unticking.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layoutExportOpen]);

  if (!layoutExportOpen) return null;

  const toggle = (id: Uuid) =>
    setSelected((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const handleExport = async () => {
    setError(null);
    const stamp = new Date().toISOString().slice(0, 10);
    const dest = await saveDialog({
      title: "Export workspace layout",
      defaultPath: `gitsktop-layout-${stamp}.json`,
      filters: [{ name: "Gitsktop layout", extensions: ["json"] }],
    });
    if (!dest) return;
    setBusy(true);
    try {
      // Every workspace ticked = export "all", so a workspace created between
      // opening this and clicking export is not silently left out.
      const ids = selected.size === workspaces.length ? [] : [...selected];
      const summary = await api.exportLayout(ids, includeRemotes, dest);
      setResult({ path: dest, summary });
    } catch (e) {
      setError(appErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.backdrop} onClick={() => !busy && closeLayoutExport()}>
      <div
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-label="Export workspace layout"
        onClick={(e) => e.stopPropagation()}
      >
        <header className={styles.header}>
          <h2 className={styles.title}>Export workspace layout</h2>
          <p className={styles.subtitle}>
            One file to set up another machine the same way: workspaces,
            colours, logos, folders, and which repositories belong where.
          </p>
        </header>

        <div className={styles.body}>
          <div className={styles.sectionLabel}>Workspaces</div>
          <div className={styles.list}>
            {workspaces.map((w) => (
              <label key={w.id} className={`${styles.row} ${styles.checkboxRow}`}>
                <span className={styles.rowHead}>
                  <input
                    type="checkbox"
                    checked={selected.has(w.id)}
                    onChange={() => toggle(w.id)}
                    disabled={busy}
                  />
                  <span className={styles.rowName}>{w.name}</span>
                  <span className={styles.badge}>
                    {w.repositories.length} repo{w.repositories.length === 1 ? "" : "s"}
                  </span>
                </span>
              </label>
            ))}
          </div>

          <label className={styles.checkboxRow}>
            <input
              type="checkbox"
              checked={includeRemotes}
              onChange={(e) => setIncludeRemotes(e.target.checked)}
              disabled={busy}
            />
            <span>Include remote URLs, so the new machine can clone everything</span>
          </label>

          <p className={styles.note}>
            No passwords or tokens go in the file, and credentials embedded in
            remote URLs are stripped. Accounts are recorded as who and where —
            name, email, host, login — and you sign in again on the new
            machine.
          </p>

          {result && (
            <div className={styles.summary}>
              Exported {result.summary.workspaces} workspace
              {result.summary.workspaces === 1 ? "" : "s"} and{" "}
              {result.summary.checkouts} repositor
              {result.summary.checkouts === 1 ? "y" : "ies"} to{"\n"}
              <span className={styles.path}>{result.path}</span>
            </div>
          )}
          {error && <div className={styles.error}>{error}</div>}
        </div>

        <footer className={styles.footer}>
          <button type="button" className={styles.btn} onClick={closeLayoutExport} disabled={busy}>
            {result ? "Close" : "Cancel"}
          </button>
          {!result && (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnPrimary}`}
              onClick={() => void handleExport()}
              disabled={busy || selected.size === 0}
            >
              {busy ? "Exporting…" : "Export…"}
            </button>
          )}
        </footer>
      </div>
    </div>
  );
}
