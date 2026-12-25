import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent, PointerEvent } from "react";
import styles from "./ColorPicker.module.css";

interface Hsva {
  h: number; // 0-360
  s: number; // 0-1
  v: number; // 0-1
  a: number; // 0-1
}

interface Props {
  value: string;
  onChange: (hex: string) => void;
  presets?: string[];
  disabled?: boolean;
}

// Accepts 3, 4, 6, or 8 hex digits. 4 = RGBA shorthand; 8 = RRGGBBAA.
const HEX_RE = /^#?([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

function clamp(n: number, lo: number, hi: number) {
  return Math.max(lo, Math.min(hi, n));
}

const toHexByte = (n: number) =>
  clamp(Math.round(n), 0, 255).toString(16).padStart(2, "0");

/// Canonicalize any accepted hex form to lowercase #RRGGBBAA. Returns null
/// if the input is not a valid hex colour. Alpha defaults to "ff" when
/// absent, so #abc → #aabbccff.
function canonHex(hex: string): string | null {
  const m = HEX_RE.exec(hex);
  if (!m) return null;
  let raw = m[1]!;
  if (raw.length === 3 || raw.length === 4) {
    raw = raw
      .split("")
      .map((c) => c + c)
      .join("");
  }
  if (raw.length === 6) raw += "ff";
  return "#" + raw.toLowerCase();
}

function hexToHsva(hex: string): Hsva | null {
  const norm = canonHex(hex);
  if (!norm) return null;
  const r = parseInt(norm.slice(1, 3), 16) / 255;
  const g = parseInt(norm.slice(3, 5), 16) / 255;
  const b = parseInt(norm.slice(5, 7), 16) / 255;
  const a = parseInt(norm.slice(7, 9), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d !== 0) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  const s = max === 0 ? 0 : d / max;
  return { h, s, v: max, a };
}

function hsvToRgb(h: number, s: number, v: number): { r: number; g: number; b: number } {
  const c = v * s;
  const hp = h / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let rp = 0;
  let gp = 0;
  let bp = 0;
  if (hp < 1) [rp, gp, bp] = [c, x, 0];
  else if (hp < 2) [rp, gp, bp] = [x, c, 0];
  else if (hp < 3) [rp, gp, bp] = [0, c, x];
  else if (hp < 4) [rp, gp, bp] = [0, x, c];
  else if (hp < 5) [rp, gp, bp] = [x, 0, c];
  else [rp, gp, bp] = [c, 0, x];
  const m = v - c;
  return {
    r: Math.round((rp + m) * 255),
    g: Math.round((gp + m) * 255),
    b: Math.round((bp + m) * 255),
  };
}

/// Emits 6-digit hex when the colour is fully opaque, 8-digit otherwise.
/// This keeps presets like "#1d9e75" stable round-trips when alpha = 1.
function hsvaToHex({ h, s, v, a }: Hsva): string {
  const { r, g, b } = hsvToRgb(h, s, v);
  const base = "#" + toHexByte(r) + toHexByte(g) + toHexByte(b);
  if (a >= 1) return base;
  return base + toHexByte(a * 255);
}

function eqHex(a: string, b: string): boolean {
  const na = canonHex(a);
  const nb = canonHex(b);
  if (!na || !nb) return a.toLowerCase() === b.toLowerCase();
  return na === nb;
}

export function ColorPicker({ value, onChange, presets, disabled }: Props) {
  const initial = hexToHsva(value) ?? { h: 0, s: 0, v: 0, a: 1 };
  const [hsva, setHsva] = useState<Hsva>(initial);
  const [hexInput, setHexInput] = useState<string>(value);
  const [hexInvalid, setHexInvalid] = useState(false);
  const svRef = useRef<HTMLDivElement | null>(null);
  const hueRef = useRef<HTMLDivElement | null>(null);
  const alphaRef = useRef<HTMLDivElement | null>(null);

  // Sync from outside when `value` changes and it doesn't already match what
  // our HSVA state implies (avoids round-trip jitter when WE emitted it).
  useEffect(() => {
    if (!eqHex(hsvaToHex(hsva), value)) {
      const next = hexToHsva(value);
      if (next) {
        // Preserve hue when saturation collapses to 0 — keeps the hue
        // slider thumb visually stable while the user drags into a corner.
        setHsva((cur) => ({
          h: next.s === 0 ? cur.h : next.h,
          s: next.s,
          v: next.v,
          a: next.a,
        }));
        setHexInput(value);
        setHexInvalid(false);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  const commit = (next: Hsva) => {
    setHsva(next);
    const hex = hsvaToHex(next);
    setHexInput(hex);
    setHexInvalid(false);
    if (!eqHex(hex, value)) onChange(hex);
  };

  // SV drag — element-relative coords clamped to [0,1].
  const updateSvFromEvent = (clientX: number, clientY: number) => {
    const el = svRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const s = clamp((clientX - rect.left) / rect.width, 0, 1);
    const v = 1 - clamp((clientY - rect.top) / rect.height, 0, 1);
    commit({ ...hsva, s, v });
  };

  const onSvPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (disabled) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    updateSvFromEvent(e.clientX, e.clientY);
  };
  const onSvPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (disabled) return;
    if (e.buttons === 0) return;
    updateSvFromEvent(e.clientX, e.clientY);
  };

  const updateHueFromEvent = (clientX: number) => {
    const el = hueRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const h = clamp((clientX - rect.left) / rect.width, 0, 1) * 360;
    commit({ ...hsva, h });
  };

  const onHuePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (disabled) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    updateHueFromEvent(e.clientX);
  };
  const onHuePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (disabled) return;
    if (e.buttons === 0) return;
    updateHueFromEvent(e.clientX);
  };

  const updateAlphaFromEvent = (clientX: number) => {
    const el = alphaRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const a = clamp((clientX - rect.left) / rect.width, 0, 1);
    commit({ ...hsva, a });
  };

  const onAlphaPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (disabled) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    updateAlphaFromEvent(e.clientX);
  };
  const onAlphaPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (disabled) return;
    if (e.buttons === 0) return;
    updateAlphaFromEvent(e.clientX);
  };

  const onSvKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    const step = e.shiftKey ? 0.1 : 0.02;
    let { s, v } = hsva;
    switch (e.key) {
      case "ArrowLeft":
        s = clamp(s - step, 0, 1);
        break;
      case "ArrowRight":
        s = clamp(s + step, 0, 1);
        break;
      case "ArrowUp":
        v = clamp(v + step, 0, 1);
        break;
      case "ArrowDown":
        v = clamp(v - step, 0, 1);
        break;
      default:
        return;
    }
    e.preventDefault();
    commit({ ...hsva, s, v });
  };

  const onHueKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    const step = e.shiftKey ? 15 : 3;
    let h = hsva.h;
    if (e.key === "ArrowLeft") h = (h - step + 360) % 360;
    else if (e.key === "ArrowRight") h = (h + step) % 360;
    else return;
    e.preventDefault();
    commit({ ...hsva, h });
  };

  const onAlphaKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    const step = e.shiftKey ? 0.1 : 0.02;
    let a = hsva.a;
    if (e.key === "ArrowLeft") a = clamp(a - step, 0, 1);
    else if (e.key === "ArrowRight") a = clamp(a + step, 0, 1);
    else return;
    e.preventDefault();
    commit({ ...hsva, a });
  };

  const onHexChange = (raw: string) => {
    setHexInput(raw);
    const norm = canonHex(raw);
    if (!norm) {
      setHexInvalid(raw.trim() !== "");
      return;
    }
    setHexInvalid(false);
    const next = hexToHsva(norm);
    if (next) {
      setHsva((cur) => ({
        h: next.s === 0 ? cur.h : next.h,
        s: next.s,
        v: next.v,
        a: next.a,
      }));
      const emit = hsvaToHex(next);
      if (!eqHex(emit, value)) onChange(emit);
    }
  };

  const hueBg = hsvaToHex({ h: hsva.h, s: 1, v: 1, a: 1 });
  const rgbOpaque = hsvToRgb(hsva.h, hsva.s, hsva.v);
  const previewHex = hsvaToHex(hsva);
  // CSS-friendly transparent/opaque endpoints for the alpha gradient track.
  // Using rgba() lets the underlying checkerboard show through.
  const alphaTransparent = `rgba(${rgbOpaque.r}, ${rgbOpaque.g}, ${rgbOpaque.b}, 0)`;
  const alphaOpaque = `rgba(${rgbOpaque.r}, ${rgbOpaque.g}, ${rgbOpaque.b}, 1)`;

  return (
    <div className={styles.root}>
      <div
        ref={svRef}
        className={styles.svBox}
        style={{ background: hueBg }}
        role="slider"
        tabIndex={0}
        aria-label="Saturation and brightness"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(hsva.s * 100)}
        aria-valuetext={`saturation ${Math.round(hsva.s * 100)}%, brightness ${Math.round(hsva.v * 100)}%`}
        onPointerDown={onSvPointerDown}
        onPointerMove={onSvPointerMove}
        onKeyDown={onSvKey}
      >
        <div className={styles.svWhite} />
        <div className={styles.svBlack} />
        <div
          className={styles.svThumb}
          style={{
            left: `${hsva.s * 100}%`,
            top: `${(1 - hsva.v) * 100}%`,
          }}
        />
      </div>

      <div
        ref={hueRef}
        className={styles.hueBar}
        role="slider"
        tabIndex={0}
        aria-label="Hue"
        aria-valuemin={0}
        aria-valuemax={360}
        aria-valuenow={Math.round(hsva.h)}
        onPointerDown={onHuePointerDown}
        onPointerMove={onHuePointerMove}
        onKeyDown={onHueKey}
      >
        <div
          className={styles.hueThumb}
          style={{ left: `${(hsva.h / 360) * 100}%` }}
        />
      </div>

      <div
        ref={alphaRef}
        className={`${styles.alphaBar} ${styles.checker}`}
        role="slider"
        tabIndex={0}
        aria-label="Opacity"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(hsva.a * 100)}
        onPointerDown={onAlphaPointerDown}
        onPointerMove={onAlphaPointerMove}
        onKeyDown={onAlphaKey}
      >
        <div
          className={styles.alphaTrack}
          style={{
            background: `linear-gradient(to right, ${alphaTransparent}, ${alphaOpaque})`,
          }}
        />
        <div
          className={styles.hueThumb}
          style={{ left: `${hsva.a * 100}%` }}
        />
      </div>

      <div className={styles.hexRow}>
        <div className={`${styles.preview} ${styles.checker}`} aria-hidden="true">
          <div
            className={styles.previewFill}
            style={{ background: previewHex }}
          />
        </div>
        <input
          type="text"
          className={`${styles.hexInput} ${hexInvalid ? styles.hexInputInvalid : ""}`}
          value={hexInput}
          onChange={(e) => onHexChange(e.target.value)}
          spellCheck={false}
          aria-label="Hex colour value (3, 4, 6, or 8 digits)"
          disabled={disabled}
        />
      </div>

      {presets && presets.length > 0 && (
        <div className={styles.presetRow}>
          {presets.map((p) => {
            const active = eqHex(p, previewHex);
            return (
              <button
                key={p}
                type="button"
                className={`${styles.preset} ${active ? styles.presetActive : ""}`}
                style={{ background: p }}
                aria-label={`Preset colour ${p}`}
                onClick={() => {
                  const next = hexToHsva(p);
                  if (next) commit(next);
                }}
                disabled={disabled}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}
