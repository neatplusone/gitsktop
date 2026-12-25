import { useEffect, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api } from "../../api";
import { useUI } from "../../contexts/UIContext";
import type { AuthHint, Identity, ProviderKind, ResolvedProvider } from "../../types";
import {
  parseDeniedAccount,
  parseSamlInfo,
  parseWorkflowPath,
} from "../../utils/pushRejection";
import {
  githubAppAccessUrl,
  oauthAppLabel,
  repoWebUrl,
} from "../../utils/oauthApp";
import styles from "./AuthRecoveryActions.module.css";

const PROVIDER_LABEL: Record<ProviderKind, string> = {
  github: "GitHub",
  gitlab: "GitLab",
  forgejo: "Forgejo / Gitea",
  gitea: "Gitea",
  bitbucket: "Bitbucket",
  generic: "the host",
};

interface Props {
  /** The remote URL from the failed git op. */
  remoteUrl: string | null;
  /** Whether SSH auth is suspected — we don't offer OAuth/PAT for that. */
  isSsh?: boolean;
  /** Auth-failure hint from the backend. When `tls_cert_invalid`, the
   *  recovery surface flips to "Trust this host's cert" rather than sign-in. */
  hint?: AuthHint;
  /** When the user picks an existing account, the caller decides what to do.
   *  Typically: set a pending identity_id on the next retry (clone) or just
   *  flash a tip telling them to set the repo's identity override. */
  onUseExisting?: (identity: Identity) => void;
  /** Optional callback fired after AccountSignInModal closes — caller can
   *  refresh state. Also fired after "Trust this host's cert" succeeds so
   *  the parent banner can dismiss itself. */
  onAccountChanged?: () => void;
  /** git's stderr: names the account, org or file the copy should mention. */
  rawMessage?: string;
  /** Identifies the account the failed op used. */
  repoPath?: string | null;
  /** Re-runs the failed op. Needed where the fix happens outside the app. */
  onRetry?: () => void;
  busy?: boolean;
}

export function AuthRecoveryActions({
  remoteUrl,
  isSsh,
  hint,
  onUseExisting,
  onAccountChanged,
  rawMessage = "",
  repoPath = null,
  onRetry,
  busy = false,
}: Props) {
  const { openAccountSignIn, accountSignIn, openFork } = useUI();
  const [identities, setIdentities] = useState<Identity[]>([]);
  const [resolved, setResolved] = useState<ResolvedProvider | null>(null);
  const [wasOpen, setWasOpen] = useState(false);
  const [trustBusy, setTrustBusy] = useState(false);
  const [trustError, setTrustError] = useState<string | null>(null);

  // Load identities once + on accountSignIn modal close (new account added).
  useEffect(() => {
    let cancelled = false;
    api
      .listIdentities()
      .then((list) => {
        if (!cancelled) setIdentities(list);
      })
      .catch(() => {
        // best-effort
      });
    return () => {
      cancelled = true;
    };
  }, [accountSignIn]);

  // The account the failed op actually authenticated as, for naming its OAuth app.
  const [failedIdentityId, setFailedIdentityId] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    setFailedIdentityId(null);
    if (!repoPath || hint !== "permission_denied") return;
    api
      .resolveEffectiveIdentity(repoPath, "origin")
      .then((eff) => {
        if (!cancelled) setFailedIdentityId(eff.identity?.id ?? null);
      })
      .catch(() => {
        // Stays unknown, and the link falls back to the general list.
      });
    return () => {
      cancelled = true;
    };
  }, [repoPath, hint]);

  // Resolve host + kind from the URL once.
  useEffect(() => {
    let cancelled = false;
    if (!remoteUrl) {
      setResolved(null);
      return;
    }
    api
      .resolveProviderForUrl(remoteUrl)
      .then((r) => {
        if (!cancelled) setResolved(r);
      })
      .catch(() => {
        if (!cancelled) setResolved(null);
      });
    return () => {
      cancelled = true;
    };
  }, [remoteUrl]);

  // Fire the changed callback once the modal closes.
  useEffect(() => {
    if (accountSignIn !== null) {
      setWasOpen(true);
      return;
    }
    if (wasOpen) {
      setWasOpen(false);
      onAccountChanged?.();
    }
  }, [accountSignIn, wasOpen, onAccountChanged]);

  // TLS-cert failures take precedence over both signed-out and resolved
  // paths. The resolver fills in `resolved.host` for every URL we can parse
  // (kind=Generic if unrecognised), so we just need a non-null resolved.
  if (hint === "tls_cert_invalid") {
    if (!resolved) {
      return (
        <div className={styles.empty}>
          TLS certificate verification failed. Resolving host…
        </div>
      );
    }
    const hostForTrust = resolved.host;
    const handleTrust = async () => {
      setTrustBusy(true);
      setTrustError(null);
      try {
        await api.addTlsInsecureHost(hostForTrust);
        onAccountChanged?.();
      } catch (e) {
        setTrustError(String(e));
      } finally {
        setTrustBusy(false);
      }
    };
    return (
      <div className={styles.wrap}>
        <div className={styles.summary}>
          The TLS certificate for{" "}
          <span className={styles.host}>{hostForTrust}</span> failed
          verification. Don't trust unfamiliar hosts.
        </div>
        <div className={styles.actions}>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnPrimary}`}
            onClick={handleTrust}
            disabled={trustBusy}
          >
            {trustBusy ? "Trusting…" : "Trust this host's cert"}
          </button>
        </div>
        {trustError && <div className={styles.empty}>{trustError}</div>}
        <div className={styles.empty} style={{ fontSize: 10 }}>
          Manage trusted hosts in Preferences → Accounts → Trusted hosts.
        </div>
      </div>
    );
  }

  if (!resolved) {
    return (
      <div className={styles.empty}>
        Couldn't determine which provider this remote uses. Open Preferences →
        Accounts to sign in manually.
      </div>
    );
  }

  const retryButton = onRetry && (
    <button type="button" className={styles.btn} onClick={onRetry} disabled={busy}>
      Retry
    </button>
  );

  if (hint === "saml_required") {
    const { org, authorizeUrl } = parseSamlInfo(rawMessage);
    return (
      <div className={styles.wrap}>
        <div className={styles.summary}>
          {org ?? "This organization"} requires single sign-on, and this token
          isn't authorized for it yet.
        </div>
        <div className={styles.actions}>
          {authorizeUrl && (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnPrimary}`}
              onClick={() => void openUrl(authorizeUrl)}
            >
              Authorize on GitHub
            </button>
          )}
          {retryButton}
        </div>
      </div>
    );
  }

  // No accept button, here or anywhere. A rebuilt server and an interception look
  // exactly the same from this side, and the fix belongs outside the app.
  if (hint === "ssh_host_key_changed") {
    return (
      <div className={styles.wrap}>
        <div className={styles.summary}>
          <strong>This server's SSH host key has changed, so the connection was refused.</strong>{" "}
          Either the server was rebuilt, or something is intercepting the connection.
          Check with whoever runs it. If the change is genuine, remove the old key
          with <code>ssh-keygen -R &lt;host&gt;</code> and try again.
        </div>
        <div className={styles.actions}>{retryButton}</div>
      </div>
    );
  }

  if (isSsh && hint === "permission_denied") {
    const denied = parseDeniedAccount(rawMessage);
    return (
      <div className={styles.wrap}>
        <div className={styles.summary}>
          The server accepted your SSH key as{" "}
          <strong>{denied?.account ?? "this account"}</strong>, but that account
          can't write to <strong>{denied?.repo ?? "this repository"}</strong>.
          Get write access, or use a key from an account that has it.
        </div>
        <div className={styles.actions}>
          {repoPath && (
            <button type="button" className={styles.btn} onClick={() => openFork(repoPath)}>
              Fork and push…
            </button>
          )}
          {retryButton}
        </div>
      </div>
    );
  }

  if (isSsh) {
    return (
      <div className={styles.empty}>
        Auth failed via SSH key. Add your key to the running ssh-agent, or
        check your <code>~/.ssh/config</code> for the right Host entry.
        (Gitsktop's SSH key picker is on the TODO pile.)
      </div>
    );
  }

  const providerLabel = PROVIDER_LABEL[resolved.kind] ?? resolved.host;
  // Existing accounts for this host — match by either explicit Token.host or
  // (for legacy tokens without host) by provider_kind alone.
  const existing = identities.filter((i) => {
    if (i.auth.kind !== "token" && i.auth.kind !== "user_pass") return false;
    const authHost = i.auth.host;
    if (authHost && authHost.length > 0) {
      return authHost.toLowerCase() === resolved.host.toLowerCase();
    }
    // Legacy token without host — best-effort, allow if kinds align.
    const authKind = i.auth.provider_kind ?? null;
    return authKind === null || authKind === resolved.kind;
  });

  // When at least one identity already exists for this host+kind, the sign-in
  // is a token refresh — not a brand-new account. Pass reauth so
  // AccountSignInModal skips the commit-email picker on success (the user
  // already chose an email at original sign-in; asking again on refresh is
  // surprising). If they actually want a different account on the same host
  // they can add one from Identities → Accounts.
  const denied = parseDeniedAccount(rawMessage);
  // Never a guess: naming the wrong app sends the user to approve the wrong one.
  const deniedIdentity = existing.find((i) => i.id === failedIdentityId);
  const tokenClientId =
    deniedIdentity?.auth.kind === "token"
      ? (deniedIdentity.auth.oauth_client_id ?? null)
      : null;
  // The same account can't fix this one by being offered itself.
  const others =
    hint === "permission_denied" && deniedIdentity
      ? existing.filter((i) => i.id !== deniedIdentity.id)
      : existing;
  const reauthFor = existing[0] ?? null;
  const handleSignIn = (method: "choose" | "oauth" | "pat" | "userpass") => {
    openAccountSignIn({
      providerHost: resolved.host,
      providerKind: resolved.kind,
      method,
      reauth: reauthFor
        ? {
            displayName: reauthFor.display_name,
            email: reauthFor.email,
          }
        : undefined,
    });
  };

  // Browser/OAuth only for providers we have a flow for; everything else
  // (custom Forgejo/Gitea, Bitbucket, unrecognised hosts) gets PAT. The
  // headline CTA jumps straight to whichever is the fastest path here.
  const canBrowser =
    resolved.kind !== "bitbucket" && resolved.kind !== "generic";
  const primaryMethod: "oauth" | "pat" = canBrowser ? "oauth" : "pat";
  // Mirrors AccountSignInModal PROVIDERS[kind].userPassSupported — only
  // Forgejo/Gitea wire email+password sign-in. Offered as a recovery path
  // because a username+password (or a PAT) is a long-lived credential that
  // survives across machines, unlike an OAuth refresh token that expires/rotates
  // — which is the usual reason this banner is showing.
  const canUserPass = resolved.kind === "forgejo" || resolved.kind === "gitea";

  return (
    <div className={styles.wrap}>
      {hint === "insufficient_scope" && (
        <div className={styles.summary}>
          Your token signed in fine but is missing a permission this push
          needs — on GitHub, usually <code>workflow</code>, required for any
          change under{" "}
          <code>{parseWorkflowPath(rawMessage) ?? ".github/workflows/"}</code>.
          Signing in again grants it; a Personal Access Token needs the{" "}
          <code>workflow</code> box ticked.
        </div>
      )}
      {hint === "permission_denied" ? (
        <div className={styles.summary}>
          {providerLabel} won't let{" "}
          <strong>{denied?.account ?? "this account"}</strong> write to{" "}
          <strong>{denied?.repo ?? "this repository"}</strong>. Either the
          account has no write access, or the organization hasn't approved
          {tokenClientId
            ? ` ${oauthAppLabel(tokenClientId)}, the app this token came from`
            : " the app this token came from"}
          .
        </div>
      ) : (
        <div className={styles.summary}>
          <button
            type="button"
            className={styles.cta}
            onClick={() => handleSignIn(primaryMethod)}
          >
            Sign in to {providerLabel}{" "}
            <span className={styles.host}>({resolved.host})</span>
          </button>{" "}
          to retry.
        </div>
      )}
      <div className={styles.actions}>
        {hint === "permission_denied" && resolved.kind === "github" && (
          <button
            type="button"
            className={`${styles.btn} ${styles.btnPrimary}`}
            onClick={() =>
              void openUrl(githubAppAccessUrl(resolved.host, tokenClientId))
            }
          >
            Review app access
          </button>
        )}
        {hint === "permission_denied" && repoPath && (
          <button type="button" className={styles.btn} onClick={() => openFork(repoPath)}>
            Fork and push…
          </button>
        )}
        {hint === "permission_denied" && repoWebUrl(remoteUrl) && (
          <button
            type="button"
            className={styles.btn}
            onClick={() => void openUrl(repoWebUrl(remoteUrl)!)}
          >
            Open repository
          </button>
        )}
        {(hint === "permission_denied" || hint === "insufficient_scope") &&
          retryButton}
        {canBrowser && (
          <button
            type="button"
            className={
              hint === "permission_denied"
                ? styles.btn
                : `${styles.btn} ${styles.btnPrimary}`
            }
            onClick={() => handleSignIn("oauth")}
          >
            Sign in with browser
          </button>
        )}
        <button
          type="button"
          className={styles.btn}
          onClick={() => handleSignIn("pat")}
        >
          Use a Personal Access Token
        </button>
        {canUserPass && (
          <button
            type="button"
            className={styles.btn}
            onClick={() => handleSignIn("userpass")}
            title="A username + password (or PAT) doesn't expire like an OAuth token — it survives across machines"
          >
            Use username + password
          </button>
        )}
        {others.length > 0 && onUseExisting && (
          <>
            <span className={styles.divider}>or</span>
            {others.slice(0, 3).map((id) => (
              <button
                key={id.id}
                type="button"
                className={styles.btn}
                onClick={() => onUseExisting(id)}
                title={`Retry using ${id.display_name}`}
              >
                Use {id.display_name}
              </button>
            ))}
          </>
        )}
      </div>
    </div>
  );
}
