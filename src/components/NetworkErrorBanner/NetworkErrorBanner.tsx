import { useEffect, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api } from "../../api";
import type { Identity } from "../../types";
import { useRepo } from "../../contexts/RepoContext";
import { useUI } from "../../contexts/UIContext";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import { usePreferences } from "../../contexts/PreferencesContext";
import { AuthRecoveryActions } from "../AuthRecoveryActions/AuthRecoveryActions";
import { NetworkRecoveryHint } from "../NetworkRecoveryHint/NetworkRecoveryHint";
import { githubAppAccessUrl, oauthAppLabel } from "../../utils/oauthApp";
import styles from "./NetworkErrorBanner.module.css";

const OP_LABEL: Record<"fetch" | "pull" | "push", string> = {
  fetch: "Fetch",
  pull: "Pull",
  push: "Push",
};

/** How long the succeeded banner lingers before auto-dismissing. Generous (vs.
 *  a 6s toast) because the user just saw a scary error flash and needs time to
 *  read the reassurance — the visible progress bar signals it'll self-tidy. */
const SUCCEEDED_TTL_MS = 12000;
/** Delay before the "verifying" spinner paints. A remote round-trip is usually
 *  sub-second, so for the common case the banner never appears — the toolbar
 *  push button just settles. Only a genuinely slow check shows the spinner. */
const VERIFY_DELAY_MS = 500;

export function NetworkErrorBanner() {
  const {
    networkError,
    dismissNetworkError,
    doPush,
    requestPull,
    doForcePush,
    verifyPush,
    switchToSshAndRetry,
    doChunkedPush,
    cancelChunkedPush,
    networkOp,
    status,
  } = useRepo();
  const { activeRepoPath, activeWorkspace } = useWorkspaces();
  const { openRepositorySettings, openCreateMissingRemote } = useUI();
  const { prefs } = usePreferences();

  const state = networkError?.state;
  const [useAccountError, setUseAccountError] = useState<string | null>(null);

  // For "Repository not found" from GitHub: the account the push went out as,
  // when it holds an OAuth token. An org that hasn't approved the app behind
  // that token answers for its private repositories exactly like a missing
  // one, which is what this was mistaken for.
  const missingTarget = networkError?.remoteMissing;
  const [missingOauth, setMissingOauth] = useState<Identity | null>(null);
  useEffect(() => {
    let cancelled = false;
    setMissingOauth(null);
    if (
      !activeRepoPath ||
      !missingTarget ||
      missingTarget.is_ssh ||
      missingTarget.provider_kind !== "github"
    ) {
      return;
    }
    api
      .resolveEffectiveIdentity(activeRepoPath, "origin")
      .then((eff) => {
        const i = eff.identity;
        if (!cancelled && i?.auth.kind === "token" && i.auth.issuer === "oauth_pkce") {
          setMissingOauth(i);
        }
      })
      .catch(() => {
        // Stays unknown, and the banner says only what it said before.
      });
    return () => {
      cancelled = true;
    };
  }, [activeRepoPath, missingTarget]);

  // Gate the verifying spinner behind a short delay so fast checks never flash.
  const [verifyingVisible, setVerifyingVisible] = useState(false);
  useEffect(() => {
    if (state === "verifying") {
      const t = setTimeout(() => setVerifyingVisible(true), VERIFY_DELAY_MS);
      return () => clearTimeout(t);
    }
    setVerifyingVisible(false);
  }, [state]);

  // Auto-dismiss the succeeded banner.
  useEffect(() => {
    if (state === "succeeded") {
      const t = setTimeout(dismissNetworkError, SUCCEEDED_TTL_MS);
      return () => clearTimeout(t);
    }
  }, [state, dismissNetworkError]);

  if (!networkError) return null;

  // While verifying, render nothing until the delay elapses (no flash).
  if (state === "verifying" && !verifyingVisible) return null;

  const auth = networkError.authFailure;
  const isAuth = auth !== null;
  const branch = networkError.branch ?? "";
  const busy = networkOp !== null;
  // A refused force-with-lease must retry as one: a plain push fails on the
  // history it was rewriting.
  const retryPush = networkError.force ? doForcePush : doPush;

  // The remote says the repository isn't there. It says the same about a private
  // repository this account can't see, so the copy can't claim it doesn't exist.
  const missing = networkError.remoteMissing;
  if (missing) {
    return (
      <div className={styles.banner} role="alert">
        <div className={styles.row}>
          <div className={styles.head}>
            <span className={styles.label}>
              Repository not found on {missing.host}
            </span>
          </div>
          <button
            type="button"
            className={styles.dismiss}
            onClick={dismissNetworkError}
            aria-label="Dismiss"
          >
            ✕
          </button>
        </div>
        <div className={styles.body}>
          <code>
            {missing.owner}/{missing.name}
          </code>{" "}
          doesn't exist, or this account can't see it.
          {missingOauth?.auth.kind === "token" && (
            <>
              {" "}
              If it's an organization's private repository, the organization
              may not have approved{" "}
              {missingOauth.auth.oauth_client_id
                ? oauthAppLabel(missingOauth.auth.oauth_client_id)
                : missingOauth.auth.oauth_app_foreign
                  ? "another app (not Gitsktop's)"
                  : "the app"}
              , which this account's token came from. GitHub answers that the
              same way.
            </>
          )}
        </div>
        <details className={styles.details}>
          <summary className={styles.summary}>Raw output</summary>
          <pre className={styles.raw}>{networkError.message}</pre>
        </details>
        {/* Retry is a plain push even after a force push. A recreated repository
            has none of the refs a lease expects, so a lease would be refused as
            stale, and a plain push can't overwrite anything if it isn't empty. */}
        <div className={styles.actions}>
          {missing.can_create && activeRepoPath && (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnPrimary}`}
              onClick={() => openCreateMissingRemote(activeRepoPath, missing)}
              disabled={busy}
            >
              Create repository…
            </button>
          )}
          {missingOauth?.auth.kind === "token" && (
            <button
              type="button"
              className={styles.btn}
              onClick={() =>
                void openUrl(
                  githubAppAccessUrl(
                    missing.host,
                    missingOauth.auth.kind === "token"
                      ? missingOauth.auth.oauth_client_id
                      : null
                  )
                )
              }
            >
              Review app access
            </button>
          )}
          <button
            type="button"
            className={styles.btn}
            onClick={doPush}
            disabled={busy}
          >
            Retry
          </button>
          <button
            type="button"
            className={styles.btn}
            onClick={() =>
              activeRepoPath && openRepositorySettings(activeRepoPath)
            }
          >
            Open remote settings
          </button>
          <button
            type="button"
            className={styles.btn}
            onClick={() =>
              void navigator.clipboard.writeText(networkError.message)
            }
          >
            Copy error
          </button>
        </div>
        {prefs.hint_mode && (
          <div className={styles.hintCmds}>
            <code>git remote -v</code>
          </div>
        )}
      </div>
    );
  }

  const rejection = networkError.pushRejection;
  if (rejection) {
    const shownBranch = branch || "This branch";
    const headline =
      rejection.kind === "non_fast_forward"
        ? "The remote has commits you don't have"
        : rejection.kind === "stale_lease"
          ? "The remote isn't where your last fetch left it"
          : rejection.kind === "protected_branch"
            ? `${shownBranch} is protected`
            : rejection.kind === "large_file"
              ? "A file is over the server's size limit"
              : rejection.kind === "secret_scanning"
                ? "The server found a secret in these commits"
                : "The server rejected the push";
    const secretUrl = rejection.kind === "secret_scanning" ? rejection.url : null;
    return (
      <div className={styles.banner} role="alert">
        <div className={styles.row}>
          <div className={styles.head}>
            <span className={styles.label}>{headline}</span>
          </div>
          <button
            type="button"
            className={styles.dismiss}
            onClick={dismissNetworkError}
            aria-label="Dismiss"
          >
            ✕
          </button>
        </div>
        <div className={styles.body}>
          {rejection.kind === "non_fast_forward" &&
            "This update was refused. Pull to bring their commits in, then push again."}
          {rejection.kind === "stale_lease" &&
            "The force push was refused, so nothing was overwritten. If the remote repository was recreated and is empty, a normal push is all it needs. A normal push is refused if the remote has other commits."}
          {rejection.kind === "protected_branch" &&
            "This update was refused. Push to a new branch and open a pull request instead."}
          {rejection.kind === "large_file" &&
            "This update was refused. Remove the file from these commits, or track it with Git LFS."}
          {rejection.kind === "secret_scanning" &&
            "This update was refused. Remove the secret from these commits, or review it on the forge."}
          {rejection.kind === "remote_rejected" && rejection.reason}
        </div>
        <details className={styles.details}>
          <summary className={styles.summary}>Raw output</summary>
          <pre className={styles.raw}>{networkError.message}</pre>
        </details>
        <div className={styles.actions}>
          {rejection.kind === "non_fast_forward" && (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnPrimary}`}
              onClick={() => void requestPull()}
              disabled={busy}
            >
              Pull
            </button>
          )}
          {rejection.kind === "stale_lease" && (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnPrimary}`}
              onClick={doPush}
              disabled={busy}
            >
              Push normally
            </button>
          )}
          {secretUrl && (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnPrimary}`}
              onClick={() => void openUrl(secretUrl)}
            >
              Review on GitHub
            </button>
          )}
          <button
            type="button"
            className={styles.btn}
            onClick={() =>
              void navigator.clipboard.writeText(networkError.message)
            }
          >
            Copy error
          </button>
        </div>
      </div>
    );
  }

  // The reconcile (push) path: render by state with tailored copy + actions.
  if (state) {
    const variantClass =
      state === "succeeded"
        ? styles.succeeded
        : state === "indeterminate"
          ? styles.indeterminate
          : state === "verifying" || state === "chunking"
            ? styles.verifying
            : "";

    const header =
      state === "verifying"
        ? "Push interrupted — checking whether it went through…"
        : state === "chunking"
          ? "Pushing in chunks…"
          : state === "succeeded"
            ? "Push went through"
            : state === "failed"
              ? "Push didn't complete"
              : "Couldn't confirm the push";

    const showHint = networkError.hint === "rpc_timeout";
    const retryCmd = status?.upstream
      ? "git push"
      : `git push -u origin ${branch}`;
    // SSH switch only on a single-URL HTTPS remote we can convert.
    const canSsh =
      !!networkError.isHttps && !networkError.multiPush && !!networkError.sshUrl;

    return (
      <div className={`${styles.banner} ${variantClass}`} role="alert">
        <div className={styles.row}>
          <div className={styles.head}>
            <span className={styles.label}>
              {state === "verifying" && <span className={styles.spinner} />}
              {header}
            </span>
          </div>
          {state !== "verifying" && state !== "chunking" && (
            <button
              type="button"
              className={styles.dismiss}
              onClick={dismissNetworkError}
              aria-label="Dismiss"
            >
              ✕
            </button>
          )}
        </div>

        {state === "chunking" && (
          <>
            <div className={styles.body}>
              Pushing in batches small enough to finish under the server's
              timeout…{" "}
              {networkError.chunk && (
                <span className={styles.muted}>
                  {networkError.chunk.done}/{networkError.chunk.total} commits
                </span>
              )}
            </div>
            <div className={styles.progressTrack}>
              <div
                className={styles.progressFill}
                style={{
                  width:
                    networkError.chunk && networkError.chunk.total > 0
                      ? `${(networkError.chunk.done / networkError.chunk.total) * 100}%`
                      : "0%",
                }}
              />
            </div>
            <div className={styles.actions}>
              <button
                type="button"
                className={styles.btn}
                onClick={cancelChunkedPush}
              >
                Cancel
              </button>
            </div>
          </>
        )}

        {state === "succeeded" && (
          <>
            <div className={styles.body}>
              The connection dropped before the server replied, but{" "}
              <code>origin/{branch}</code> now matches your local branch.
              Nothing else to do.
            </div>
            {networkError.multiPush && (
              <div className={styles.muted}>
                Other push targets weren't checked.
              </div>
            )}
            <div className={styles.progress} />
          </>
        )}

        {state === "failed" && (
          <div className={styles.body}>
            {networkError.force ? (
              <>
                <code>origin/{branch}</code> wasn't overwritten — your rewritten
                history hasn't landed. Push in chunks force-moves it in batches.
              </>
            ) : (
              <>
                <code>origin/{branch}</code> doesn't have your latest commits
                yet.
              </>
            )}
          </div>
        )}

        {state === "indeterminate" && (
          <div className={styles.body}>
            {networkError.otherPushRemote ? (
              <>
                This push went to <code>{networkError.otherPushRemote}</code>, not
                origin, so it wasn't checked. Your commits may already have arrived.
              </>
            ) : (
              <>
                The connection dropped and we couldn't reach origin to check. Your
                commits may already have arrived.
              </>
            )}
          </div>
        )}

        {(state === "failed" || state === "indeterminate") && (
          <>
            <details className={styles.details} open>
              <summary className={styles.summary}>Raw output</summary>
              <pre className={styles.raw}>{networkError.message}</pre>
            </details>

            {showHint && (
              <NetworkRecoveryHint
                state={state}
                isHttps={networkError.isHttps ?? false}
                onOpenRemoteSettings={() =>
                  activeRepoPath && openRepositorySettings(activeRepoPath)
                }
              />
            )}

            <div className={styles.actions}>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary}`}
                onClick={networkError.force ? doForcePush : doPush}
                disabled={busy}
              >
                Retry
              </button>
              {canSsh && (
                <button
                  type="button"
                  className={styles.btn}
                  onClick={switchToSshAndRetry}
                  disabled={busy}
                  title="Rewrite origin to its SSH URL and retry — bypasses the web proxy's timeout"
                >
                  Switch to SSH &amp; retry
                </button>
              )}
              {!networkError.otherPushRemote && (
                <>
                  <button
                    type="button"
                    className={styles.btn}
                    onClick={doChunkedPush}
                    disabled={busy}
                    title="Push the pending commits in smaller batches that each finish under the timeout"
                  >
                    Push in chunks
                  </button>
                  <button
                    type="button"
                    className={styles.btn}
                    onClick={verifyPush}
                    disabled={busy}
                  >
                    {state === "failed" ? "Verify remote state" : "Verify again"}
                  </button>
                </>
              )}
              <button
                type="button"
                className={styles.btn}
                onClick={() =>
                  void navigator.clipboard.writeText(networkError.message)
                }
              >
                Copy error
              </button>
            </div>

            {prefs.hint_mode && (
              <div className={styles.hintCmds}>
                <code>git ls-remote {networkError.otherPushRemote ?? "origin"} {branch}</code>
                <code>{networkError.otherPushRemote ? "git push" : retryCmd}</code>
                {!networkError.otherPushRemote && (
                  <code>git push origin &lt;sha&gt;:refs/heads/{branch}</code>
                )}
                {canSsh && (
                  <code>git remote set-url origin {networkError.sshUrl}</code>
                )}
              </div>
            )}
          </>
        )}
      </div>
    );
  }

  // Legacy path: auth failures and plain (fetch/pull, detached-HEAD) errors.
  return (
    <div className={styles.banner} role="alert">
      <div className={styles.row}>
        <div className={styles.head}>
          <span className={styles.label}>
            {OP_LABEL[networkError.op]} failed
            {isAuth && <span className={styles.tag}>auth</span>}
          </span>
          {auth?.remote_url && (
            <span className={styles.remote}>{auth.remote_url}</span>
          )}
        </div>
        <button
          type="button"
          className={styles.dismiss}
          onClick={dismissNetworkError}
          aria-label="Dismiss"
        >
          ✕
        </button>
      </div>
      <details className={styles.details} open={!isAuth}>
        <summary className={styles.summary}>Raw output</summary>
        <pre className={styles.raw}>{networkError.message}</pre>
      </details>
      {useAccountError && <div className={styles.body}>{useAccountError}</div>}
      {isAuth && auth && (
        <AuthRecoveryActions
          remoteUrl={auth.remote_url}
          isSsh={auth.scheme === "ssh"}
          hint={auth.hint}
          rawMessage={networkError.message}
          onAccountChanged={dismissNetworkError}
          repoPath={activeRepoPath}
          onRetry={networkError.op === "push" ? retryPush : undefined}
          busy={busy}
          onUseExisting={
            networkError.op === "push" && activeWorkspace && activeRepoPath
              ? (identity: Identity) => {
                  void (async () => {
                    setUseAccountError(null);
                    try {
                      await api.setRemoteIdentityOverride(
                        activeWorkspace.id,
                        activeRepoPath,
                        "origin",
                        identity.id
                      );
                      await retryPush();
                    } catch (e) {
                      setUseAccountError(String(e));
                    }
                  })();
                }
              : undefined
          }
        />
      )}
    </div>
  );
}
