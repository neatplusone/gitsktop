import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { nextMenuIndex } from "../../utils/menuNav";
import styles from "./ContextMenu.module.css";

export interface ContextMenuItem {
  label?: string;
  onClick?: () => void;
  disabled?: boolean;
  /** Hover text. Worth setting whenever `disabled` is true for a reason the
   *  label does not carry — a greyed-out item with no explanation is a dead
   *  end, which is the note already left beside the sign-in menu. */
  title?: string;
  danger?: boolean;
  shortcut?: string;
  separator?: boolean;
  custom?: ReactNode;
  submenu?: ContextMenuItem[];
}

interface Props {
  x: number;
  y: number;
  items: ContextMenuItem[];
  onClose: () => void;
  /// When this menu is itself a submenu, the parent passes its own ref so
  /// outside-click detection treats clicks on the parent as "inside".
  parentRef?: React.RefObject<HTMLDivElement | null>;
}

export function ContextMenu({ x, y, items, onClose, parentRef }: Props) {
  const ref = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [openSub, setOpenSub] = useState<{ idx: number; x: number; y: number } | null>(
    null
  );

  useEffect(() => {
    const isInside = (target: Node) =>
      ref.current?.contains(target) || parentRef?.current?.contains(target);
    const onDown = (e: MouseEvent) => {
      if (!isInside(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      // An open submenu is listening too and owns the arrows.
      if ((e.key === "ArrowDown" || e.key === "ArrowUp") && !openSub) {
        e.preventDefault();
        const current = itemRefs.current.findIndex(
          (el) => el !== null && el === document.activeElement
        );
        const nav = items.map((it) => ({
          separator: it.separator || !!it.custom,
          disabled: it.disabled,
        }));
        const dir = e.key === "ArrowDown" ? 1 : -1;
        itemRefs.current[nextMenuIndex(nav, current, dir)]?.focus();
        return;
      }
      if (e.key !== "Escape") return;
      // If a submenu is open, close that first; let the parent stay.
      if (openSub) {
        setOpenSub(null);
        e.stopPropagation();
        return;
      }
      onClose();
    };
    // Defer the mouse listeners by one tick. The right-click that mounts us
    // also fires `mousedown` + `contextmenu`; if we listen synchronously,
    // React 18 auto-batches our setState(open) with the document handler's
    // setState(close) — close wins and the menu silently fails to appear on
    // the second right-click. Keydown can register synchronously since the
    // event already finished by the time we mount.
    document.addEventListener("keydown", onKey);
    const id = window.setTimeout(() => {
      document.addEventListener("mousedown", onDown);
      document.addEventListener("contextmenu", onDown);
    }, 0);
    return () => {
      window.clearTimeout(id);
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("contextmenu", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [onClose, openSub, parentRef, items]);

  // Clamp so the menu doesn't go off-screen.
  const left = Math.min(x, window.innerWidth - 220);
  const top = Math.min(y, window.innerHeight - items.length * 28 - 16);

  const openSubmenuFor = (idx: number) => {
    const node = itemRefs.current[idx];
    if (!node) return;
    const rect = node.getBoundingClientRect();
    const subWidth = 220;
    const flipsLeft = rect.right + subWidth > window.innerWidth - 8;
    const sx = flipsLeft ? rect.left - subWidth : rect.right;
    const sy = rect.top - 4;
    setOpenSub({ idx, x: sx, y: sy });
  };

  return (
    <div
      ref={ref}
      className={styles.menu}
      style={{ left, top }}
      role="menu"
      onContextMenu={(e) => e.preventDefault()}
    >
      {items.map((it, i) => {
        if (it.separator) {
          return <div key={i} className={styles.separator} />;
        }
        if (it.custom) {
          return <div key={i}>{it.custom}</div>;
        }
        const hasSub = !!it.submenu && it.submenu.length > 0;
        return (
          <button
            key={i}
            ref={(el) => {
              itemRefs.current[i] = el;
            }}
            type="button"
            className={`${styles.item} ${it.danger ? styles.itemDanger : ""} ${
              hasSub ? styles.hasSubmenu : ""
            }`}
            disabled={it.disabled}
            title={it.title}
            onMouseEnter={() => {
              if (hasSub && !it.disabled) openSubmenuFor(i);
              else if (openSub) setOpenSub(null);
            }}
            onClick={() => {
              if (hasSub) {
                openSubmenuFor(i);
                return;
              }
              it.onClick?.();
              onClose();
            }}
          >
            <span>{it.label}</span>
            {hasSub ? (
              <span className={styles.chevron} aria-hidden="true">
                ▸
              </span>
            ) : (
              it.shortcut && <span className={styles.shortcut}>{it.shortcut}</span>
            )}
          </button>
        );
      })}
      {openSub && items[openSub.idx]?.submenu && (
        <ContextMenu
          x={openSub.x}
          y={openSub.y}
          items={items[openSub.idx].submenu!}
          onClose={onClose}
          parentRef={ref}
        />
      )}
    </div>
  );
}

export { styles as contextMenuStyles };
