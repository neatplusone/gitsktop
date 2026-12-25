import { useEffect, useMemo, useState } from "react";
import { api, parseAppError } from "../../api";
import { usePreferences } from "../../contexts/PreferencesContext";
import { useRepo } from "../../contexts/RepoContext";
import { useUI } from "../../contexts/UIContext";
import { buildAccountTabs } from "../../accountTabs";
import { AuthRecoveryActions } from "../AuthRecoveryActions/AuthRecoveryActions";
import {
  SearchableDropdown,
  type DropdownOption,
} from "../SearchableDropdown/SearchableDropdown";
import type { Identity, MissingRemote, OwnerOption, Uuid } from "../../types";
import styles from "./PublishDialog.module.css";
import { basename } from "../../utils/path";
import { useEscapeKey } from "../../hooks/useEscapeKey";

interface Props {
  open: boolean;
  /** The local repo to publish. Null closes the dialog. */
  repoPath: string | null;
  /** Create the repository this existing `origin` points at instead of
   *  publishing a new one: owner, name and host are fixed, the URL stays. */
  missingRemote?: MissingRemote | null;
  onClose: () => void;
  /** Called after the remote repo is created and `origin` is wired up — the
   *  parent closes the dialog and performs the initial push. */
  onPublished: () => void | Promise<void>;
}

/// Forge-legal repo name: letters, digits, `.`, `_`, `-`. Spaces → hyphens,
/// everything else stripped. Matches NewRepositoryDialog's sanitize intent.
function sanitizeName(s: string): string {
  return s.trim().replace(/\s+/g, "-").replace(/[^A-Za-z0-9._-]/g, "");
}

export function PublishDialog({
  open,
  repoPath,
  missingRemote = null,
  onClose,
  onPublished,
}: Props) {
  const { prefs } = usePreferences();
  const { status, refreshRemotes } = useRepo();
  const { openIdentities, openAccountSignIn, accountSignIn } = useUI();

  const [identities, setIdentities] = useState<Identity[]>([]);
  const [activeIdentity, setActiveIdentity] = useState<Uuid | null>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [isPrivate, setIsPrivate] = useState(true);
  const [preferSsh, setPreferSsh] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Set when publish fails because the account's token/refresh-grant is dead —
  // flips the error zone into a one-click re-sign-in affordance.
  const [authFailed, setAuthFailed] = useState(false);
  const [reauthWasOpen, setReauthWasOpen] = useState(false);

  // Owner-namespace state, keyed by identity id (lazy-loaded per account).
  const [owners, setOwners] = useState<Map<Uuid, OwnerOption[]>>(new Map());
  const [ownersLoading, setOwnersLoading] = useState<Set<Uuid>>(new Set());
  // Per-identity owner-fetch error (raw text) — populated when listOwnerOptions
  // rejects with api_auth / oauth_invalid_grant so the user gets a recovery
  // banner instead of a silently empty org list.
  const [ownersError, setOwnersError] = useState<Map<Uuid, string>>(new Map());
  // "" = the signed-in user's own namespace; otherwise an org/group login.
  const [ownerValue, setOwnerValue] = useState("");

  // The account the failed push used, preferred when creating for that push.
  const [pushIdentity, setPushIdentity] = useState<Uuid | null>(null);
  // Which target the accounts above were loaded for. Identities stay cached
  // between openings, so without this the default could pick from the old list
  // before the failed push's account is known, and then never revisit it.
  const [accountsLoadedFor, setAccountsLoadedFor] =
    useState<MissingRemote | null>(null);

  const tabs = useMemo(() => {
    const all = buildAccountTabs(identities);
    const host = missingRemote?.host.toLowerCase();
    return host ? all.filter((t) => t.host.toLowerCase() === host) : all;
  }, [identities, missingRemote]);

  // Reset + load identities on open.
  useEffect(() => {
    if (!open) {
      setAccountsLoadedFor(null);
      return;
    }
    setName(repoPath ? sanitizeName(basename(repoPath)) : "");
    setDescription("");
    setIsPrivate(true);
    setPreferSsh(false);
    setError(null);
    setBusy(false);
    setAuthFailed(false);
    setOwners(new Map());
    setOwnersLoading(new Set());
    setOwnersError(new Map());
    setOwnerValue("");
    setPushIdentity(null);
    if (missingRemote) {
      // Cleared so the default below picks for this push.
      setActiveIdentity(null);
      setAccountsLoadedFor(null);
      const path = repoPath ?? "";
      let stale = false;
      Promise.all([
        api.listIdentities().catch(() => [] as Identity[]),
        api.resolveEffectiveIdentity(path, "origin").catch(() => null),
      ]).then(([list, effective]) => {
        if (stale) return;
        setPushIdentity(effective?.identity?.id ?? null);
        setIdentities(list);
        setAccountsLoadedFor(missingRemote);
      });
      return () => {
        stale = true;
      };
    }
    api
      .listIdentities()
      .then(setIdentities)
      .catch(() => setIdentities([]));
  }, [open, repoPath, missingRemote]);

  // After the re-sign-in modal closes, reload identities (the dead grant is now
  // refreshed), clear the auth-failed state so the user can retry publish, and
  // (if an owner-fetch had failed for this identity) re-fetch the org list.
  useEffect(() => {
    if (accountSignIn !== null) {
      setReauthWasOpen(true);
      return;
    }
    if (reauthWasOpen) {
      setReauthWasOpen(false);
      setAuthFailed(false);
      setError(null);
      api
        .listIdentities()
        .then(setIdentities)
        .catch(() => {});
      if (activeIdentity && ownersError.has(activeIdentity)) {
        // Drop the cached empty owner list + error so the fetch re-runs.
        setOwners((m) => {
          const next = new Map(m);
          next.delete(activeIdentity);
          return next;
        });
        fetchOwnersForIdentity(activeIdentity);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountSignIn, reauthWasOpen]);

  // Default the active account once loaded: the preferred publish account
  // when set and still signed in, else the first eligible tab (GitHub-first
  // buildAccountTabs order). A stale preference falls through silently.
  useEffect(() => {
    if (!open) return;
    if (missingRemote && accountsLoadedFor !== missingRemote) return;
    if (activeIdentity && tabs.some((t) => t.identityId === activeIdentity)) return;
    const preferred = tabs.find(
      (t) =>
        t.identityId ===
        (missingRemote ? pushIdentity : prefs.default_publish_identity_id)
    );
    setActiveIdentity(preferred?.identityId ?? tabs[0]?.identityId ?? null);
  }, [
    open,
    tabs,
    activeIdentity,
    prefs.default_publish_identity_id,
    missingRemote,
    pushIdentity,
    accountsLoadedFor,
  ]);

  // Lazy-load owner options when the active account changes. Auth failures
  // (api_auth / oauth_invalid_grant) surface as a recovery banner; everything
  // else falls back to a user-namespace-only publish.
  const fetchOwnersForIdentity = (id: Uuid) => {
    setOwnersLoading((s) => new Set(s).add(id));
    setOwnersError((m) => {
      const next = new Map(m);
      next.delete(id);
      return next;
    });
    api
      .listOwnerOptions(id)
      .then((list) => {
        setOwners((m) => new Map(m).set(id, list));
      })
      .catch((e) => {
        const parsed = parseAppError(e);
        if (
          parsed.kind === "api_auth" ||
          parsed.kind === "oauth_invalid_grant"
        ) {
          // Stash the raw message so the banner can render + AuthRecoveryActions
          // can drive a one-click re-sign-in.
          setOwnersError((m) => new Map(m).set(id, parsed.raw));
          setOwners((m) => new Map(m).set(id, []));
        } else {
          // Network / parse failure — keep the silent fallback so the user can
          // still publish under their own namespace.
          setOwners((m) => new Map(m).set(id, []));
          console.warn("[PublishDialog] listOwnerOptions failed", e);
        }
      })
      .finally(() => {
        setOwnersLoading((s) => {
          const next = new Set(s);
          next.delete(id);
          return next;
        });
      });
  };

  useEffect(() => {
    if (!open || !activeIdentity) return;
    if (owners.has(activeIdentity) || ownersLoading.has(activeIdentity)) return;
    fetchOwnersForIdentity(activeIdentity);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, activeIdentity, owners, ownersLoading]);

  // Escape closes (unless busy).
  useEscapeKey(open && !busy, onClose);

  if (!open || !repoPath) return null;

  const safeName = missingRemote ? missingRemote.name : sanitizeName(name);
  const ownerList = activeIdentity ? owners.get(activeIdentity) ?? [] : [];
  const userOwner = ownerList.find((o) => o.kind === "user");
  const orgOwners = ownerList.filter((o) => o.kind === "org");
  const loadingOwners = activeIdentity ? ownersLoading.has(activeIdentity) : false;
  const ownerFetchError = activeIdentity
    ? ownersError.get(activeIdentity) ?? null
    : null;
  const branch = status?.current_branch ?? "main";
  // Advisory only: org lists are paged and best-effort, so the forge decides.
  const ownerNotListed =
    missingRemote !== null &&
    activeIdentity !== null &&
    owners.has(activeIdentity) &&
    !loadingOwners &&
    ownerFetchError === null &&
    !ownerList.some(
      (o) => o.login.toLowerCase() === missingRemote.owner.toLowerCase()
    );

  // The active account's re-sign-in target, when it's a host-backed token
  // identity (always true for OAuth accounts). Drives the one-click re-auth.
  const activeIdentityObj =
    identities.find((i) => i.id === activeIdentity) ?? null;
  const reauthTarget =
    activeIdentityObj &&
    activeIdentityObj.auth.kind === "token" &&
    activeIdentityObj.auth.provider_kind &&
    activeIdentityObj.auth.host
      ? {
          host: activeIdentityObj.auth.host,
          kind: activeIdentityObj.auth.provider_kind,
          displayName: activeIdentityObj.display_name,
          email: activeIdentityObj.email,
        }
      : null;

  const handleReSignIn = () => {
    if (!reauthTarget) return;
    openAccountSignIn({
      providerHost: reauthTarget.host,
      providerKind: reauthTarget.kind,
      method: "oauth",
      reauth: {
        displayName: reauthTarget.displayName,
        email: reauthTarget.email,
      },
    });
  };

  const accountOptions: DropdownOption[] = tabs.map((t) => ({
    value: t.identityId,
    label: t.label,
    avatarName: t.identity.display_name,
    avatarUrl: t.identity.display_avatar_url,
    sublabel:
      t.identity.display_name !== t.label ? t.identity.display_name : undefined,
  }));

  // "" = the user's own namespace (shown first), then orgs/groups.
  const ownerOptions: DropdownOption[] = [
    {
      value: "",
      label: userOwner ? userOwner.login : "Your account",
      avatarName: userOwner?.login ?? "",
      avatarUrl: userOwner?.avatar_url,
      badge: "you",
    },
    ...orgOwners.map((o) => ({
      value: o.login,
      label: o.login,
      avatarName: o.login,
      avatarUrl: o.avatar_url,
      badge: "org",
    })),
  ];

  const handleManageAccounts = () => {
    onClose();
    openIdentities();
  };

  const handlePublish = async () => {
    if (!activeIdentity || !safeName) return;
    setBusy(true);
    setError(null);
    try {
      if (missingRemote) {
        await api.createMissingRemote(
          repoPath,
          activeIdentity,
          missingRemote,
          description.trim() || null,
          isPrivate
        );
      } else {
        await api.publishRepository(
          repoPath,
          activeIdentity,
          safeName,
          description.trim() || null,
          isPrivate,
          ownerValue || null,
          preferSsh
        );
      }
      await onPublished();
    } catch (e) {
      // Publish goes through the backend's proactive+reactive token refresh, so
      // a credential failure here means the refresh grant is dead too — flip to
      // the re-sign-in affordance. `oauth_invalid_grant` is the explicit signal;
      // `api_auth`/`git_auth` with bad_credentials is the surfaced 401 after the
      // backend already flagged the identity needs_reauth.
      const parsed = parseAppError(e);
      const isAuthFailure =
        parsed.kind === "oauth_invalid_grant" ||
        ((parsed.kind === "api_auth" || parsed.kind === "git_auth") &&
          parsed.hint === "bad_credentials");
      const msg =
        parsed.kind === "generic"
          ? parsed.message
          : parsed.kind === "api_auth" ||
              parsed.kind === "git_auth" ||
              parsed.kind === "oauth_invalid_grant"
            ? parsed.raw
            : String(e);
      setError(msg);
      setAuthFailed(isAuthFailure && reauthTarget !== null);
      setBusy(false);
      // The publish might have partially succeeded — the remote was created on
      // the host and `origin` wired locally, then a later step (push) failed.
      // Refresh hasRemote so the toolbar flips out of "Publish repository" and
      // the user can retry the push without the switch-repos-and-back ritual.
      void refreshRemotes();
    }
  };

  return (
    <div className={styles.backdrop} onClick={() => !busy && onClose()}>
      <div
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-labelledby="publish-title"
        onClick={(e) => e.stopPropagation()}
      >
        <header className={styles.header}>
          <h2 id="publish-title" className={styles.title}>
            {missingRemote ? "Create repository" : "Publish repository"}
          </h2>
        </header>
        <div className={styles.body}>
          {tabs.length === 0 ? (
            <div className={styles.empty}>
              {missingRemote ? (
                <>
                  <p>
                    Sign in to {missingRemote.host} to create{" "}
                    <code>
                      {missingRemote.owner}/{missingRemote.name}
                    </code>
                    .
                  </p>
                  <button
                    type="button"
                    className={`${styles.btn} ${styles.btnPrimary}`}
                    onClick={() =>
                      openAccountSignIn({
                        providerHost: missingRemote.host,
                        providerKind: missingRemote.provider_kind,
                      })
                    }
                  >
                    Sign in to {missingRemote.host}…
                  </button>
                </>
              ) : (
                <>
                  <p>
                    You need to sign in to a Git host before you can publish.
                    Add an account, then come back here.
                  </p>
                  <button
                    type="button"
                    className={`${styles.btn} ${styles.btnPrimary}`}
                    onClick={handleManageAccounts}
                  >
                    Manage accounts…
                  </button>
                </>
              )}
            </div>
          ) : (
            <>
              <div className={styles.row}>
                <span className={styles.label}>Account</span>
                <SearchableDropdown
                  ariaLabel="Account"
                  options={accountOptions}
                  value={activeIdentity ?? ""}
                  onChange={(v) => {
                    setActiveIdentity(v as Uuid);
                    setOwnerValue("");
                  }}
                  disabled={busy}
                  searchPlaceholder="Filter accounts…"
                />
              </div>

              {missingRemote ? (
                <div className={styles.row}>
                  <span className={styles.label}>Repository</span>
                  <code>
                    {missingRemote.owner}/{missingRemote.name}
                  </code>
                </div>
              ) : (
                  <div className={styles.row}>
                    <span className={styles.label}>Owner</span>
                    <SearchableDropdown
                      ariaLabel="Owner"
                      options={ownerOptions}
                      value={ownerValue}
                      onChange={setOwnerValue}
                      disabled={busy || ownerFetchError !== null}
                      loading={loadingOwners}
                      placeholder="Your account"
                      searchPlaceholder="Filter organizations…"
                    />
                  </div>
              )}
              {ownerNotListed && missingRemote && (
                <div className={styles.row}>
                  <span className={styles.label} />
                  <span className={styles.note}>
                    {missingRemote.owner} isn't among this account's namespaces
                    we could list. {missingRemote.host} may refuse the create.
                  </span>
                </div>
              )}
              {ownerFetchError && reauthTarget && (
                <div className={styles.recovery}>
                  <div className={styles.recoveryHead}>
                    Authentication required — couldn't load owner namespaces
                    for {reauthTarget.host}.
                  </div>
                  <details className={styles.recoveryDetails} open>
                    <summary>Raw output</summary>
                    <pre className={styles.recoveryRaw}>{ownerFetchError}</pre>
                  </details>
                  <AuthRecoveryActions
                    remoteUrl={`https://${reauthTarget.host}/`}
                    onAccountChanged={() => {
                      // Refresh effect above re-fetches owners on modal close.
                    }}
                  />
                </div>
              )}

              {!missingRemote && (
                <>
                  <div className={styles.row}>
                    <label className={styles.label} htmlFor="publish-name">
                      Name
                    </label>
                    <input
                      id="publish-name"
                      className={styles.input}
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      placeholder="my-project"
                      spellCheck={false}
                      autoFocus
                      disabled={busy}
                    />
                  </div>
                  {safeName && safeName !== name.trim() && (
                    <div className={styles.row}>
                      <span className={styles.label} />
                      <span className={styles.note}>
                        Will be created as <code>{safeName}</code>
                      </span>
                    </div>
                  )}

                </>
              )}

              <div className={styles.row}>
                <label className={styles.label} htmlFor="publish-desc">
                  Description
                </label>
                <input
                  id="publish-desc"
                  className={styles.input}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="(optional)"
                  spellCheck
                  disabled={busy}
                />
              </div>

              <div className={styles.optionsBox}>
                <span className={styles.optionsBoxLabel}>Visibility</span>
                <label className={styles.checkboxRow}>
                  <input
                    type="radio"
                    name="publish-visibility"
                    checked={isPrivate}
                    onChange={() => setIsPrivate(true)}
                    disabled={busy}
                  />
                  <span>
                    <strong>Private</strong> — only you and people you grant
                    access can see it
                  </span>
                </label>
                <label className={styles.checkboxRow}>
                  <input
                    type="radio"
                    name="publish-visibility"
                    checked={!isPrivate}
                    onChange={() => setIsPrivate(false)}
                    disabled={busy}
                  />
                  <span>
                    <strong>Public</strong> — anyone can see this repository
                  </span>
                </label>
                {!missingRemote && (
                  <label className={styles.checkboxRow}>
                    <input
                      type="checkbox"
                      checked={preferSsh}
                      onChange={(e) => setPreferSsh(e.target.checked)}
                      disabled={busy}
                    />
                    <span>Use the SSH remote URL (instead of HTTPS)</span>
                  </label>
                )}
              </div>

              {missingRemote?.is_ssh && (
                <div className={styles.row}>
                  <span className={styles.label} />
                  <span className={styles.note}>
                    The push will use your SSH key, which needs access to this
                    repository. If it doesn't, the repository is still created
                    and the push reports the failure.
                  </span>
                </div>
              )}

              {prefs.hint_mode && safeName && (
                <div className={styles.hint}>
                  {!missingRemote && (
                    <>
                      git remote add origin &lt;{preferSsh ? "ssh" : "https"} url&gt;
                      {"\n"}
                    </>
                  )}
                  git push -u origin {branch}
                </div>
              )}
              {error && <div className={styles.error}>{error}</div>}
              {authFailed && reauthTarget && (
                <div className={styles.reauth}>
                  <span>
                    Your {reauthTarget.host} session expired — sign in again to
                    publish.
                  </span>
                  <button
                    type="button"
                    className={`${styles.btn} ${styles.btnPrimary}`}
                    onClick={handleReSignIn}
                  >
                    Re-sign-in to {reauthTarget.host}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
        {tabs.length > 0 && (
          <footer className={styles.footer}>
            <span className={styles.footerStatus}>
              {busy
                ? missingRemote
                  ? "Creating…"
                  : "Publishing…"
                : safeName
                  ? `Creates ${isPrivate ? "a private" : "a public"} repo, then pushes`
                  : "Enter a name"}
            </span>
            <div>
              <button
                type="button"
                className={styles.btn}
                style={{ marginRight: 8 }}
                onClick={onClose}
                disabled={busy}
              >
                Cancel
              </button>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary}`}
                onClick={handlePublish}
                disabled={
                  busy ||
                  !safeName ||
                  !activeIdentity ||
                  ownerFetchError !== null
                }
              >
                {missingRemote
                  ? busy
                    ? "Creating…"
                    : "Create and push"
                  : busy
                    ? "Publishing…"
                    : "Publish repository"}
              </button>
            </div>
          </footer>
        )}
      </div>
    </div>
  );
}
