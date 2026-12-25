import { useEffect, useMemo, useState } from "react";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import { AccountsPane } from "../AccountsPane/AccountsPane";
import { IdentitiesManager } from "./IdentitiesManager";
import styles from "./IdentitiesModal.module.css";

function basename(p: string) {
  const norm = p.replace(/[\\/]+$/, "");
  const idx = Math.max(norm.lastIndexOf("/"), norm.lastIndexOf("\\"));
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

interface Props {
  open: boolean;
  onClose: () => void;
  /** Tab to show when (re)opened. Lets callers like the workspace identity row
   *  land on "identities" instead of the default "accounts". */
  initialTab?: Tab;
}

type Tab = "accounts" | "identities";

export function IdentitiesModal({ open, onClose, initialTab = "accounts" }: Props) {
  const { activeWorkspace, activeRepoPath } = useWorkspaces();
  const [tab, setTab] = useState<Tab>(initialTab);
  // Remount the identities pane each time it's shown (or an account changes)
  // so its list reloads — bumping this key forces a fresh mount + reload.
  const [reloadKey, setReloadKey] = useState(0);

  const subtitle = useMemo(() => {
    if (!activeWorkspace) return "No active workspace";
    return activeRepoPath
      ? `${activeWorkspace.name} · ${basename(activeRepoPath)}`
      : `Workspace "${activeWorkspace.name}"`;
  }, [activeWorkspace, activeRepoPath]);

  // Land on the requested tab each time the modal opens (the slot may differ
  // per trigger — e.g. the workspace identity row asks for "identities").
  useEffect(() => {
    if (open) setTab(initialTab);
  }, [open, initialTab]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div className={styles.backdrop} onClick={onClose}>
      <div
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-labelledby="identities-title"
        onClick={(e) => e.stopPropagation()}
      >
        <header className={styles.header}>
          <h2 id="identities-title" className={styles.title}>
            Accounts &amp; Identities
          </h2>
          <span className={styles.subtitle}>{subtitle}</span>
        </header>
        <div className={styles.tabs}>
          <button
            type="button"
            className={`${styles.tab} ${tab === "accounts" ? styles.tabActive : ""}`}
            onClick={() => setTab("accounts")}
          >
            Accounts
          </button>
          <button
            type="button"
            className={`${styles.tab} ${tab === "identities" ? styles.tabActive : ""}`}
            onClick={() => setTab("identities")}
          >
            Identities
          </button>
        </div>
        <div className={styles.body}>
          {tab === "accounts" && (
            <AccountsPane onAccountChange={() => setReloadKey((k) => k + 1)} />
          )}
          {tab === "identities" && <IdentitiesManager key={reloadKey} />}
        </div>
        <footer className={styles.footer}>
          <span className={styles.footerInfo}>
            Resolution order: repo override → workspace default → git config
          </span>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnPrimary}`}
            onClick={onClose}
          >
            Done
          </button>
        </footer>
      </div>
    </div>
  );
}
