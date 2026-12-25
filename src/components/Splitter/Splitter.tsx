import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { nudgePane, paneKeyDelta } from "../../utils/paneSize";
import styles from "./Splitter.module.css";

interface Props {
  first: ReactNode;
  second: ReactNode;
  initialFirstSize?: number;
  minFirst?: number;
  maxFirst?: number;
  storageKey?: string;
  /** This pane answers Ctrl+9 / Ctrl+8. One per window: the app's main sidebar. */
  respondsToPaneShortcut?: boolean;
}

/** Fired with `detail` as the pixel change. A DOM event because the shortcut lives
 *  in the titlebar and the size is state here. */
export const PANE_NUDGE_EVENT = "gitsktop:pane-nudge";

/** Horizontal two-pane splitter (left + handle + right) with a draggable
 * divider. Optional storageKey persists the size to localStorage so it
 * survives reloads. */
export function HSplit({
  first,
  second,
  initialFirstSize = 220,
  minFirst = 120,
  maxFirst = 600,
  storageKey,
  respondsToPaneShortcut = false,
}: Props) {
  const [size, setSize] = useState<number>(() => {
    if (storageKey) {
      const v = Number(localStorage.getItem(storageKey));
      if (Number.isFinite(v) && v >= minFirst && v <= maxFirst) return v;
    }
    return initialFirstSize;
  });
  const [dragging, setDragging] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!storageKey) return;
    localStorage.setItem(storageKey, String(size));
  }, [size, storageKey]);

  useEffect(() => {
    if (!respondsToPaneShortcut) return;
    const onNudge = (e: Event) => {
      const delta = (e as CustomEvent<number>).detail;
      setSize((s) => nudgePane(s, delta, minFirst, maxFirst));
    };
    window.addEventListener(PANE_NUDGE_EVENT, onNudge);
    return () => window.removeEventListener(PANE_NUDGE_EVENT, onNudge);
  }, [respondsToPaneShortcut, minFirst, maxFirst]);

  const onMove = useCallback(
    (e: PointerEvent) => {
      if (!rootRef.current) return;
      const rect = rootRef.current.getBoundingClientRect();
      const next = Math.min(maxFirst, Math.max(minFirst, e.clientX - rect.left));
      setSize(next);
    },
    [minFirst, maxFirst]
  );

  const onUp = useCallback(() => {
    setDragging(false);
    document.removeEventListener("pointermove", onMove);
    document.removeEventListener("pointerup", onUp);
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
  }, [onMove]);

  const onDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(true);
    document.addEventListener("pointermove", onMove);
    document.addEventListener("pointerup", onUp);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  };

  return (
    <div
      ref={rootRef}
      className={`${styles.root} ${styles.rootHorizontal}`}
      style={{ gridTemplateColumns: `${size}px 4px 1fr` }}
    >
      <div className={styles.firstPane}>{first}</div>
      <div
        className={`${styles.handle} ${dragging ? styles.handleDragging : ""}`}
        onPointerDown={onDown}
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize pane"
        aria-valuenow={Math.round(size)}
        aria-valuemin={minFirst}
        aria-valuemax={maxFirst}
        tabIndex={0}
        onKeyDown={(e) => {
          const delta = paneKeyDelta(e.key, e.shiftKey);
          if (delta === null) return;
          e.preventDefault();
          setSize((s) => nudgePane(s, delta, minFirst, maxFirst));
        }}
      />
      <div className={styles.secondPane}>{second}</div>
    </div>
  );
}
