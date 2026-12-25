import { useEffect, useRef } from "react";
import { useUI } from "../../contexts/UIContext";
import styles from "../ContextMenu/ContextMenu.module.css";

interface Props {
  anchor: DOMRect;
  onClose: () => void;
}

/** Small popover anchored under the "+" button on the Sidebar repo section
 * header. Just an entry point — the three flows (Clone / Add existing /
 * Initialize new) live as modals on App.tsx and are opened via UIContext. */
export function AddRepoMenu({ anchor, onClose }: Props) {
  const { openClone, openAddLocal, openNewRepo, openBulkAdd } = useUI();
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null;
      if (!t) return;
      if (ref.current && ref.current.contains(t)) return;
      if (t.closest("[data-add-repo-trigger]")) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  const top = anchor.bottom + 4;
  const left = Math.min(anchor.left, window.innerWidth - 240);

  return (
    <div ref={ref} className={styles.menu} style={{ top, left }} role="menu">
      <button
        type="button"
        className={styles.item}
        onClick={() => {
          openClone();
          onClose();
        }}
      >
        <span>Clone repository…</span>
      </button>
      <button
        type="button"
        className={styles.item}
        onClick={() => {
          openAddLocal();
          onClose();
        }}
      >
        <span>Add local repository…</span>
      </button>
      <button
        type="button"
        className={styles.item}
        onClick={() => {
          openNewRepo();
          onClose();
        }}
      >
        <span>Create a new repository…</span>
      </button>
      <button
        type="button"
        className={styles.item}
        onClick={() => {
          openBulkAdd();
          onClose();
        }}
      >
        <span>Bulk add…</span>
      </button>
    </div>
  );
}
