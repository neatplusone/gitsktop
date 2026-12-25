import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown } from "lucide-react";
import { Avatar } from "../Avatar/Avatar";
import styles from "./SearchableDropdown.module.css";
import { isComposingEvent } from "../../utils/ime";
import { useEscapeKey } from "../../hooks/useEscapeKey";

export interface DropdownOption {
  value: string;
  label: string;
  /** Secondary muted text shown under the label (e.g. host, "your account"). */
  sublabel?: string;
  /** When set, an Avatar is shown left of the label (initials from this name). */
  avatarName?: string;
  /** Real profile-picture URL for the Avatar; falls back to initials if absent
   *  or the image fails to load. */
  avatarUrl?: string | null;
  /** Small pill shown right of the label (e.g. "org"). */
  badge?: string;
}

interface Props {
  options: DropdownOption[];
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  loading?: boolean;
  /** Shown on the trigger when nothing matches `value` (or while loading). */
  placeholder?: string;
  /** Show the filter input only when there are more than this many options.
   *  Default 7 — a couple of accounts never need a search box. */
  searchThreshold?: number;
  searchPlaceholder?: string;
  ariaLabel?: string;
  id?: string;
}

/** A custom (non-native) dropdown/select with an optional search field that
 *  only appears once the list grows past `searchThreshold`. Modeled on the
 *  EmailPickerDropdown / BranchPopover patterns: fixed-positioned popover
 *  anchored to its trigger, outside-click + Escape close, keyboard nav. */
export function SearchableDropdown({
  options,
  value,
  onChange,
  disabled,
  loading,
  placeholder = "Select…",
  searchThreshold = 7,
  searchPlaceholder = "Filter…",
  ariaLabel,
  id,
}: Props) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const [highlight, setHighlight] = useState(0);
  const [rect, setRect] = useState<DOMRect | null>(null);
  const [flipUp, setFlipUp] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);

  const selected = options.find((o) => o.value === value) ?? null;
  const showSearch = options.length > searchThreshold;

  const filtered = useMemo(() => {
    const q = filter.toLowerCase().trim();
    if (!q) return options;
    return options.filter(
      (o) =>
        o.label.toLowerCase().includes(q) ||
        (o.sublabel ?? "").toLowerCase().includes(q)
    );
  }, [options, filter]);

  // Position the popover under (or above) the trigger when it opens.
  useLayoutEffect(() => {
    if (!open || !triggerRef.current) return;
    const r = triggerRef.current.getBoundingClientRect();
    setRect(r);
    setFlipUp(r.bottom + 300 > window.innerHeight && r.top > window.innerHeight - r.bottom);
  }, [open]);

  // Reset transient state each time it opens.
  useEffect(() => {
    if (!open) return;
    setFilter("");
    const sel = options.findIndex((o) => o.value === value);
    setHighlight(sel >= 0 ? sel : 0);
  }, [open, options, value]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node | null;
      if (!t) return;
      if (popRef.current?.contains(t)) return;
      if (triggerRef.current?.contains(t)) return;
      setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => {
      document.removeEventListener("mousedown", onDown);
    };
  }, [open]);

  // Document-level rather than on the input, so it closes even when nothing
  // is focused — the small-list case renders no filter box to receive keys.
  // `claim` is the pattern this component originally worked out by hand and
  // the hook now owns: without it, Escape closes the dropdown *and* the host
  // dialog behind it. The move also brings the IME guard, which the
  // hand-rolled version never had on its document listener.
  useEscapeKey(
    open,
    () => {
      setOpen(false);
      triggerRef.current?.focus();
    },
    { claim: true }
  );

  const commit = (v: string) => {
    onChange(v);
    setOpen(false);
    triggerRef.current?.focus();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    // Never act on a keystroke that is confirming an IME candidate.
    if (isComposingEvent(e)) return;
    // No Escape branch: `useEscapeKey(..., { claim: true })` above takes it in
    // the capture phase and stops propagation, so a non-composing Escape never
    // reaches this handler at all.
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setHighlight((h) => Math.min(filtered.length - 1, h + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setHighlight((h) => Math.max(0, h - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const opt = filtered[highlight];
      if (opt) commit(opt.value);
    }
  };

  const triggerLabel = loading
    ? "Loading…"
    : selected
      ? selected.label
      : placeholder;

  return (
    <div className={styles.wrap}>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        className={styles.trigger}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        disabled={disabled || loading}
        onClick={() => setOpen((v) => !v)}
      >
        {selected?.avatarName !== undefined && (
          <Avatar
            name={selected.avatarName || selected.label}
            url={selected.avatarUrl}
            size={16}
          />
        )}
        <span className={styles.triggerText}>
          <span className={styles.triggerLabel}>{triggerLabel}</span>
          {selected?.sublabel && (
            <span className={styles.triggerSub}>{selected.sublabel}</span>
          )}
        </span>
        <ChevronDown size={14} strokeWidth={1.6} aria-hidden="true" />
      </button>

      {open && rect && (
        <div
          ref={popRef}
          className={styles.pop}
          role="listbox"
          aria-label={ariaLabel}
          style={{
            left: rect.left,
            width: rect.width,
            ...(flipUp
              ? { bottom: window.innerHeight - rect.top + 4 }
              : { top: rect.bottom + 4 }),
          }}
          onKeyDown={onKeyDown}
        >
          {showSearch && (
            <div className={styles.searchRow}>
              <input
                className={styles.search}
                placeholder={searchPlaceholder}
                value={filter}
                onChange={(e) => {
                  setFilter(e.target.value);
                  setHighlight(0);
                }}
                autoFocus
                spellCheck={false}
              />
            </div>
          )}
          <div className={styles.list}>
            {filtered.length === 0 && (
              <div className={styles.empty}>No matches.</div>
            )}
            {filtered.map((o, i) => {
              const isSel = o.value === value;
              return (
                <button
                  key={o.value}
                  type="button"
                  role="option"
                  aria-selected={isSel}
                  className={`${styles.item} ${i === highlight ? styles.itemActive : ""}`}
                  onMouseEnter={() => setHighlight(i)}
                  onClick={() => commit(o.value)}
                >
                  <span className={styles.check}>
                    {isSel && <Check size={12} strokeWidth={1.8} aria-hidden="true" />}
                  </span>
                  {o.avatarName !== undefined && (
                    <Avatar
                      name={o.avatarName || o.label}
                      url={o.avatarUrl}
                      size={16}
                    />
                  )}
                  <span className={styles.itemText}>
                    <span className={styles.itemLabel}>{o.label}</span>
                    {o.sublabel && (
                      <span className={styles.itemSub}>{o.sublabel}</span>
                    )}
                  </span>
                  {o.badge && <span className={styles.badge}>{o.badge}</span>}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
