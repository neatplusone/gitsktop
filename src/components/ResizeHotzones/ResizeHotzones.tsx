import { useEffect, useState } from "react";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import styles from "./ResizeHotzones.module.css";

const win = getCurrentWebviewWindow();

// Tauri 2's ResizeDirection accepts these strings.
type Direction =
  | "Top"
  | "Bottom"
  | "Left"
  | "Right"
  | "TopLeft"
  | "TopRight"
  | "BottomLeft"
  | "BottomRight";

function makeHandler(dir: Direction) {
  return (e: React.PointerEvent<HTMLDivElement>) => {
    // Left click only — right-click on edges shouldn't start a resize.
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    // Tauri 2's API exposes startResizeDragging on the window/webviewWindow
    // class. Cast to unknown to keep TS happy across patch versions.
    const w = win as unknown as {
      startResizeDragging?: (d: Direction) => Promise<void>;
    };
    if (typeof w.startResizeDragging !== "function") {
      console.warn("[ResizeHotzones] startResizeDragging not available on this Tauri build");
      return;
    }
    w.startResizeDragging(dir).catch((err) =>
      console.error(`[ResizeHotzones] ${dir} failed:`, err)
    );
  };
}

/** Overlay invisible resize hotzones around the four edges + four corners of
 * the window. Hidden while maximized (a maximized window doesn't resize). */
export function ResizeHotzones() {
  const [isMaximized, setIsMaximized] = useState(false);

  useEffect(() => {
    let cancelled = false;
    win.isMaximized()
      .then((m) => !cancelled && setIsMaximized(m))
      .catch(() => {});
    const unlistenP = win.onResized(async () => {
      try {
        const m = await win.isMaximized();
        if (!cancelled) setIsMaximized(m);
      } catch {
        /* ignore */
      }
    });
    return () => {
      cancelled = true;
      unlistenP.then((u) => u()).catch(() => {});
    };
  }, []);

  if (isMaximized) return null;

  return (
    <>
      <div className={`${styles.zone} ${styles.top}`} onPointerDown={makeHandler("Top")} />
      <div className={`${styles.zone} ${styles.bottom}`} onPointerDown={makeHandler("Bottom")} />
      <div className={`${styles.zone} ${styles.left}`} onPointerDown={makeHandler("Left")} />
      <div className={`${styles.zone} ${styles.right}`} onPointerDown={makeHandler("Right")} />
      <div className={`${styles.zone} ${styles.topLeft}`} onPointerDown={makeHandler("TopLeft")} />
      <div className={`${styles.zone} ${styles.topRight}`} onPointerDown={makeHandler("TopRight")} />
      <div className={`${styles.zone} ${styles.bottomLeft}`} onPointerDown={makeHandler("BottomLeft")} />
      <div className={`${styles.zone} ${styles.bottomRight}`} onPointerDown={makeHandler("BottomRight")} />
    </>
  );
}
