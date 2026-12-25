import { oauthAppLabel } from "../../utils/oauthApp";
import { useEffect, useMemo, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api, appErrorMessage } from "../../api";
import { usePreferences } from "../../contexts/PreferencesContext";
import { useUI } from "../../contexts/UIContext";
import { useToast } from "../../contexts/ToastContext";
import type { AccountSignInMethod } from "../../contexts/UIContext";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import type { ProviderKind, Uuid, ValidatedAccount } from "../../types";
import { Avatar } from "../Avatar/Avatar";
import { PrivateEmail } from "../PrivateEmail/PrivateEmail";
import { EmailPickerDropdown } from "./EmailPickerDropdown";
import { ChevronDown } from "lucide-react";
import styles from "./AccountSignInModal.module.css";
import { useEscapeKey } from "../../hooks/useEscapeKey";

/** Default commit email for a freshly validated account: prefer a synthesized
 *  no-reply (privacy-preserving) over the real primary, then primary, then
 *  the validated account's `email`, then the first available. The no-reply
 *  default matches Gitsktop's blur-emails / PrivateEmail posture — the user
 *  can still pick their real address from the dropdown. */
function defaultEmailFor(v: ValidatedAccount): string {
  const noreply = v.available_emails.find((e) => e.synthesized);
  if (noreply) return noreply.email;
  const primary = v.available_emails.find((e) => e.primary);
  if (primary) return primary.email;
  if (v.email) return v.email;
  return v.available_emails[0]?.email ?? "";
}

/** Whether commits made with `email` will be attributed to this account —
 *  i.e. it's one of the account's known addresses (real or synthesized
 *  no-reply). Mirrors GitHub Desktop's attributable-email check. */
function isAttributableEmail(email: string, v: ValidatedAccount): boolean {
  const e = email.trim().toLowerCase();
  if (e === "") return true; // emptiness is handled by the Sign-in gate
  return v.available_emails.some((x) => x.email.toLowerCase() === e);
}

/** The app a sign-in would use, if an account on this host holds a token from another. */
async function detectOauthAppSwap(
  kind: ProviderKind,
  host: string
): Promise<string | null> {
  const [info, identities] = await Promise.all([
    api.oauthClientInfo(kind, host),
    api.listIdentities(),
  ]);
  const differs = identities.some(
    (i) =>
      i.auth.kind === "token" &&
      i.auth.host?.toLowerCase() === host.toLowerCase() &&
      ((!!i.auth.oauth_client_id && i.auth.oauth_client_id !== info.client_id) ||
        // Known to be some other app's, which can't be this build's.
        (!i.auth.oauth_client_id && !!i.auth.oauth_app_foreign))
  );
  return differs ? oauthAppLabel(info.client_id, info.is_override) : null;
}

type Phase =
  | "precheck-pending"
  | "keyring-needs-setup"
  | "method-picker"
  | "enter"
  | "validating"
  | "previewed"
  | "signing-in"
  | "userpass-enter"
  | "oauth-swap-warning"
  | "oauth-waiting"
  | "oauth-exchanging"
  | "oauth-failed";

interface ProviderInfo {
  displayName: string;
  patUrl: (host: string) => string;
  requiredScopes: string[];
  scopesHint: string;
  hintCurl: (host: string) => string;
  reportsScopes: boolean;
  authHeaderLabel: string;
  /** Whether the OAuth flow is wired for this provider. */
  oauthSupported: boolean;
  /** Whether email + password sign-in is wired (Forgejo/Gitea only). */
  userPassSupported: boolean;
}

const PROVIDERS: Record<ProviderKind, ProviderInfo> = {
  github: {
    displayName: "GitHub",
    patUrl: () =>
      "https://github.com/settings/tokens/new?scopes=repo,read:user,user:email&description=Gitsktop",
    requiredScopes: ["repo", "read:user", "user:email"],
    scopesHint:
      "Classic PATs report scopes; fine-grained tokens do not (scope check is skipped).",
    hintCurl: (host) =>
      `curl -H "Authorization: Bearer <token>" \\\n     -H "User-Agent: Gitsktop" \\\n     https://${host === "github.com" ? "api.github.com" : `${host}/api/v3`}/user`,
    reportsScopes: true,
    authHeaderLabel: "Authorization: Bearer …",
    oauthSupported: true,
    userPassSupported: false,
  },
  gitlab: {
    displayName: "GitLab",
    patUrl: (host) =>
      `https://${host}/-/user_settings/personal_access_tokens?name=Gitsktop&scopes=api,read_user`,
    requiredScopes: ["api", "read_user"],
    scopesHint:
      "GitLab doesn't return token scopes in headers; granted scopes can't be verified ahead of push.",
    hintCurl: (host) =>
      `curl -H "PRIVATE-TOKEN: <token>" \\\n     https://${host}/api/v4/user`,
    reportsScopes: false,
    authHeaderLabel: "PRIVATE-TOKEN: …",
    oauthSupported: true,
    userPassSupported: false,
  },
  forgejo: {
    displayName: "Forgejo / Gitea",
    patUrl: (host) => `https://${host}/user/settings/applications`,
    requiredScopes: [],
    scopesHint:
      "Forgejo/Gitea PATs carry your account's full permissions; choose 'all' or repo+user scopes when creating.",
    hintCurl: (host) =>
      `curl -H "Authorization: token <token>" \\\n     https://${host}/api/v1/user`,
    reportsScopes: false,
    authHeaderLabel: "Authorization: token …",
    oauthSupported: true,
    userPassSupported: true,
  },
  gitea: {
    displayName: "Gitea",
    patUrl: (host) => `https://${host}/user/settings/applications`,
    requiredScopes: [],
    scopesHint:
      "Gitea PATs carry your account's full permissions; choose 'all' or repo+user scopes when creating.",
    hintCurl: (host) =>
      `curl -H "Authorization: token <token>" \\\n     https://${host}/api/v1/user`,
    reportsScopes: false,
    authHeaderLabel: "Authorization: token …",
    oauthSupported: true,
    userPassSupported: true,
  },
  bitbucket: {
    displayName: "Bitbucket",
    patUrl: () => "https://bitbucket.org/account/settings/app-passwords/",
    requiredScopes: [],
    scopesHint: "Not yet implemented.",
    hintCurl: () => "# Bitbucket sign-in coming later",
    reportsScopes: false,
    authHeaderLabel: "—",
    oauthSupported: false,
    userPassSupported: false,
  },
  generic: {
    displayName: "Generic provider",
    patUrl: () => "https://",
    requiredScopes: [],
    scopesHint: "Generic provider sign-in is not implemented.",
    hintCurl: () => "# Generic sign-in is not supported",
    reportsScopes: false,
    authHeaderLabel: "—",
    oauthSupported: false,
    userPassSupported: false,
  },
};

function missingScopes(info: ProviderInfo, scopes: string[]): string[] {
  if (!info.reportsScopes || scopes.length === 0) return [];
  return info.requiredScopes.filter((req) => {
    if (req === "repo") {
      return !scopes.some((s) => s === "repo" || s.startsWith("repo:"));
    }
    return !scopes.includes(req);
  });
}

type AuthSource =
  | { kind: "pat"; token: string }
  | { kind: "oauth"; flowId: Uuid }
  | { kind: "userpass"; username: string; password: string };

/** Phases with a request in flight, during which Escape must not close the
 *  modal — abandoning the window mid-exchange loses the code, not just the
 *  dialog. */
const UNCLOSEABLE_PHASES: Phase[] = [
  "validating",
  "signing-in",
  "oauth-exchanging",
];

export function AccountSignInModal() {
  const { accountSignIn, closeAccountSignIn } = useUI();
  const { showError } = useToast();
  const { refresh } = useWorkspaces();
  const { prefs } = usePreferences();

  const [phase, setPhase] = useState<Phase>("precheck-pending");
  const [token, setToken] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [validated, setValidated] = useState<ValidatedAccount | null>(null);
  const [authSource, setAuthSource] = useState<AuthSource | null>(null);
  const [displayName, setDisplayName] = useState("");
  const [email, setEmail] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [oauthError, setOauthError] = useState<string | null>(null);
  const [precheckPassed, setPrecheckPassed] = useState(false);
  // Whether this build has an OAuth app for the host: its own, a build-time one,
  // or a BYO override. Without one, browser sign-in can only fail, so the picker
  // says why and offers the token instead. `null` while unknown.
  const [oauthClientReady, setOauthClientReady] = useState<boolean | null>(null);
  const [keyringError, setKeyringError] = useState<string | null>(null);
  const [seahorseBusy, setSeahorseBusy] = useState(false);
  const [repairBusy, setRepairBusy] = useState(false);
  const [seahorseMissing, setSeahorseMissing] = useState(false);
  // Email picker (sign-in preview): anchor rect for the dropdown, and whether
  // the user opted into free-text entry. The plaintext <input> stays hidden
  // (it can't be blurred like the picker) until "Use a custom address…" — so
  // a picked email never leaks past the privacy blur in the default view.
  const [emailPickerAnchor, setEmailPickerAnchor] = useState<DOMRect | null>(null);
  const [emailCustomMode, setEmailCustomMode] = useState(false);
  const emailInputRef = useRef<HTMLInputElement | null>(null);
  // Track the active OAuth flow so we can cancel/poll it.
  const activeFlowIdRef = useRef<Uuid | null>(null);
  // Bumping this re-fires the OAuth start effect even when `phase` is
  // already "oauth-waiting" (so the "click here to retry" link works —
  // setPhase to the same value is a no-op and wouldn't re-run the effect).
  const [oauthRetryNonce, setOauthRetryNonce] = useState(0);
  const swapAcknowledgedRef = useRef(false);
  const [swapLabel, setSwapLabel] = useState("");
  // Remember which phase the modal would have shown if the precheck hadn't
  // intercepted it, so the "Re-check" recovery flow can return there.
  const intendedPhaseRef = useRef<Phase>("enter");

  const open = accountSignIn !== null;
  const host = accountSignIn?.providerHost ?? "github.com";
  const kind: ProviderKind = accountSignIn?.providerKind ?? "github";
  const requestedMethod: AccountSignInMethod =
    accountSignIn?.method ?? "choose";
  const reauth = accountSignIn?.reauth ?? null;
  const info = useMemo(() => PROVIDERS[kind] ?? PROVIDERS.github, [kind]);

  // Decide the initial phase. If only one method is available, skip the picker.
  const initialPhase = useMemo<Phase>(() => {
    if (requestedMethod === "pat") return "enter";
    if (requestedMethod === "oauth" && info.oauthSupported) return "oauth-waiting";
    if (requestedMethod === "userpass" && info.userPassSupported)
      return "userpass-enter";
    const options =
      Number(info.oauthSupported) +
      Number(true) /* PAT is always available */ +
      Number(info.userPassSupported);
    return options > 1 ? "method-picker" : "enter";
  }, [requestedMethod, info]);

  useEffect(() => {
    if (open) {
      intendedPhaseRef.current = initialPhase;
      setPhase("precheck-pending");
      setToken("");
      setUsername("");
      setPassword("");
      setValidated(null);
      setAuthSource(null);
      setDisplayName("");
      setEmail("");
      setEmailPickerAnchor(null);
      setEmailCustomMode(false);
      setError(null);
      setOauthError(null);
      setPrecheckPassed(false);
      setKeyringError(null);
      setSeahorseMissing(false);
      swapAcknowledgedRef.current = false;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, host, kind, initialPhase]);

  // Run the credential-store precheck before any sign-in path can start.
  // This catches a fully-absent or broken keyring backend up front; if it
  // fails, we swap to the keyring-needs-setup recovery view instead of
  // letting OAuth / PAT / UserPass write tokens that won't be readable.
  useEffect(() => {
    if (!open || phase !== "precheck-pending") return;
    let cancelled = false;
    (async () => {
      try {
        const status = await api.precheckCredentialStore();
        if (cancelled) return;
        if (status.ok) {
          // Accounts, reauth and Publish ask for OAuth directly. Without an app
          // for the host that flow can only fail, so land on the picker, which
          // says why and offers a token.
          let next = intendedPhaseRef.current;
          if (next === "oauth-waiting") {
            const ready = await api
              .oauthClientInfo(kind, host)
              .then(() => true)
              .catch(() => false);
            if (cancelled) return;
            if (!ready) next = "method-picker";
          }
          setPrecheckPassed(true);
          setKeyringError(null);
          setPhase(next);
        } else {
          setPrecheckPassed(false);
          setKeyringError(status.reason ?? "Unknown credential-store error.");
          setPhase("keyring-needs-setup");
        }
      } catch (e) {
        if (cancelled) return;
        setPrecheckPassed(false);
        setKeyringError(String(e));
        setPhase("keyring-needs-setup");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, phase, kind, host]);

  useEffect(() => {
    if (!open || phase !== "method-picker") return;
    let cancelled = false;
    setOauthClientReady(null);
    api
      .oauthClientInfo(kind, host)
      .then(() => !cancelled && setOauthClientReady(true))
      .catch(() => !cancelled && setOauthClientReady(false));
    return () => {
      cancelled = true;
    };
  }, [open, phase, kind, host]);

  // Drive the OAuth flow. Runs in two modes:
  //   - "oauth-waiting" fresh → start a flow, open the browser, poll.
  //   - "oauth-exchanging" → *resume* polling the existing flow (the loop below
  //     transitions to this phase once the callback lands so the UI stops
  //     saying "listening for the callback"; setPhase re-runs this effect, and
  //     the resume branch keeps polling the same flow_id through the exchange).
  // Gated on `precheckPassed` so a stale `initialPhase = "oauth-waiting"` can't
  // start a flow during the brief window before the precheck resolves.
  useEffect(() => {
    if (!open || !precheckPassed) return;
    const resuming = phase === "oauth-exchanging";
    if (!resuming && phase !== "oauth-waiting") return;
    // Fresh start needs a clear slot; resume needs an existing flow to poll.
    if (!resuming && activeFlowIdRef.current) return;
    if (resuming && !activeFlowIdRef.current) return;
    let cancelled = false;
    (async () => {
      try {
        let flowId = activeFlowIdRef.current;
        if (!resuming) {
          setOauthError(null);
          if (!swapAcknowledgedRef.current) {
            // A failed check lands on Try again rather than opening the browser:
            // an unchecked sign-in could replace the token it was meant to protect.
            const swap = await detectOauthAppSwap(kind, host);
            if (cancelled) return;
            if (swap) {
              setSwapLabel(swap);
              setPhase("oauth-swap-warning");
              return;
            }
          }
          const start = await api.startOauthFlow(kind, host);
          activeFlowIdRef.current = start.flow_id;
          flowId = start.flow_id;
          try {
            await openUrl(start.auth_url);
          } catch {
            // No-op — the user can click "Open browser again" if it didn't fire.
          }
        }
        if (cancelled || !flowId) return;
        // Polling loop
        while (!cancelled && activeFlowIdRef.current === flowId) {
          await new Promise((r) => setTimeout(r, 750));
          if (cancelled || activeFlowIdRef.current !== flowId) break;
          let s;
          try {
            s = await api.pollOauthFlow(flowId);
            // A retry (or close) may have fired during the poll await; bail
            // before processing a result from a flow we've moved on from, so
            // a stale poll can't clobber the fresh waiting screen.
            if (cancelled || activeFlowIdRef.current !== flowId) return;
          } catch (e) {
            setOauthError(String(e));
            setPhase("oauth-failed");
            activeFlowIdRef.current = null;
            return;
          }
          if (s.status === "pending") continue;
          if (s.status === "exchanging") {
            // Callback captured — stop showing "listening for the callback" and
            // reflect that we're now trading the code for a token. This re-runs
            // the effect; the resume branch above picks the loop back up. Guard
            // so an already-exchanging run doesn't setPhase in a tight loop.
            if (phase !== "oauth-exchanging") setPhase("oauth-exchanging");
            continue;
          }
          if (s.status === "failed") {
            setOauthError(s.reason);
            setPhase("oauth-failed");
            activeFlowIdRef.current = null;
            return;
          }
          // Succeeded — jump into the preview with editable name/email.
          const v: ValidatedAccount = {
            login: s.login,
            name: s.name,
            email: s.email,
            avatar_url: s.avatar_url,
            scopes: s.scopes,
            available_emails: s.available_emails,
          };
          setValidated(v);
          setAuthSource({ kind: "oauth", flowId });
          // Re-authenticating a dead grant: the user already chose a name +
          // email last time, so skip the preview and finalize straight away
          // with those values (the upsert matches on host+kind+login and
          // refreshes the existing identity in place).
          if (reauth) {
            setPhase("signing-in");
            try {
              await api.finalizeOauthSignin(
                flowId,
                reauth.displayName,
                reauth.email
              );
              activeFlowIdRef.current = null;
              await refresh();
              closeAccountSignIn();
            } catch (e) {
              // Fall back to the manual preview so the user can still complete.
              setDisplayName(reauth.displayName || (s.name ?? s.login));
              setEmail(reauth.email || defaultEmailFor(v));
              setEmailCustomMode(v.available_emails.length === 0);
              setError(appErrorMessage(e));
              setPhase("previewed");
            }
            return;
          }
          setDisplayName(s.name ?? s.login);
          setEmail(defaultEmailFor(v));
          setEmailCustomMode(v.available_emails.length === 0);
          setPhase("previewed");
          return;
        }
      } catch (e) {
        if (cancelled) return;
        setOauthError(String(e));
        setPhase("oauth-failed");
        activeFlowIdRef.current = null;
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, open, precheckPassed, oauthRetryNonce]);

  // When the user opts into custom entry, focus the freshly-revealed input.
  useEffect(() => {
    if (emailCustomMode) emailInputRef.current?.focus();
  }, [emailCustomMode]);

  const handleClose = async () => {
    // Cancel any in-flight OAuth listener before closing.
    if (activeFlowIdRef.current) {
      const id = activeFlowIdRef.current;
      activeFlowIdRef.current = null;
      try {
        await api.cancelOauthFlow(id, "user");
      } catch {
        // best-effort
      }
    }
    setToken("");
    setUsername("");
    setPassword("");
    setValidated(null);
    setAuthSource(null);
    closeAccountSignIn();
  };

  // Escape is refused while a request is in flight, so a stray keypress
  // cannot abandon a sign-in that is already talking to the forge.
  useEscapeKey(open && !UNCLOSEABLE_PHASES.includes(phase), handleClose);

  if (!open) return null;

  const handleValidatePat = async () => {
    setError(null);
    setPhase("validating");
    try {
      const v = await api.validatePat(kind, host, token);
      setValidated(v);
      setAuthSource({ kind: "pat", token });
      setDisplayName(v.name ?? v.login);
      setEmail(defaultEmailFor(v));
      setEmailCustomMode(v.available_emails.length === 0);
      setPhase("previewed");
    } catch (e) {
      setError(appErrorMessage(e));
      setPhase("enter");
    }
  };

  const handleValidateUserPass = async () => {
    setError(null);
    setPhase("validating");
    try {
      const v = await api.validateUserPass(kind, host, username, password);
      setValidated(v);
      setAuthSource({ kind: "userpass", username, password });
      setDisplayName(v.name ?? v.login);
      setEmail(defaultEmailFor(v));
      setEmailCustomMode(v.available_emails.length === 0);
      setPhase("previewed");
    } catch (e) {
      setError(appErrorMessage(e));
      setPhase("userpass-enter");
    }
  };

  const handleSignIn = async () => {
    if (!validated || !authSource) return;
    setError(null);
    // Re-verify the credential store right before any keyring write hits
    // the backend — covers the rare case where a user fixed (or broke) the
    // keyring out-of-band between modal open and submit.
    if (!precheckPassed) {
      try {
        const status = await api.precheckCredentialStore();
        if (!status.ok) {
          setKeyringError(status.reason ?? "Unknown credential-store error.");
          setPhase("keyring-needs-setup");
          return;
        }
        setPrecheckPassed(true);
      } catch (e) {
        setKeyringError(String(e));
        setPhase("keyring-needs-setup");
        return;
      }
    }
    setPhase("signing-in");
    try {
      if (authSource.kind === "pat") {
        await api.signInWithPat(kind, host, authSource.token, displayName, email);
      } else if (authSource.kind === "userpass") {
        await api.signInWithUserPass(
          kind,
          host,
          authSource.username,
          authSource.password,
          displayName,
          email
        );
      } else {
        await api.finalizeOauthSignin(authSource.flowId, displayName, email);
        activeFlowIdRef.current = null;
      }
      setToken("");
      setUsername("");
      setPassword("");
      setValidated(null);
      setAuthSource(null);
      await refresh();
      closeAccountSignIn();
    } catch (e) {
      setError(appErrorMessage(e));
      setPhase("previewed");
    }
  };

  const handleOpenPatPage = async () => {
    try {
      await openUrl(info.patUrl(host));
    } catch (e) {
      showError(`Couldn't open browser: ${e}`);
    }
  };

  const handleRecheckKeyring = async () => {
    setKeyringError(null);
    setSeahorseMissing(false);
    setPhase("precheck-pending");
  };

  const handleOpenSeahorse = async () => {
    setSeahorseBusy(true);
    try {
      const launched = await api.launchSeahorse();
      setSeahorseMissing(!launched);
    } catch (e) {
      showError(`Couldn't launch Seahorse: ${e}`);
    } finally {
      setSeahorseBusy(false);
    }
  };

  // One-click fix: create the default keyring (fresh installs) or unlock
  // a locked one over the Secret Service API — the daemon shows its own
  // password dialog. On success, re-run the precheck so the sign-in flow
  // resumes where it left off.
  const handleRepairKeyring = async () => {
    setRepairBusy(true);
    setKeyringError(null);
    setSeahorseMissing(false);
    try {
      const result = await api.repairDefaultKeyring();
      if (result.ok) {
        setPhase("precheck-pending");
      } else {
        setKeyringError(
          `keyring ${result.action}, but the probe still fails: ${result.reason ?? "unknown"}`
        );
      }
    } catch (e) {
      setKeyringError(String(e));
    } finally {
      setRepairBusy(false);
    }
  };

  const handleOpenKeyringDocs = async () => {
    try {
      await openUrl("https://help.gnome.org/users/seahorse/stable/");
    } catch (e) {
      showError(`Couldn't open browser: ${e}`);
    }
  };

  const missing = validated ? missingScopes(info, validated.scopes) : [];
  const scopesKnown = info.reportsScopes && (validated?.scopes.length ?? 0) > 0;
  const canSignIn =
    phase === "previewed" && displayName.trim() !== "" && email.trim() !== "";

  return (
    <div className={styles.backdrop} onClick={handleClose}>
      <div
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-labelledby="account-signin-title"
        onClick={(e) => e.stopPropagation()}
      >
        <header className={styles.header}>
          <h2 id="account-signin-title" className={styles.title}>
            Sign in to {info.displayName}
          </h2>
          <div className={styles.subtitle}>
            {host} · {phase === "userpass-enter"
              ? "sends Basic auth"
              : (
                <>sends <code>{info.authHeaderLabel}</code></>
              )} · token kept in the OS keyring
          </div>
        </header>

        <div className={styles.body}>
          {phase === "precheck-pending" && (
            <div className={styles.row}>
              <div style={{ fontSize: 12 }}>Checking system keyring…</div>
              <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                Confirming your OS credential store can persist a sign-in
                before we open the browser.
              </div>
            </div>
          )}

          {phase === "keyring-needs-setup" && (
            <div className={styles.row}>
              <div className={styles.error}>
                Your system keyring isn't ready — sign-in won't persist.
              </div>
              <div style={{ fontSize: 12 }}>
                Gitsktop stores access tokens in the OS keyring (libsecret
                on Linux). The round-trip probe failed, so any token we
                wrote now would evaporate on the next restart — usually
                because the Login keyring is locked, never set up, or
                libsecret has no persistent collection to write to.
              </div>
              {keyringError && (
                <div className={styles.hint}>
                  <strong>Detail:</strong> <code>{keyringError}</code>
                </div>
              )}
              <div className={styles.hint}>
                Click <strong>Create / unlock keyring</strong> below —
                Gitsktop creates the default keyring (or unlocks a locked
                one) and the system asks you to choose its password. Use
                your login password so PAM auto-unlocks it at boot, or any
                password if you don't mind typing it once per session.
                Prefer doing it by hand? Open Seahorse and manage the{" "}
                <strong>Login</strong> keyring there, then{" "}
                <strong>Re-check</strong>.
              </div>
              {seahorseMissing && (
                <div className={styles.hint}>
                  Seahorse doesn't appear to be installed. Install it for
                  your distro:
                  <br />
                  <code>sudo apt install seahorse libsecret-tools</code>{" "}
                  (Debian / Ubuntu / Mint)
                  <br />
                  <code>sudo dnf install seahorse</code> (Fedora)
                  <br />
                  <code>sudo pacman -S seahorse</code> (Arch)
                </div>
              )}
            </div>
          )}

          {phase === "method-picker" && (
            <div className={styles.row}>
              <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                Choose how to sign in to {info.displayName}.
              </div>
              {info.oauthSupported && oauthClientReady !== false && (
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnPrimary}`}
                  disabled={oauthClientReady === null}
                  onClick={() => setPhase("oauth-waiting")}
                >
                  Sign in with browser (OAuth)
                </button>
              )}
              {info.oauthSupported && oauthClientReady === false && (
                <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                  This build has no OAuth app for {host}, so browser sign-in
                  isn't available. Use a Personal Access Token, or register
                  your own app under Options → Accounts → BYO OAuth apps.
                </div>
              )}
              <button
                type="button"
                className={styles.btn}
                onClick={() => setPhase("enter")}
              >
                Use a Personal Access Token
              </button>
              {info.userPassSupported && (
                <button
                  type="button"
                  className={styles.btn}
                  onClick={() => setPhase("userpass-enter")}
                >
                  Use username + password
                </button>
              )}
            </div>
          )}

          {phase === "oauth-waiting" && (
            <div className={styles.row}>
              <div style={{ fontSize: 12 }}>
                Your browser should have opened to {info.displayName}. Click
                Authorize, then come back here.
              </div>
              <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                Listening for the callback on a local port…
              </div>
              <button
                type="button"
                className={styles.link}
                onClick={async () => {
                  // Cancel the in-flight listener, then bump the nonce to
                  // re-fire the start effect (which gets a fresh auth_url and
                  // re-opens the browser). We can't just setPhase("oauth-
                  // waiting") here — phase is already that, so it's a no-op.
                  const id = activeFlowIdRef.current;
                  activeFlowIdRef.current = null;
                  if (id) {
                    try {
                      await api.cancelOauthFlow(id, "user");
                    } catch {
                      // best-effort — restart regardless
                    }
                  }
                  setOauthRetryNonce((n) => n + 1);
                }}
              >
                If your browser didn't open, click here to retry
              </button>
            </div>
          )}

          {phase === "oauth-exchanging" && (
            <div style={{ fontSize: 12 }}>
              Exchanging the authorization code for a token…
            </div>
          )}

          {phase === "oauth-swap-warning" && (
            <div className={styles.row}>
              <div className={styles.error}>
                This build signs in as {swapLabel}, but an account on {host}{" "}
                got its token from a different app. Organizations that approved
                the old app won't automatically accept the new one, so pushes to
                their repositories can start failing.
              </div>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary}`}
                onClick={() => {
                  swapAcknowledgedRef.current = true;
                  setPhase("oauth-waiting");
                }}
              >
                Continue
              </button>
              <button
                type="button"
                className={styles.btn}
                onClick={() => setPhase("enter")}
              >
                Use a Personal Access Token instead
              </button>
            </div>
          )}

          {phase === "oauth-failed" && (
            <div className={styles.row}>
              <div className={styles.error}>{oauthError ?? "OAuth failed."}</div>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary}`}
                onClick={() => {
                  activeFlowIdRef.current = null;
                  setPhase("oauth-waiting");
                }}
              >
                Try again
              </button>
              <button
                type="button"
                className={styles.btn}
                onClick={() => setPhase("enter")}
              >
                Use a Personal Access Token instead
              </button>
            </div>
          )}

          {phase === "userpass-enter" && (
            <>
              <div className={styles.row}>
                <label className={styles.label} htmlFor="up-username">
                  Username
                </label>
                <input
                  id="up-username"
                  className={styles.input}
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  spellCheck={false}
                  autoFocus
                />
              </div>
              <div className={styles.row}>
                <label className={styles.label} htmlFor="up-password">
                  Password
                </label>
                <input
                  id="up-password"
                  className={`${styles.input} ${styles.tokenInput}`}
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoComplete="off"
                />
              </div>
              <div className={styles.hint}>
                Heads up: BasicAuth sign-in breaks if you enable 2FA on this
                account. OAuth or a PAT works better long-term.
              </div>
            </>
          )}

          {phase === "enter" || phase === "validating" ? (
            <>
              <div className={styles.row}>
                <label className={styles.label} htmlFor="pat-token">
                  Personal Access Token
                </label>
                <input
                  id="pat-token"
                  className={`${styles.input} ${styles.tokenInput}`}
                  type="password"
                  value={token}
                  onChange={(e) => setToken(e.target.value)}
                  placeholder="paste token here"
                  autoComplete="off"
                  spellCheck={false}
                  autoFocus
                  disabled={phase === "validating"}
                />
              </div>

              <div className={styles.linkRow}>
                <span>
                  {info.requiredScopes.length > 0 ? (
                    <>
                      Suggested scopes:{" "}
                      <code>{info.requiredScopes.join(", ")}</code>
                    </>
                  ) : (
                    info.scopesHint
                  )}
                </span>
                <button
                  type="button"
                  className={styles.link}
                  onClick={handleOpenPatPage}
                >
                  Create a PAT on {info.displayName} →
                </button>
              </div>

              {prefs.hint_mode && (
                <div className={styles.hint}>
                  Validation hits:
                  <code>{info.hintCurl(host)}</code>
                </div>
              )}
            </>
          ) : null}

          {phase === "previewed" && validated && (
            <>
              <div className={styles.preview}>
                <Avatar
                  name={validated.name ?? validated.login}
                  email={validated.email ?? undefined}
                  size={64}
                  url={validated.avatar_url}
                />
                <div className={styles.previewInfo}>
                  <div className={styles.previewLogin}>@{validated.login}</div>
                  {validated.name && (
                    <div className={styles.previewName}>{validated.name}</div>
                  )}
                  {validated.email && (
                    <div className={styles.previewEmail}>
                      <PrivateEmail>{validated.email}</PrivateEmail>
                    </div>
                  )}
                  {authSource?.kind === "oauth" ? (
                    <span
                      className={`${styles.scopePill} ${styles.scopeOk}`}
                      title="OAuth scopes are negotiated by the authorize page; the listed scopes were granted."
                    >
                      ✓ OAuth ({(validated.scopes ?? []).join(", ") || "default"})
                    </span>
                  ) : authSource?.kind === "userpass" ? (
                    <span
                      className={`${styles.scopePill} ${styles.scopeUnknown}`}
                    >
                      BasicAuth (no scopes)
                    </span>
                  ) : !info.reportsScopes ? (
                    <span
                      className={`${styles.scopePill} ${styles.scopeUnknown}`}
                      title="This provider doesn't return granted scopes in headers"
                    >
                      Scopes not reported by {info.displayName}
                    </span>
                  ) : !scopesKnown ? (
                    <span
                      className={`${styles.scopePill} ${styles.scopeUnknown}`}
                      title="Fine-grained PATs do not expose scopes via header"
                    >
                      Scopes not reported (fine-grained PAT)
                    </span>
                  ) : missing.length === 0 ? (
                    <span className={`${styles.scopePill} ${styles.scopeOk}`}>
                      ✓ all suggested scopes present
                    </span>
                  ) : (
                    <span
                      className={`${styles.scopePill} ${styles.scopeMissing}`}
                    >
                      Missing: {missing.join(", ")}
                    </span>
                  )}
                </div>
              </div>

              <div className={styles.row}>
                <label className={styles.label} htmlFor="pat-display-name">
                  Display name
                </label>
                <input
                  id="pat-display-name"
                  className={styles.input}
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  spellCheck={false}
                  disabled={phase !== "previewed"}
                />
              </div>

              <div className={styles.row}>
                <label className={styles.label} htmlFor="pat-email">
                  Commit email
                </label>
                {validated.available_emails.length > 0 && (
                  <button
                    type="button"
                    data-email-picker-trigger
                    className={styles.emailPickerTrigger}
                    onClick={(e) =>
                      setEmailPickerAnchor(
                        emailPickerAnchor
                          ? null
                          : e.currentTarget.getBoundingClientRect()
                      )
                    }
                  >
                    <span className={styles.emailPickerValue}>
                      {emailCustomMode ? (
                        "Custom address"
                      ) : email ? (
                        <PrivateEmail>{email}</PrivateEmail>
                      ) : (
                        "Choose an email…"
                      )}
                    </span>
                    <ChevronDown size={14} aria-hidden="true" />
                  </button>
                )}
                {(validated.available_emails.length === 0 || emailCustomMode) && (
                  <input
                    id="pat-email"
                    ref={emailInputRef}
                    className={styles.input}
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="you@example.com"
                    spellCheck={false}
                    type="email"
                  />
                )}
                {validated.available_emails.length > 0 &&
                  (isAttributableEmail(email, validated) ? (
                    <div className={styles.emailPickerNote}>
                      {emailCustomMode
                        ? "Type any address, or reopen the menu to pick a linked one."
                        : `Pick one of your ${validated.available_emails.length} linked addresses, or choose a custom one from the menu.`}
                    </div>
                  ) : (
                    <div className={styles.attributionWarn}>
                      ⚠ <PrivateEmail>{email}</PrivateEmail> isn't linked to @
                      {validated.login} on {host} — commits made with it won't be
                      attributed to your account. Choose a listed address
                      (including the no-reply option) to be safe.
                    </div>
                  ))}
              </div>
            </>
          )}

          {emailPickerAnchor && validated && (
            <EmailPickerDropdown
              anchor={emailPickerAnchor}
              emails={validated.available_emails}
              selected={emailCustomMode ? "" : email}
              onSelect={(em) => {
                setEmail(em);
                setEmailCustomMode(false);
              }}
              onCustom={() => setEmailCustomMode(true)}
              onClose={() => setEmailPickerAnchor(null)}
            />
          )}

          {error && <div className={styles.error}>{error}</div>}
        </div>

        <div className={styles.actions}>
          {phase === "precheck-pending" ? (
            <button
              type="button"
              className={styles.btn}
              onClick={handleClose}
            >
              Cancel
            </button>
          ) : phase === "keyring-needs-setup" ? (
            <>
              <button
                type="button"
                className={styles.btn}
                onClick={handleClose}
              >
                Cancel
              </button>
              <button
                type="button"
                className={styles.btn}
                onClick={handleOpenKeyringDocs}
              >
                Show me how
              </button>
              <button
                type="button"
                className={styles.btn}
                onClick={handleOpenSeahorse}
                disabled={seahorseBusy}
              >
                {seahorseBusy ? "Opening…" : "Open Seahorse"}
              </button>
              <button
                type="button"
                className={styles.btn}
                onClick={handleRecheckKeyring}
              >
                Re-check
              </button>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary}`}
                onClick={handleRepairKeyring}
                disabled={repairBusy}
              >
                {repairBusy ? "Waiting for prompt…" : "Create / unlock keyring"}
              </button>
            </>
          ) : phase === "previewed" ? (
            <>
              <button
                type="button"
                className={styles.btn}
                onClick={() => {
                  setValidated(null);
                  setAuthSource(null);
                  setError(null);
                  setPhase("method-picker");
                }}
              >
                Back
              </button>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary}`}
                onClick={handleSignIn}
                disabled={!canSignIn}
              >
                Sign in
              </button>
            </>
          ) : phase === "method-picker" ? (
            <button
              type="button"
              className={styles.btn}
              onClick={handleClose}
            >
              Cancel
            </button>
          ) : phase === "userpass-enter" ? (
            <>
              <button
                type="button"
                className={styles.btn}
                onClick={() => setPhase("method-picker")}
              >
                Back
              </button>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary}`}
                onClick={handleValidateUserPass}
                disabled={!username.trim() || !password}
              >
                Validate
              </button>
            </>
          ) : phase === "oauth-waiting" || phase === "oauth-exchanging" ? (
            <button
              type="button"
              className={styles.btn}
              onClick={handleClose}
            >
              Cancel
            </button>
          ) : phase === "oauth-failed" || phase === "oauth-swap-warning" ? (
            <button
              type="button"
              className={styles.btn}
              onClick={handleClose}
            >
              Close
            </button>
          ) : (
            <>
              <button
                type="button"
                className={styles.btn}
                onClick={
                  initialPhase === "method-picker"
                    ? () => setPhase("method-picker")
                    : handleClose
                }
                disabled={phase === "validating"}
              >
                {initialPhase === "method-picker" ? "Back" : "Cancel"}
              </button>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary}`}
                onClick={handleValidatePat}
                disabled={phase === "validating" || token.trim().length === 0}
              >
                {phase === "validating" ? "Validating…" : "Validate"}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
