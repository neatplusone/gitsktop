import { useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown } from "lucide-react";
import type { Uuid, Workspace } from "../../types";
import styles from "./WorkspacePicker.module.css";
import { useEscapeKey } from "../../hooks/useEscapeKey";

interface Props {
  workspaces: Workspace[];
  value: Uuid | "auto";
  onChange: (next: Uuid | "auto") => void;
  activeWorkspaceId?: Uuid | null;
  disabled?: boolean;
  id?: string;
}

function initial(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "?";
  return trimmed.charAt(0).toUpperCase();
}

function autoLabel(
  workspaces: Workspace[],
  activeWorkspaceId: Uuid | null | undefined
): string {
  if (workspaces.length === 0) return "(auto — Inbox)";
  if (activeWorkspaceId) {
    const w = workspaces.find((x) => x.id === activeWorkspaceId);
    if (w) return `Active workspace (${w.name})`;
  }
  return "Active workspace";
}

function WorkspaceTile({
  ws,
  size,
}: {
  ws: Workspace | null;
  size: number;
}) {
  if (!ws) {
    return (
      <span
        className={styles.tileAuto}
        style={{ width: size, height: size }}
        aria-hidden="true"
      >
        <span className={styles.tileAutoDot} />
      </span>
    );
  }
  return (
    <span
      className={styles.tile}
      style={{ background: ws.color, width: size, height: size }}
      aria-hidden="true"
    >
      {ws.logo ? (
        <img
          className={styles.tileImg}
          src={ws.logo}
          alt=""
          draggable={false}
        />
      ) : (
        <span className={styles.tileInitial}>{initial(ws.name)}</span>
      )}
    </span>
  );
}

export function WorkspacePicker({
  workspaces,
  value,
  onChange,
  activeWorkspaceId,
  disabled,
  id,
}: Props) {
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);

  // Outside-click + Escape close. Same pattern as BranchPopover. Excludes
  // the trigger so its own click handler can toggle without the listener
  // racing it shut first.
  // `claim`: this opens on top of a dialog that also closes on Escape, and
  // two document listeners both fire on one keypress — without it, Escape
  // dismisses the dropdown and the dialog behind it in the same breath.
  // Gated on `open`, unlike the dropdowns that are mounted only while open:
  // this component is always rendered, and claiming Escape while its list is
  // closed would stop the host dialog from closing at all.
  useEscapeKey(open, () => setOpen(false), { claim: true });

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (panelRef.current && panelRef.current.contains(t)) return;
      if (triggerRef.current && triggerRef.current.contains(t)) return;
      setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => {
      document.removeEventListener("mousedown", onDown);
    };
  }, [open]);

  const selectedWs = useMemo(
    () =>
      value === "auto"
        ? null
        : workspaces.find((w) => w.id === value) ?? null,
    [value, workspaces]
  );

  const triggerLabel =
    value === "auto"
      ? autoLabel(workspaces, activeWorkspaceId)
      : selectedWs?.name ?? "Workspace removed";

  const handleToggle = () => {
    if (disabled) return;
    if (open) {
      setOpen(false);
      return;
    }
    setAnchor(triggerRef.current?.getBoundingClientRect() ?? null);
    setOpen(true);
  };

  const choose = (next: Uuid | "auto") => {
    onChange(next);
    setOpen(false);
  };

  const top = anchor ? anchor.bottom + 4 : 0;
  const left = anchor ? anchor.left : 0;
  const width = anchor ? anchor.width : 280;

  const autoText = autoLabel(workspaces, activeWorkspaceId);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        id={id}
        className={styles.trigger}
        onClick={handleToggle}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
      >
        <WorkspaceTile ws={value === "auto" ? null : selectedWs} size={20} />
        <span className={styles.triggerLabel}>{triggerLabel}</span>
        <ChevronDown size={14} className={styles.chevron} aria-hidden="true" />
      </button>
      {open && anchor && (
        <div
          ref={panelRef}
          className={styles.panel}
          style={{ top, left, minWidth: width }}
          role="listbox"
        >
          <button
            type="button"
            role="option"
            aria-selected={value === "auto"}
            className={`${styles.item} ${
              value === "auto" ? styles.itemSelected : ""
            }`}
            onClick={() => choose("auto")}
          >
            <WorkspaceTile ws={null} size={22} />
            <span className={styles.itemLabel}>{autoText}</span>
            <span className={styles.check}>
              {value === "auto" && (
                <Check size={12} strokeWidth={1.8} aria-hidden="true" />
              )}
            </span>
          </button>
          {workspaces.length > 0 && <div className={styles.divider} />}
          {workspaces.map((w) => (
            <button
              key={w.id}
              type="button"
              role="option"
              aria-selected={value === w.id}
              className={`${styles.item} ${
                value === w.id ? styles.itemSelected : ""
              }`}
              onClick={() => choose(w.id)}
              title={w.name}
            >
              <WorkspaceTile ws={w} size={22} />
              <span className={styles.itemLabel}>{w.name}</span>
              <span className={styles.check}>
                {value === w.id && (
                  <Check size={12} strokeWidth={1.8} aria-hidden="true" />
                )}
              </span>
            </button>
          ))}
        </div>
      )}
    </>
  );
}
