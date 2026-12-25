import { useEffect, useMemo, useRef, useState } from "react";
import { api, appErrorMessage } from "../../api";
import { useUI } from "../../contexts/UIContext";
import { useToast } from "../../contexts/ToastContext";
import type { Identity, ProviderKind } from "../../types";
import { AddAccountPane } from "../AddAccountPane/AddAccountPane";
import { Avatar } from "../Avatar/Avatar";
import { CredentialStoragePane } from "../CredentialStoragePane/CredentialStoragePane";
import { CustomHostsPane } from "../CustomHostsPane/CustomHostsPane";
import { OAuthOverridesPane } from "../OAuthOverridesPane/OAuthOverridesPane";
import { PrivateEmail } from "../PrivateEmail/PrivateEmail";
import { TrustedHostsPane } from "../TrustedHostsPane/TrustedHostsPane";
import styles from "./AccountsPane.module.css";

type SubTab =
  | "signed-in"
  | "add-new"
  | "oauth-apps"
  | "custom-hosts"
  | "trusted-hosts"
  | "advanced";

interface Props {
  onAccountChange?: () => void | Promise<void>;
}

export function AccountsPane({ onAccountChange }: Props) {
  const { accountSignIn, openAccountSignIn } = useUI();
  const { showError } = useToast();
  const [tab, setTab] = useState<SubTab>("signed-in");
  const [identities, setIdentities] = useState<Identity[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const wasSigningInRef = useRef(false);

  const accounts = useMemo(
    () =>
      identities.filter(
        (i) => i.auth.kind === "token" || i.auth.kind === "user_pass"
      ),
    [identities]
  );

  const reload = async () => {
    setLoading(true);
    try {
      const list = await api.listIdentities();
      setIdentities(list);
      setError(null);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  };

  // Initial load + auto-bounce to "Signed in" when accounts exist on first
  // open. (Keeps "Add new" as the explicit user choice.)
  useEffect(() => {
    void (async () => {
      await reload();
    })();
  }, []);

  // Refresh when the sign-in modal closes (in case a new account was added),
  // and jump back to "Signed in" so the user sees their fresh account.
  useEffect(() => {
    if (accountSignIn) {
      wasSigningInRef.current = true;
      return;
    }
    if (wasSigningInRef.current) {
      wasSigningInRef.current = false;
      void reload();
      setTab("signed-in");
    }
  }, [accountSignIn]);

  const handleSignOut = async (acc: Identity) => {
    const ok = window.confirm(
      `Sign out of ${acc.display_name}? The token is removed from your keyring; the identity stays in the Identities tab so past commits remain attributable.`
    );
    if (!ok) return;
    setBusy(true);
    try {
      await api.signOut(acc.id);
      await reload();
      await onAccountChange?.();
    } catch (e) {
      showError(appErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  // When the user clicks "Use my own OAuth app credentials" in the Add-new
  // tile popover, jump to the OAuth apps tab. The OAuthOverridesPane will be
  // mounted and the user can paste the new override there. (Future: pre-fill
  // the form via a small context; v1 keeps it simple.)
  const handleOpenByoEditor = (_host: string, _kind: ProviderKind) => {
    void _host;
    void _kind;
    setTab("oauth-apps");
  };

  return (
    <div className={styles.wrap}>
      <div className={styles.subTabs} role="tablist">
        <button
          type="button"
          role="tab"
          className={`${styles.subTab} ${tab === "signed-in" ? styles.subTabActive : ""}`}
          onClick={() => setTab("signed-in")}
        >
          Signed in{accounts.length > 0 && ` (${accounts.length})`}
        </button>
        <button
          type="button"
          role="tab"
          className={`${styles.subTab} ${tab === "add-new" ? styles.subTabActive : ""}`}
          onClick={() => setTab("add-new")}
        >
          Add new
        </button>
        <button
          type="button"
          role="tab"
          className={`${styles.subTab} ${tab === "oauth-apps" ? styles.subTabActive : ""}`}
          onClick={() => setTab("oauth-apps")}
        >
          OAuth apps
        </button>
        <button
          type="button"
          role="tab"
          className={`${styles.subTab} ${tab === "custom-hosts" ? styles.subTabActive : ""}`}
          onClick={() => setTab("custom-hosts")}
        >
          Custom hosts
        </button>
        <button
          type="button"
          role="tab"
          className={`${styles.subTab} ${tab === "trusted-hosts" ? styles.subTabActive : ""}`}
          onClick={() => setTab("trusted-hosts")}
        >
          Trusted hosts
        </button>
        <button
          type="button"
          role="tab"
          className={`${styles.subTab} ${tab === "advanced" ? styles.subTabActive : ""}`}
          onClick={() => setTab("advanced")}
        >
          Advanced
        </button>
      </div>

      {tab === "signed-in" && (
        <div className={styles.section}>
          {loading && <div className={styles.empty}>Loading…</div>}
          {!loading && error && <div className={styles.error}>{error}</div>}

          {!loading && accounts.length === 0 && !error && (
            <div className={styles.empty}>
              No accounts linked yet. Switch to <strong>Add new</strong> above
              to sign in to GitHub, GitLab, or another provider.
            </div>
          )}

          {!loading &&
            accounts.map((acc) => {
              const login =
                acc.auth.kind === "token"
                  ? acc.auth.username_hint ?? null
                  : acc.auth.kind === "user_pass"
                    ? acc.auth.username
                    : null;
              const host =
                acc.auth.kind === "token" || acc.auth.kind === "user_pass"
                  ? acc.auth.host ?? null
                  : null;
              // Mirror the Identities tab's session-expired affordance —
              // this card has the Sign out button, so the "session dead,
              // re-sign-in" state must be visible here too.
              const reauth =
                acc.needs_reauth &&
                acc.auth.kind === "token" &&
                acc.auth.host &&
                acc.auth.provider_kind
                  ? { host: acc.auth.host, kind: acc.auth.provider_kind }
                  : null;
              return (
                <div key={acc.id} className={styles.accountCard}>
                  <Avatar
                    name={acc.display_name}
                    email={acc.email}
                    size={40}
                    url={acc.display_avatar_url}
                  />
                  <div className={styles.accountInfo}>
                    <div className={styles.accountName}>{acc.display_name}</div>
                    {login && (
                      <div className={styles.accountLogin}>
                        @{login}
                        {host && (
                          <span className={styles.accountHost}>
                            {" "}
                            on {host}
                          </span>
                        )}
                      </div>
                    )}
                    <div className={styles.accountEmail}>
                      <PrivateEmail>{acc.email}</PrivateEmail>
                    </div>
                    {acc.needs_reauth && (
                      <div
                        className={styles.accountLogin}
                        style={{ color: "var(--warn)" }}
                      >
                        ⚠ Session expired — pushes and API calls will fail
                        until you sign in again.
                      </div>
                    )}
                  </div>
                  {reauth && (
                    <button
                      type="button"
                      className={styles.signOutBtn}
                      style={{
                        borderColor: "var(--warn)",
                        color: "var(--warn)",
                      }}
                      disabled={busy}
                      title={`Your ${reauth.host} session expired — sign in again to push or publish`}
                      onClick={() =>
                        openAccountSignIn({
                          providerHost: reauth.host,
                          providerKind: reauth.kind,
                          method: "oauth",
                          reauth: {
                            displayName: acc.display_name,
                            email: acc.email,
                          },
                        })
                      }
                    >
                      Re-sign-in
                    </button>
                  )}
                  <button
                    type="button"
                    className={styles.signOutBtn}
                    disabled={busy}
                    onClick={() => handleSignOut(acc)}
                  >
                    Sign out
                  </button>
                </div>
              );
            })}
        </div>
      )}

      {tab === "add-new" && (
        <div className={styles.section}>
          <AddAccountPane onOpenByoEditor={handleOpenByoEditor} />
        </div>
      )}

      {tab === "oauth-apps" && (
        <div className={styles.section}>
          <OAuthOverridesPane />
        </div>
      )}

      {tab === "custom-hosts" && (
        <div className={styles.section}>
          <CustomHostsPane />
        </div>
      )}

      {tab === "trusted-hosts" && (
        <div className={styles.section}>
          <TrustedHostsPane />
        </div>
      )}

      {tab === "advanced" && (
        <div className={styles.section}>
          <CredentialStoragePane />
        </div>
      )}
    </div>
  );
}
