import { useEffect } from "react";
import type { EffectiveIdentity } from "../../types";
import { PrivateEmail } from "../PrivateEmail/PrivateEmail";
import styles from "./ConfirmPushIdentityDialog.module.css";

interface Props {
  /** The resolved push identity + host comparison. Null = dialog closed. */
  warning: EffectiveIdentity | null;
  onCancel: () => void;
  onPushAnyway: () => void;
  /** Open the place where the per-repo override can be fixed. */
  onOpenSettings: () => void;
}

export function ConfirmPushIdentityDialog({
  warning,
  onCancel,
  onPushAnyway,
  onOpenSettings,
}: Props) {
  useEffect(() => {
    if (!warning) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onCancel();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [warning, onCancel]);

  if (!warning) return null;

  const id = warning.identity;
  const account = warning.identity_account;

  return (
    <div className={styles.backdrop} onClick={onCancel}>
      <div
        className={styles.modal}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="push-identity-title"
        aria-describedby="push-identity-message"
        onClick={(e) => e.stopPropagation()}
      >
        <div className={styles.body}>
          <h2 id="push-identity-title" className={styles.title}>
            Identity doesn’t match this remote
          </h2>
          <p id="push-identity-message" className={styles.message}>
            This repository pushes as{" "}
            <strong>{id?.display_name ?? "an unknown identity"}</strong>
            {id?.email ? (
              <>
                {" "}
                &lt;<PrivateEmail>{id.email}</PrivateEmail>&gt;
              </>
            ) : null}
            , which authenticates to{" "}
            <strong>{warning.identity_host ?? "another host"}</strong>
            {account ? ` (@${account})` : ""} — but{" "}
            <code>origin</code> is{" "}
            <strong>{warning.remote_host ?? "a different host"}</strong>. The
            push will likely fail with an authentication error.
          </p>
          <p className={styles.hint}>
            This usually means a leftover per-repo identity override. Fix it in
            Repository Settings → Git config.
          </p>
        </div>
        <div className={styles.actions}>
          <button type="button" className={styles.btn} onClick={onCancel}>
            Cancel
          </button>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnPrimary}`}
            onClick={onOpenSettings}
            autoFocus
          >
            Open identity settings
          </button>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnDanger}`}
            onClick={onPushAnyway}
          >
            Push anyway
          </button>
        </div>
      </div>
    </div>
  );
}
