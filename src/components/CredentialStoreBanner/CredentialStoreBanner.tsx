import { useState } from "react";
import { api } from "../../api";
import { useCredentialStore } from "../../contexts/CredentialStoreContext";
import type { DistroFamily, PkexecInstallResult } from "../../types";
import styles from "./CredentialStoreBanner.module.css";

const PACKAGE_LABEL: Record<DistroFamily, string> = {
  debian: "Install seahorse + libsecret (apt)",
  fedora: "Install seahorse + libsecret (dnf)",
  arch: "Install seahorse + libsecret (pacman)",
  suse: "Install seahorse + libsecret (zypper)",
  unknown: "",
};

export function CredentialStoreBanner() {
  const { status, distro, initialProbeDone, dismissed, dismiss, refresh } =
    useCredentialStore();
  const [installing, setInstalling] = useState(false);
  const [installResult, setInstallResult] = useState<
    PkexecInstallResult | null
  >(null);
  const [installError, setInstallError] = useState<string | null>(null);
  const [seahorseBusy, setSeahorseBusy] = useState(false);
  const [migrating, setMigrating] = useState(false);
  const [migrateError, setMigrateError] = useState<string | null>(null);
  const [repairing, setRepairing] = useState(false);
  const [repairNote, setRepairNote] = useState<string | null>(null);

  // Hide until the first probe lands so the banner doesn't flash on launch.
  // Hide when ok, when the user dismissed it for this session, and on
  // non-Linux (precheck passes on macOS/Windows). Render lazily.
  if (!initialProbeDone) return null;
  if (status?.ok !== false) return null;
  if (dismissed) return null;

  const family = distro?.family ?? "unknown";
  const canInstall = family !== "unknown";

  const onInstall = async () => {
    if (!canInstall) return;
    setInstalling(true);
    setInstallError(null);
    setInstallResult(null);
    try {
      const result = await api.installKeyringPackages(family);
      setInstallResult(result);
      // Re-probe so the banner hides if the install fixed things. On
      // failure the result detail expands automatically.
      await refresh();
    } catch (e) {
      setInstallError(String(e));
    } finally {
      setInstalling(false);
    }
  };

  // Skip the keyring entirely — switch to the encrypted-file backend.
  // The migrate command atomically copies every secret slot to the new
  // backend with read-back verification before flipping the preference,
  // so this is safe to call mid-session. Once the preference flips, the
  // re-probe targets the new backend and the banner self-dismisses.
  const onUseEncryptedFile = async () => {
    setMigrating(true);
    setMigrateError(null);
    try {
      const report = await api.migrateCredentialBackend("encrypted_file");
      if (!report.success) {
        const failed = report.slots
          .filter((s) => s.outcome === "failed")
          .map((s) => `${s.slot}: ${s.detail ?? "failed"}`)
          .join("\n");
        setMigrateError(
          failed || "Migration reported failure but no failing slots."
        );
      }
      await refresh();
    } catch (e) {
      setMigrateError(String(e));
    } finally {
      setMigrating(false);
    }
  };

  // Create the default keyring (fresh installs) or unlock a locked one
  // over the Secret Service D-Bus API. gnome-keyring shows its own
  // password dialog; on success the re-probe hides the banner.
  const onRepairKeyring = async () => {
    setRepairing(true);
    setRepairNote(null);
    setInstallError(null);
    try {
      const result = await api.repairDefaultKeyring();
      if (!result.ok) {
        setRepairNote(
          result.action === "already_ok"
            ? `The default keyring exists and is unlocked, but the probe still fails: ${result.reason ?? "unknown"}. Try "Use file encryption" instead.`
            : `Keyring ${result.action}, but the probe still fails: ${result.reason ?? "unknown"}`
        );
      } else if (result.action === "created") {
        setRepairNote(
          "Keyring created. Tip: if you chose your login password, it will unlock automatically when you sign in."
        );
      }
      await refresh();
    } catch (e) {
      setRepairNote(String(e));
    } finally {
      setRepairing(false);
    }
  };

  const onOpenSeahorse = async () => {
    setSeahorseBusy(true);
    try {
      const launched = await api.launchSeahorse();
      if (!launched) {
        setInstallError(
          "Seahorse isn't installed. Use the install button above, or install it manually."
        );
      }
      await refresh();
    } catch (e) {
      setInstallError(String(e));
    } finally {
      setSeahorseBusy(false);
    }
  };

  const installFailed =
    installResult !== null && installResult.exit_code !== 0;
  const detailToShow = repairNote
    ? repairNote
    : migrateError
    ? migrateError
    : installError
    ? installError
    : installFailed
    ? `${installResult?.command}\n\n${installResult?.stderr || installResult?.stdout || "(no output)"}`
    : status?.reason ?? null;
  const detailsOpen =
    installFailed || migrateError !== null || repairNote !== null;

  return (
    <div className={styles.banner} role="alert">
      <div className={styles.row}>
        <div className={styles.head}>
          <span className={styles.label}>
            ⚠ Your system keyring isn’t ready
          </span>
          <span className={styles.detail}>
            sign-ins won’t persist after restart · skip the keyring with file encryption, or fix it below
            {distro?.pretty_name ? ` · ${distro.pretty_name}` : ""}
          </span>
        </div>
        <div className={styles.actions}>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnPrimary}`}
            onClick={onUseEncryptedFile}
            disabled={migrating}
            title="Stores sign-ins in an encrypted file (~/.config/gitsktop/credentials.enc). No keyring or password prompt required."
          >
            {migrating ? "Switching…" : "Use file encryption"}
          </button>
          <button
            type="button"
            className={styles.btn}
            onClick={onRepairKeyring}
            disabled={repairing}
            title="Creates the default keyring if none exists (fresh installs) or unlocks a locked one. The system asks you to choose / enter the keyring password."
          >
            {repairing ? "Waiting for prompt…" : "Create / unlock keyring"}
          </button>
          {canInstall && (
            <button
              type="button"
              className={styles.btn}
              onClick={onInstall}
              disabled={installing}
              title="Runs pkexec — you’ll be asked for your password"
            >
              {installing ? "Installing…" : PACKAGE_LABEL[family]}
            </button>
          )}
          <button
            type="button"
            className={styles.btn}
            onClick={onOpenSeahorse}
            disabled={seahorseBusy}
          >
            {seahorseBusy ? "Opening…" : "Open Seahorse"}
          </button>
          <button
            type="button"
            className={styles.btn}
            onClick={() => void refresh()}
          >
            Re-check
          </button>
          <button
            type="button"
            className={styles.dismiss}
            onClick={dismiss}
            aria-label="Dismiss for this session"
            title="Hide for this session — banner returns on next launch if still broken"
          >
            ✕
          </button>
        </div>
      </div>
      {detailToShow && (
        <details className={styles.details} open={detailsOpen}>
          <summary className={styles.summary}>Details</summary>
          <pre className={styles.raw}>{detailToShow}</pre>
        </details>
      )}
    </div>
  );
}
