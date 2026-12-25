import { useCallback, useEffect, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api, appErrorMessage, parseAppError } from "../../api";
import { usePullRequests } from "../../contexts/PullRequestContext";
import { useRepo } from "../../contexts/RepoContext";
import { useToast } from "../../contexts/ToastContext";
import { useUI } from "../../contexts/UIContext";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import { useEscapeKey } from "../../hooks/useEscapeKey";
import type { PrCreateContext } from "../../types";
import { createBlockedReason, prNoun } from "../../utils/pullRequest";
import { AuthRecoveryActions } from "../AuthRecoveryActions/AuthRecoveryActions";
import { PrivateEmail } from "../PrivateEmail/PrivateEmail";
import { TextBox } from "../TextBox/TextBox";
import styles from "./PullRequests.module.css";

/** Why the API can't do this, in a sentence. Null when it can. */
function apiUnavailable(ctx: PrCreateContext, noun: string): string | null {
  switch (ctx.api) {
    case "ok":
      return null;
    case "no-account":
      return `No signed-in account for ${ctx.host ?? "this host"}, so this can only be created in the browser.`;
    case "rate-limited":
      return `The forge's rate limit was reached. Try again in about ${Math.ceil((ctx.retry_after_secs ?? 60) / 60)} min, or use the browser.`;
    default:
      return `Gitsktop can't create a ${noun} for this origin: the forge has no API it speaks, or the remote is on a non-default port.`;
  }
}

/**
 * Create a PR for a branch already on origin. Nothing happens without a click on
 * Create, and Create never pushes: unpushed work is shown here, with pushing as a
 * separate button. The forge's API is told what the dialog showed.
 *
 * Each opening is its own `CreatePrForm` instance, so no state can carry from one
 * repository to the next. It closes if the active repository changes, because
 * `useRepo`, and so the Push button, then belong to a different one.
 */
export function CreatePrDialog() {
  const { createPrPath: path, closeCreatePr } = useUI();
  const { activeRepoPath } = useWorkspaces();
  const elsewhere = path !== null && path !== activeRepoPath;
  useEffect(() => {
    if (elsewhere) closeCreatePr();
  }, [elsewhere, closeCreatePr]);
  if (!path || elsewhere) return null;
  return <CreatePrForm key={path} path={path} />;
}

function CreatePrForm({ path }: { path: string }) {
  const { closeCreatePr } = useUI();
  const { doPush, networkOp, status, commits } = useRepo();
  const { refresh } = usePullRequests();
  const { showInfo, showError } = useToast();

  const [ctx, setCtx] = useState<PrCreateContext | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Seeded once per opening: a refresh must not retype what's being edited.
  const [title, setTitle] = useState(
    () => commits[0]?.message.split("\n")[0] ?? ""
  );
  const [body, setBody] = useState("");
  const [base, setBase] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [authHost, setAuthHost] = useState<string | null>(null);
  const [authHint, setAuthHint] = useState<"insufficient_scope" | undefined>();

  const pushing = networkOp === "push";

  // False once this opening is over. `latestLoad` lets a reload beat a slower
  // request from the same opening, and the first load to land seeds the target
  // branch, whichever one that is.
  const opening = useRef(true);
  const latestLoad = useRef(0);
  const baseSeeded = useRef(false);
  useEffect(() => {
    opening.current = true;
    return () => {
      opening.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    const request = ++latestLoad.current;
    const current = () => opening.current && request === latestLoad.current;
    try {
      const next = await api.prepareCreatePr(path);
      if (!current()) return;
      setCtx(next);
      setLoadError(null);
      if (!baseSeeded.current) {
        baseSeeded.current = true;
        setBase(next.default_base ?? "");
      }
    } catch (e) {
      if (current()) setLoadError(appErrorMessage(e));
    }
  }, [path]);

  const ahead = status?.ahead;
  const upstream = status?.upstream;
  const pushKey = `${ahead}|${upstream}`;
  const loadedKey = useRef(pushKey);

  useEffect(() => {
    void load();
  }, [load]);

  // A finished push can change whether the branch is on origin. Keep the fields.
  // Keyed, because opening already loaded and each load is an API call.
  useEffect(() => {
    if (pushing || loadedKey.current === pushKey) return;
    loadedKey.current = pushKey;
    void load();
  }, [pushing, pushKey, load]);

  useEscapeKey(!busy, closeCreatePr);

  const noun = prNoun(ctx?.provider_kind);
  const unavailable = ctx ? apiUnavailable(ctx, noun.long) : null;
  const blocked = ctx
    ? createBlockedReason({
        title,
        base,
        head: ctx.head,
        localBranch: ctx.local_branch,
      })
    : "Loading…";

  const openInBrowser = async () => {
    try {
      const url = await api.prCompareUrl(
        path,
        base.trim(),
        ctx?.head ?? ctx?.local_branch ?? ""
      );
      if (!opening.current) return;
      if (url) await openUrl(url);
      else setError("No browser address is known for this origin.");
    } catch (e) {
      if (opening.current) setError(appErrorMessage(e));
    }
  };

  const create = async () => {
    if (!ctx?.head || !ctx.repo_path || !ctx.host || !ctx.provider_kind || blocked) {
      return;
    }
    setBusy(true);
    setError(null);
    setAuthHost(null);
    try {
      const pr = await api.createPr(
        path,
        { host: ctx.host, kind: ctx.provider_kind, repo: ctx.repo_path },
        ctx.head,
        base.trim(),
        title.trim(),
        body
      );
      void refresh(path);
      // Only this opening may close: a later one is a dialog nobody finished with.
      // The toast below still reports what happened.
      if (opening.current) closeCreatePr();
      const url = pr.url;
      showInfo(
        `Created ${noun.short} #${pr.number}.`,
        url
          ? {
              label: "Open",
              onClick: () => {
                void openUrl(url).catch((e) =>
                  showError(`Couldn't open browser: ${appErrorMessage(e)}`)
                );
              },
            }
          : undefined
      );
    } catch (e) {
      // The form that would show this is gone, and it mustn't vanish unsaid.
      if (!opening.current) {
        showError(`Couldn't create the ${noun.long}: ${appErrorMessage(e)}`);
        return;
      }
      const parsed = parseAppError(e);
      if (parsed.kind === "api_auth" || parsed.kind === "oauth_invalid_grant") {
        setAuthHost(parsed.host ?? ctx.host);
        setAuthHint(
          parsed.kind === "api_auth" && parsed.hint === "insufficient_scope"
            ? "insufficient_scope"
            : undefined
        );
      }
      setError(appErrorMessage(e));
    } finally {
      if (opening.current) setBusy(false);
    }
  };

  return (
    <div className={styles.backdrop} onClick={busy ? undefined : closeCreatePr}>
      <div
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-labelledby="create-pr-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className={styles.header}>
          <h2 id="create-pr-title" className={styles.title}>
            Create {noun.long}
          </h2>
        </div>
        <div className={styles.body}>
          {loadError && <div className={styles.error}>{loadError}</div>}
          {ctx && (
            <>
              <div className={styles.note}>
                {ctx.repo_path && (
                  <>
                    On <span className={styles.mono}>{ctx.repo_path}</span> at{" "}
                    {ctx.host}
                  </>
                )}
                {ctx.account_name && <>, as {ctx.account_name}</>}
                {ctx.account_email && (
                  <>
                    {" "}
                    (<PrivateEmail>{ctx.account_email}</PrivateEmail>)
                  </>
                )}
              </div>

              {unavailable && <div className={styles.notice}>{unavailable}</div>}

              {ctx.local_branch && !ctx.head && (
                <div className={styles.notice}>
                  <span>
                    <span className={styles.mono}>{ctx.local_branch}</span>{" "}
                    isn't on origin yet.
                  </span>
                  <button
                    type="button"
                    className={styles.btn}
                    disabled={pushing || busy}
                    onClick={() => void doPush()}
                  >
                    {pushing ? "Pushing…" : "Push"}
                  </button>
                </div>
              )}
              {ctx.head && ctx.ahead > 0 && (
                <div className={styles.notice}>
                  <span>
                    {ctx.ahead === 1
                      ? "1 commit isn't pushed"
                      : `${ctx.ahead} commits aren't pushed`}{" "}
                    and won't be part of this until it is.
                  </span>
                  <button
                    type="button"
                    className={styles.btn}
                    disabled={pushing || busy}
                    onClick={() => void doPush()}
                  >
                    {pushing ? "Pushing…" : "Push"}
                  </button>
                </div>
              )}

              <div className={styles.row}>
                <label className={styles.label} htmlFor="create-pr-head">
                  From
                </label>
                <span id="create-pr-head" className={styles.mono}>
                  {ctx.head ?? ctx.local_branch ?? "(detached HEAD)"}
                </span>
              </div>
              <div className={styles.row}>
                <label className={styles.label} htmlFor="create-pr-base">
                  Into
                </label>
                <TextBox
                  id="create-pr-base"
                  className={styles.input}
                  value={base}
                  onValueChange={setBase}
                  spellCheck={false}
                />
              </div>
              <div className={styles.row}>
                <label className={styles.label} htmlFor="create-pr-name">
                  Title
                </label>
                <TextBox
                  id="create-pr-name"
                  className={styles.input}
                  value={title}
                  onValueChange={setTitle}
                  autoFocus
                />
              </div>
              <div className={`${styles.row} ${styles.rowTop}`}>
                <label className={styles.label} htmlFor="create-pr-body">
                  Description
                </label>
                <textarea
                  id="create-pr-body"
                  className={styles.textarea}
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                />
              </div>

              {blocked && <div className={styles.note}>{blocked}</div>}
              {error && <div className={styles.error}>{error}</div>}
              {authHost && (
                <AuthRecoveryActions
                  remoteUrl={`https://${authHost}/`}
                  hint={authHint}
                  repoPath={path}
                />
              )}
            </>
          )}
        </div>
        <div className={styles.footer}>
          {ctx?.browser_available && (
            <button
              type="button"
              className={styles.btn}
              disabled={busy || !base.trim()}
              onClick={() => void openInBrowser()}
            >
              Open in browser
            </button>
          )}
          <span className={styles.footerSpacer} />
          <button
            type="button"
            className={styles.btn}
            disabled={busy}
            onClick={closeCreatePr}
          >
            Cancel
          </button>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnPrimary}`}
            disabled={busy || !!blocked || !!unavailable || pushing}
            onClick={() => void create()}
          >
            {busy ? "Creating…" : "Create"}
          </button>
        </div>
      </div>
    </div>
  );
}
