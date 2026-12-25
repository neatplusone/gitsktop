import { useEffect, useRef } from "react";
import { Check } from "lucide-react";
import type { ProviderEmail } from "../../types";
import { PrivateEmail } from "../PrivateEmail/PrivateEmail";
import styles from "./EmailPickerDropdown.module.css";
import { useEscapeKey } from "../../hooks/useEscapeKey";

interface Props {
  anchor: DOMRect;
  emails: ProviderEmail[];
  /** Currently-selected email (matches by case-insensitive value). */
  selected: string;
  onSelect: (email: string) => void;
  /** Footer action: let the user type an address that isn't listed. */
  onCustom: () => void;
  onClose: () => void;
}

/** Sign-in email picker: the verified addresses from the provider plus the
 *  synthesized no-reply options. Anchored to its trigger (rendered as a
 *  sibling, never nested, per the modal-overlap rule) with outside-click +
 *  Escape close. Modeled on IdentityPickerDropdown. */
export function EmailPickerDropdown({
  anchor,
  emails,
  selected,
  onSelect,
  onCustom,
  onClose,
}: Props) {
  const ref = useRef<HTMLDivElement | null>(null);

  // `claim`: this opens on top of a dialog that also closes on Escape, and
  // two document listeners both fire on one keypress — without it, Escape
  // dismisses the dropdown and the dialog behind it in the same breath.
  useEscapeKey(true, onClose, { claim: true });

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null;
      if (!t) return;
      if (ref.current && ref.current.contains(t)) return;
      if (t.closest("[data-email-picker-trigger]")) return;
      onClose();
    };
    document.addEventListener("mousedown", onDown);
    return () => {
      document.removeEventListener("mousedown", onDown);
    };
  }, [onClose]);

  const top = anchor.bottom + 4;
  const left = anchor.left;
  const width = Math.max(anchor.width, 240);

  return (
    <div
      ref={ref}
      className={styles.dropdown}
      style={{ top, left, width }}
      role="listbox"
    >
      <div className={styles.list}>
        {emails.map((e) => {
          const isSel = e.email.toLowerCase() === selected.toLowerCase();
          return (
            <button
              key={e.email}
              type="button"
              className={styles.item}
              role="option"
              aria-selected={isSel}
              onClick={() => {
                onSelect(e.email);
                onClose();
              }}
            >
              <span className={styles.check}>
                {isSel && <Check size={12} strokeWidth={1.8} aria-hidden="true" />}
              </span>
              <span className={styles.text}>
                <span className={styles.email}>
                  <PrivateEmail>{e.email}</PrivateEmail>
                </span>
                <span className={styles.badges}>
                  {e.primary && <span className={styles.badge}>primary</span>}
                  {e.synthesized && (
                    <span className={`${styles.badge} ${styles.badgeNoreply}`}>
                      no-reply
                    </span>
                  )}
                  {!e.synthesized && !e.verified && (
                    <span className={`${styles.badge} ${styles.badgeWarn}`}>
                      unverified
                    </span>
                  )}
                  {e.visibility && (
                    <span className={styles.badge}>{e.visibility}</span>
                  )}
                </span>
              </span>
            </button>
          );
        })}
      </div>
      <div className={styles.footer}>
        <button
          type="button"
          className={styles.footerBtn}
          onClick={() => {
            onCustom();
            onClose();
          }}
        >
          Use a custom address…
        </button>
      </div>
    </div>
  );
}
