import { useEffect, useRef } from "react";
import { ColorPicker } from "./ColorPicker";
import styles from "./ColorPickerPopover.module.css";
import { useEscapeKey } from "../../hooks/useEscapeKey";

interface Props {
  value: string;
  anchor: DOMRect;
  presets?: string[];
  onChange: (hex: string) => void;
  onClose: () => void;
}

export function ColorPickerPopover({
  value,
  anchor,
  presets,
  onChange,
  onClose,
}: Props) {
  const ref = useRef<HTMLDivElement | null>(null);

  // The hex field is a text input, so Escape has to reach the IME first.
  useEscapeKey(true, onClose);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const t = e.target as HTMLElement;
      if (ref.current && ref.current.contains(t)) return;
      onClose();
    };
    document.addEventListener("mousedown", onDown);
    return () => {
      document.removeEventListener("mousedown", onDown);
    };
  }, [onClose]);

  // Place to the right of the anchor when there's room, otherwise below.
  // Clamp on-screen with an 8px margin.
  const POPOVER_W = 232;
  const POPOVER_H_APPROX = 260;
  const margin = 8;
  let left = anchor.right + 6;
  let top = anchor.top - 4;
  if (left + POPOVER_W > window.innerWidth - margin) {
    left = Math.max(margin, anchor.left);
    top = anchor.bottom + 6;
  }
  if (top + POPOVER_H_APPROX > window.innerHeight - margin) {
    top = Math.max(margin, window.innerHeight - margin - POPOVER_H_APPROX);
  }

  return (
    <div
      ref={ref}
      className={styles.popover}
      style={{ top, left }}
      role="dialog"
      aria-label="Pick a colour"
      data-color-picker-popover
    >
      <ColorPicker
        value={value}
        onChange={onChange}
        presets={presets}
      />
    </div>
  );
}
