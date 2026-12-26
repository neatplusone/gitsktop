import { useEffect } from "react";
import { useUI } from "../../contexts/UIContext";
import styles from "./ShortcutsModal.module.css";

/** A single shortcut row. `keys` is split on "+" and rendered as <kbd> chips. */
interface Shortcut {
  keys: string;
  label: string;
}

interface Group {
  title: string;
  items: Shortcut[];
}

// Kept in sync by hand with the Titlebar menu accelerators + the component
// listeners (CommitArea Ctrl+Enter, PreferencesContext Ctrl+,). The menu is
// the source of truth; when a shortcut changes there, mirror it here.
const GROUPS: Group[] = [
  {
    title: "Repositories",
    items: [
      { keys: "Ctrl+K", label: "Search repositories in every workspace" },
      { keys: "Ctrl+T", label: "Show the repository list" },
      { keys: "Ctrl+Click", label: "Pick several repositories in the sidebar" },
      { keys: "Shift+Click", label: "Pick a range of repositories in the sidebar" },
      { keys: "Ctrl+N", label: "New repository…" },
      { keys: "Ctrl+O", label: "Add local repository…" },
      { keys: "Ctrl+Shift+O", label: "Clone repository…" },
      { keys: "Ctrl+Backspace", label: "Remove current repository…" },
    ],
  },
  {
    title: "Working with changes",
    items: [
      { keys: "Ctrl+1", label: "Show Changes tab" },
      { keys: "Ctrl+2", label: "Show History tab" },
      { keys: "Ctrl+G", label: "Go to the commit summary" },
      { keys: "Ctrl+Enter", label: "Commit (from the summary/description fields)" },
      { keys: "Ctrl+F", label: "Find in the diff when it has focus, otherwise filter the list" },
    ],
  },
  {
    title: "Syncing",
    items: [
      { keys: "Ctrl+P", label: "Push (Force push when the branch has diverged)" },
      { keys: "Ctrl+Shift+P", label: "Pull" },
      { keys: "Ctrl+Shift+T", label: "Fetch" },
    ],
  },
  {
    title: "Branches",
    items: [
      { keys: "Ctrl+B", label: "Show branches" },
      { keys: "Ctrl+Shift+N", label: "New branch…" },
      { keys: "Ctrl+Shift+M", label: "Merge into current branch…" },
    ],
  },
  {
    title: "Tools",
    items: [
      { keys: "Ctrl+`", label: "Open in terminal" },
      { keys: "Ctrl+Shift+A", label: "Open in external editor" },
      { keys: "Ctrl+,", label: "Preferences" },
    ],
  },
  {
    title: "Window",
    items: [
      { keys: "Ctrl+=", label: "Zoom in" },
      { keys: "Ctrl+-", label: "Zoom out" },
      { keys: "Ctrl+0", label: "Reset zoom" },
      { keys: "Ctrl+9", label: "Widen the sidebar" },
      { keys: "Ctrl+8", label: "Narrow the sidebar" },
      { keys: "F11", label: "Toggle full screen" },
      { keys: "F12", label: "Toggle developer tools" },
    ],
  },
];

function KeyCombo({ keys }: { keys: string }) {
  const parts = keys.split("+");
  return (
    <span className={styles.combo}>
      {parts.map((k, i) => (
        <kbd key={i} className={styles.kbd}>
          {k}
        </kbd>
      ))}
    </span>
  );
}

export function ShortcutsModal() {
  const { shortcutsOpen, closeShortcuts } = useUI();

  useEffect(() => {
    if (!shortcutsOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        closeShortcuts();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [shortcutsOpen, closeShortcuts]);

  if (!shortcutsOpen) return null;

  return (
    <div className={styles.backdrop} onClick={closeShortcuts}>
      <div
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-labelledby="shortcuts-title"
        onClick={(e) => e.stopPropagation()}
      >
        <header className={styles.header}>
          <h2 id="shortcuts-title" className={styles.title}>
            Keyboard shortcuts
          </h2>
          <p className={styles.note}>
            On macOS, use ⌘ where Ctrl is shown.
          </p>
        </header>
        <div className={styles.body}>
          {GROUPS.map((g) => (
            <section key={g.title} className={styles.group}>
              <div className={styles.groupTitle}>{g.title}</div>
              <ul className={styles.list}>
                {g.items.map((s) => (
                  <li key={s.keys + s.label} className={styles.row}>
                    <span className={styles.rowLabel}>{s.label}</span>
                    <KeyCombo keys={s.keys} />
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
        <footer className={styles.footer}>
          <button
            type="button"
            className={styles.btn}
            onClick={closeShortcuts}
          >
            Close
          </button>
        </footer>
      </div>
    </div>
  );
}
