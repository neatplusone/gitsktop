import { useState } from "react";
import { api } from "../../api";
import { usePreferences } from "../../contexts/PreferencesContext";
import { useCredentialStore } from "../../contexts/CredentialStoreContext";
import type { CredentialBackend, MigrationReport } from "../../types";
import styles from "./CredentialStoragePane.module.css";

interface BackendChoice {
  value: CredentialBackend;
  label: string;
  tag: string;
  desc: string;
}

const CHOICES: BackendChoice[] = [
  {
    value: "system_keyring",
    label: "System keyring",
    tag: "Recommended",
    desc: "Hands secrets to your desktop's secure keyring — the same store other native apps use (GNOME Keyring or KWallet on Linux). Needs an unlocked session with the keyring daemon running.",
  },
  {
    value: "encrypted_file",
    label: "App-encrypted file",
    tag: "Fallback",
    desc: "An AES-256-GCM file at ~/.config/gitsktop/credentials.enc, with a key derived from your machine and user ID. Use when no keyring daemon is available — headless servers, Crostini, or KDE without KWallet.",
  },
  {
    value: "in_memory",
    label: "In-memory only (session)",
    tag: "Ephemeral",
    desc: "Secrets live in process memory and disappear on app restart. Useful for kiosk / public-machine sessions where you prefer signing in each launch over persisting anything to disk.",
  },
];

function summarize(report: MigrationReport): string {
  const counts = { migrated: 0, already_set: 0, missing: 0, failed: 0 };
  for (const s of report.slots) {
    counts[s.outcome] += 1;
  }
  const lines: string[] = [];
  lines.push(
    `Migrated ${counts.migrated} secret${counts.migrated === 1 ? "" : "s"} from ${report.from} → ${report.to}.`
  );
  if (counts.already_set) lines.push(`${counts.already_set} already present in target (skipped).`);
  if (counts.missing) lines.push(`${counts.missing} slot${counts.missing === 1 ? "" : "s"} had no entry in source (likely unfinished sign-ins).`);
  if (counts.failed) {
    lines.push(`${counts.failed} slot${counts.failed === 1 ? "" : "s"} failed. Preference NOT changed — fix the target then try again.`);
    for (const s of report.slots) {
      if (s.outcome === "failed") {
        lines.push(`  · ${s.slot}: ${s.detail ?? "(no detail)"}`);
      }
    }
  }
  return lines.join("\n");
}

export function CredentialStoragePane() {
  const { prefs, refresh: refreshPrefs } = usePreferences();
  const { refresh: refreshProbe } = useCredentialStore();
  const [busy, setBusy] = useState<CredentialBackend | "purge" | null>(null);
  const [status, setStatus] = useState<{ kind: "ok" | "err"; text: string } | null>(
    null
  );

  const current = prefs.credential_backend;

  const handlePick = async (target: CredentialBackend) => {
    if (target === current || busy !== null) return;
    const ok = window.confirm(
      `Switch credential storage from "${current}" to "${target}"?\n\n` +
        `Gitsktop will copy every stored secret to the new backend and verify each read-back before flipping the preference. The old backend is left intact (re-pickable, or wipe-able via the "Purge old backend" button after).\n\n` +
        `Continue?`
    );
    if (!ok) return;
    setBusy(target);
    setStatus(null);
    try {
      const report = await api.migrateCredentialBackend(target);
      const text = summarize(report);
      setStatus({ kind: report.success ? "ok" : "err", text });
      // The Rust side only flips `credential_backend` on full success; pull the
      // saved value so the radio selection follows. A failed migration leaves
      // config unchanged, so the old highlight stays correct.
      if (report.success) {
        await refreshPrefs();
      }
      // Re-probe so the banner reflects the new backend's status.
      await refreshProbe();
    } catch (e) {
      setStatus({ kind: "err", text: String(e) });
    } finally {
      setBusy(null);
    }
  };

  const handlePurge = async () => {
    // Only meaningful when the user moved AWAY from a backend — show
    // both choices and let them pick what to purge. Most-common case is
    // "I just moved to encrypted-file; clean up the system keyring."
    const candidate = window.prompt(
      `Purge which backend?\n\nType one of: system_keyring, encrypted_file, in_memory.\n\nThis deletes every secret slot referenced by the current config from that backend. Cannot be undone — re-sign-in to repopulate.`,
      current === "system_keyring" ? "encrypted_file" : "system_keyring"
    );
    if (!candidate) return;
    const value = candidate.trim() as CredentialBackend;
    if (!["system_keyring", "encrypted_file", "in_memory"].includes(value)) {
      setStatus({
        kind: "err",
        text: `Unknown backend "${candidate}". Expected system_keyring / encrypted_file / in_memory.`,
      });
      return;
    }
    if (value === current) {
      setStatus({
        kind: "err",
        text: `Refusing to purge the active backend (${current}). Switch first, then purge the old one.`,
      });
      return;
    }
    const ok = window.confirm(
      `Permanently delete every Gitsktop secret from the "${value}" backend? This cannot be undone.`
    );
    if (!ok) return;
    setBusy("purge");
    setStatus(null);
    try {
      const deleted = await api.purgeCredentialBackend(value);
      setStatus({
        kind: "ok",
        text: `Deleted ${deleted} secret${deleted === 1 ? "" : "s"} from "${value}".`,
      });
    } catch (e) {
      setStatus({ kind: "err", text: String(e) });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className={styles.wrap}>
      <h4 className={styles.heading}>Credential storage</h4>
      <p className={styles.hint}>
        Where Gitsktop persists tokens, passwords, and OAuth refresh tokens.
        Switching backends copies every stored secret and verifies it
        round-trips before flipping the preference — a partially-migrated
        state can never happen.
      </p>
      {CHOICES.map((c) => {
        const isActive = c.value === current;
        const isBusy = busy !== null;
        return (
          <label
            key={c.value}
            className={`${styles.option} ${isActive ? styles.optionActive : ""} ${isBusy && busy !== c.value ? styles.optionDisabled : ""}`}
            onClick={(e) => {
              // A direct radio click flows through to its own onChange.
              if ((e.target as HTMLElement).tagName === "INPUT") return;
              // Don't let the click that ends a text drag-selection (e.g.
              // copying the description) activate the radio via native
              // <label> behavior — preventDefault stops the label from
              // toggling its control while leaving the selection intact.
              if (window.getSelection()?.toString()) {
                e.preventDefault();
              }
            }}
          >
            <input
              type="radio"
              name="credential-backend"
              value={c.value}
              checked={isActive}
              disabled={isBusy}
              onChange={() => void handlePick(c.value)}
              style={{ marginTop: 2 }}
            />
            <div>
              <div>
                <span className={styles.optionLabel}>{c.label}</span>
                <span className={styles.optionTag}>{c.tag}</span>
                {busy === c.value && (
                  <span className={styles.optionTag}> · migrating…</span>
                )}
              </div>
              <div className={styles.optionDesc}>{c.desc}</div>
              {c.value === "encrypted_file" && isActive && (
                <div
                  className={styles.location}
                  style={{ marginTop: 4 }}
                  title="File location"
                >
                  ~/.config/gitsktop/credentials.enc
                </div>
              )}
            </div>
          </label>
        );
      })}
      <div className={styles.actions}>
        <button
          type="button"
          className={`${styles.btn} ${styles.btnDanger}`}
          onClick={() => void handlePurge()}
          disabled={busy !== null}
          title="Delete every Gitsktop secret from a non-active backend"
        >
          Purge old backend…
        </button>
      </div>
      {status && (
        <pre
          className={`${styles.status} ${
            status.kind === "ok" ? styles.statusOk : styles.statusErr
          }`}
        >
          {status.text}
        </pre>
      )}
    </div>
  );
}
