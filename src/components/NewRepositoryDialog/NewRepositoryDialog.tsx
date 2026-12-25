import { useEffect, useMemo, useState } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { api } from "../../api";
import { useDefaultParent } from "../../hooks/useDefaultParent";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import { usePreferences } from "../../contexts/PreferencesContext";
import { WorkspacePicker } from "../WorkspacePicker";
import type { Uuid } from "../../types";
import styles from "./NewRepositoryDialog.module.css";
import { useEscapeKey } from "../../hooks/useEscapeKey";

interface Props {
  open: boolean;
  onClose: () => void;
  onCreated: (absolutePath: string, workspaceId: Uuid) => void;
}

const GITIGNORE_OPTIONS = [
  { value: "", label: "None" },
  { value: "node", label: "Node / JavaScript / TypeScript" },
  { value: "python", label: "Python" },
  { value: "rust", label: "Rust" },
  { value: "go", label: "Go" },
  { value: "java", label: "Java" },
  { value: "kotlin", label: "Kotlin" },
  { value: "cpp", label: "C / C++" },
  { value: "csharp", label: "C# / .NET" },
  { value: "ruby", label: "Ruby" },
  { value: "swift", label: "Swift" },
  { value: "dart", label: "Dart / Flutter" },
  { value: "elixir", label: "Elixir" },
  { value: "unity", label: "Unity" },
  { value: "visualstudio", label: "Visual Studio" },
  { value: "terraform", label: "Terraform" },
  { value: "tauri", label: "Tauri (frontend + Rust)" },
] as const;

const LICENSE_OPTIONS = [
  { value: "", label: "None" },
  { value: "mit", label: "MIT" },
  { value: "bsd-2-clause", label: "BSD 2-Clause" },
  { value: "bsd-3-clause", label: "BSD 3-Clause" },
  { value: "isc", label: "ISC" },
  { value: "unlicense", label: "The Unlicense (public domain)" },
  { value: "apache-2.0", label: "Apache-2.0 (header only — fetch full text after)" },
  { value: "gpl-3.0", label: "GPL-3.0 (header only — fetch full text after)" },
] as const;

function sanitizeName(s: string): string {
  return s.trim().replace(/[\/\\]+/g, "-").replace(/\s+/g, "-");
}

export function NewRepositoryDialog({ open, onClose, onCreated }: Props) {
  const { workspaces, activeWorkspaceId, ensureWorkspace, refresh } =
    useWorkspaces();
  const { prefs } = usePreferences();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [defaultBranch, setDefaultBranch] = useState(
    prefs.default_branch_name ?? "main"
  );
  const [initReadme, setInitReadme] = useState(true);
  const [gitignore, setGitignore] = useState<string>("");
  const [license, setLicense] = useState<string>("");
  const [licenseHolder, setLicenseHolder] = useState<string>("");
  const [workspaceId, setWorkspaceId] = useState<Uuid | "auto">(
    activeWorkspaceId ?? "auto"
  );
  const [parent, setParent] = useDefaultParent(open, workspaceId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setName("");
    setDescription("");
    setDefaultBranch(prefs.default_branch_name ?? "main");
    setInitReadme(true);
    setGitignore("");
    setLicense("");
    setLicenseHolder("");
    setError(null);
    setBusy(false);
    setWorkspaceId(activeWorkspaceId ?? "auto");
  }, [open, activeWorkspaceId, prefs.repos_base_dir, prefs.default_branch_name]);

  useEscapeKey(open && !busy, onClose);

  const safeName = sanitizeName(name);
  const target = useMemo(() => {
    if (!parent || !safeName) return "";
    return `${parent.replace(/\/+$/, "")}/${safeName}`;
  }, [parent, safeName]);

  if (!open) return null;

  const handleBrowse = async () => {
    const sel = await openDialog({
      directory: true,
      multiple: false,
      title: "Choose parent directory for the new repository",
      defaultPath: parent || undefined,
    });
    if (sel && typeof sel === "string") setParent(sel);
  };

  const handleCreate = async () => {
    if (!safeName || !parent) return;
    setBusy(true);
    setError(null);
    try {
      const path = await api.createRepository(parent, safeName, {
        default_branch: defaultBranch.trim() || "main",
        description: description.trim() || null,
        init_readme: initReadme,
        gitignore_template: gitignore || null,
        license_template: license || null,
        license_holder: licenseHolder.trim() || null,
      });
      const ws =
        workspaceId === "auto"
          ? await ensureWorkspace()
          : { id: workspaceId };
      await api.addRepoToWorkspace(ws.id, path);
      await refresh();
      onCreated(path, ws.id);
      onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.backdrop} onClick={() => !busy && onClose()}>
      <div
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-repo-title"
        onClick={(e) => e.stopPropagation()}
      >
        <header className={styles.header}>
          <h2 id="new-repo-title" className={styles.title}>
            Create a new repository
          </h2>
        </header>
        <div className={styles.body}>
          <div className={styles.row}>
            <label className={styles.label} htmlFor="new-repo-name">
              Name
            </label>
            <input
              id="new-repo-name"
              className={styles.input}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="my-project"
              spellCheck={false}
              autoFocus
              disabled={busy}
            />
          </div>
          <div className={styles.row}>
            <label className={styles.label} htmlFor="new-repo-desc">
              Description
            </label>
            <input
              id="new-repo-desc"
              className={styles.input}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="(optional, lands in README)"
              spellCheck
              disabled={busy}
            />
          </div>
          <div className={styles.row}>
            <label className={styles.label}>Local path</label>
            <div className={styles.parentRow}>
              <input
                className={styles.input}
                value={parent}
                onChange={(e) => setParent(e.target.value)}
                placeholder="/home/you/Documents"
                spellCheck={false}
                disabled={busy}
              />
              <button
                type="button"
                className={styles.btn}
                onClick={handleBrowse}
                disabled={busy}
              >
                Choose…
              </button>
            </div>
          </div>
          {target && (
            <div className={styles.row}>
              <span className={styles.label}>Will create at</span>
              <div className={styles.computed} title={target}>
                {target}
              </div>
            </div>
          )}
          <div className={styles.row}>
            <label className={styles.label} htmlFor="new-repo-branch">
              Default branch
            </label>
            <input
              id="new-repo-branch"
              className={styles.input}
              value={defaultBranch}
              onChange={(e) => setDefaultBranch(e.target.value)}
              placeholder="main"
              spellCheck={false}
              disabled={busy}
            />
          </div>
          <div className={styles.row}>
            <label className={styles.label} htmlFor="new-repo-ws">
              Add to workspace
            </label>
            <WorkspacePicker
              id="new-repo-ws"
              workspaces={workspaces}
              value={workspaceId}
              onChange={setWorkspaceId}
              activeWorkspaceId={activeWorkspaceId}
              disabled={busy}
            />
          </div>
          <div className={styles.optionsBox}>
            <span className={styles.optionsBoxLabel}>Initialize this repo with</span>
            <label className={styles.checkboxRow}>
              <input
                type="checkbox"
                checked={initReadme}
                onChange={(e) => setInitReadme(e.target.checked)}
                disabled={busy}
              />
              <span>
                <code>README.md</code>
                {description && " (description goes here)"}
              </span>
            </label>
            <div className={styles.templateRow}>
              <label className={styles.label} htmlFor="new-repo-gi">
                .gitignore
              </label>
              <select
                id="new-repo-gi"
                className={styles.input}
                value={gitignore}
                onChange={(e) => setGitignore(e.target.value)}
                disabled={busy}
              >
                {GITIGNORE_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </div>
            <div className={styles.templateRow}>
              <label className={styles.label} htmlFor="new-repo-lic">
                License
              </label>
              <select
                id="new-repo-lic"
                className={styles.input}
                value={license}
                onChange={(e) => setLicense(e.target.value)}
                disabled={busy}
              >
                {LICENSE_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </div>
            {license && (
              <div className={styles.templateRow}>
                <label className={styles.label} htmlFor="new-repo-holder">
                  Copyright holder
                </label>
                <input
                  id="new-repo-holder"
                  className={styles.input}
                  value={licenseHolder}
                  onChange={(e) => setLicenseHolder(e.target.value)}
                  placeholder="Your name or organisation"
                  spellCheck={false}
                  disabled={busy}
                />
              </div>
            )}
          </div>
          {prefs.hint_mode && target && (
            <div className={styles.hint}>
              git init --initial-branch={defaultBranch || "main"} {target}
            </div>
          )}
          {error && <div className={styles.error}>{error}</div>}
        </div>
        <footer className={styles.footer}>
          <span className={styles.footerStatus}>
            {busy ? "Creating…" : safeName && parent ? "Ready" : "Fill name + path"}
          </span>
          <div>
            <button
              type="button"
              className={styles.btn}
              style={{ marginRight: 8 }}
              onClick={onClose}
              disabled={busy}
            >
              Cancel
            </button>
            <button
              type="button"
              className={`${styles.btn} ${styles.btnPrimary}`}
              onClick={handleCreate}
              disabled={busy || !safeName || !parent}
            >
              {busy ? "Creating…" : "Create repository"}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
