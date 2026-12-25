import { useCallback, useEffect, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api, appErrorMessage } from "../../api";
import { usePullRequests } from "../../contexts/PullRequestContext";
import { useRepo } from "../../contexts/RepoContext";
import { useToast } from "../../contexts/ToastContext";
import { useUI } from "../../contexts/UIContext";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import { useEscapeKey } from "../../hooks/useEscapeKey";
import type { PrEnvelope, PrList, ProviderKind, PullRequest } from "../../types";
import { prNoun } from "../../utils/pullRequest";
import styles from "./PullRequests.module.css";

/** A PR on screen and the origin its list came from. Kept together because a
 * load still in flight can replace the list under the confirmation. */
interface Confirming {
  pr: PullRequest;
  expected: { host: string; kind: ProviderKind; repo: string };
}

function statusSentence(env: PrEnvelope<PrList>): string | null {
  switch (env.status) {
    case "ok":
      return null;
    case "no-account":
      return "Sign in to this host to list them here.";
    case "unsupported":
      return "Gitsktop has no API for this origin: the forge isn't one it speaks, or the remote is on a non-default port.";
    case "rate-limited":
      return `The forge's rate limit was reached. Try again in about ${Math.ceil((env.retry_after_secs ?? 60) / 60)} min.`;
    default:
      return env.message ?? "The forge couldn't be reached.";
  }
}

/**
 * The first page of origin's open PRs, each openable and checkable out. The
 * checkout confirmation replaces the list in place, so no modal stacks on a modal.
 *
 * Each opening is its own `PrListBody` instance, so no state can carry from one
 * repository to the next. It closes if the active repository changes, because
 * `useRepo` then describes a different one than the list does.
 */
export function PrListDialog() {
  const { prListPath: path, closePrList } = useUI();
  const { activeRepoPath } = useWorkspaces();
  const elsewhere = path !== null && path !== activeRepoPath;
  useEffect(() => {
    if (elsewhere) closePrList();
  }, [elsewhere, closePrList]);
  if (!path || elsewhere) return null;
  return <PrListBody key={path} path={path} />;
}

function PrListBody({ path }: { path: string }) {
  const { closePrList } = useUI();
  const { status, refreshAll } = useRepo();
  const { refresh } = usePullRequests();
  const { showInfo, showError, showGitError } = useToast();

  const [env, setEnv] = useState<PrEnvelope<PrList> | null>(null);
  const [loading, setLoading] = useState(false);
  const [confirming, setConfirming] = useState<Confirming | null>(null);
  const confirm = confirming?.pr ?? null;
  const [busy, setBusy] = useState(false);

  // False once this opening is over. `latestLoad` lets a Refresh beat a slower
  // request from the same opening.
  const opening = useRef(true);
  const latestLoad = useRef(0);
  useEffect(() => {
    opening.current = true;
    return () => {
      opening.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    const request = ++latestLoad.current;
    const current = () => opening.current && request === latestLoad.current;
    setLoading(true);
    try {
      const next = await api.listPrs(path);
      if (current()) setEnv(next);
    } catch (e) {
      if (current()) {
        setEnv({
          status: "error",
          data: null,
          retry_after_secs: null,
          message: appErrorMessage(e),
        });
      }
    } finally {
      if (current()) setLoading(false);
    }
  }, [path]);

  useEffect(() => {
    void load();
  }, [load]);

  useEscapeKey(!busy, () => {
    if (confirming) setConfirming(null);
    else closePrList();
  });

  const list = env?.data ?? null;
  const noun = prNoun(list?.provider_kind);
  const sentence = env ? statusSentence(env) : null;
  const dirty = status ? !status.working_tree_clean : false;

  const open = (url: string) => {
    void openUrl(url).catch((e) =>
      showError(`Couldn't open browser: ${appErrorMessage(e)}`)
    );
  };

  const checkout = async (action: "bring" | "leave") => {
    if (!confirming) return;
    const { pr, expected } = confirming;
    setBusy(true);
    try {
      const result = await api.checkoutPr(path, expected, pr.number, action);
      await refreshAll();
      void refresh(path);
      // Only this opening may close: a later one is a dialog nobody finished with.
      // The toast below still reports what happened.
      if (opening.current) closePrList();
      if (result.outcome === "carried_with_conflicts") {
        showError(
          `Some of your changes conflict with ${result.branch}. The conflicts are in the Changes list; your original changes are also kept in a stash.`
        );
      } else if (result.diverged) {
        showInfo(
          `${result.branch} has commits ${noun.short} #${pr.number} doesn't, so it was left as it is and may not match the ${noun.long}.`
        );
      } else if (result.behind_pr) {
        showInfo(
          `${noun.short} #${pr.number} has newer commits, but ${result.branch} has uncommitted changes, so it wasn't updated.`
        );
      } else if (result.outcome === "stashed_on_source") {
        showInfo(
          `Switched to ${result.branch}. Your changes are in a stash on ${status?.current_branch ?? "the previous branch"}.`
        );
      } else {
        showInfo(`Switched to ${result.branch}.`);
      }
    } catch (e) {
      if (opening.current) setBusy(false);
      showGitError(e, { prefix: `Couldn't check out #${pr.number}` });
    }
  };

  return (
    <div
      className={styles.backdrop}
      onClick={busy ? undefined : closePrList}
    >
      <div
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-labelledby="pr-list-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className={styles.header}>
          <h2 id="pr-list-title" className={styles.title}>
            {confirm
              ? `Check out ${noun.short} #${confirm.number}`
              : `Open ${noun.long}s`}
          </h2>
        </div>

        {confirm ? (
          <>
            <div className={styles.body}>
              <div className={styles.note}>{confirm.title}</div>
              <div className={styles.note}>
                Fetches this {noun.long} into a local branch named{" "}
                <span className={styles.mono}>pr/{confirm.number}</span> and
                switches to it. On the forge, its head is{" "}
                <span className={styles.mono}>{confirm.head_ref}</span>.
              </div>
              {confirm.is_fork && (
                <div className={styles.warning}>
                  This comes from a fork, so its code is from someone outside
                  this repository. Read it before you build or run it: build
                  scripts, git hooks a project asks you to install and test
                  suites all run as you.
                </div>
              )}
              {dirty && (
                <div className={styles.note}>
                  You have uncommitted changes. Leaving them keeps them in a
                  stash for {status?.current_branch ?? "this branch"}; bringing
                  them carries them onto the new branch.
                </div>
              )}
            </div>
            <div className={styles.footer}>
              <button
                type="button"
                className={styles.btn}
                disabled={busy}
                onClick={() => setConfirming(null)}
              >
                Back
              </button>
              {dirty ? (
                <>
                  <button
                    type="button"
                    className={styles.btn}
                    disabled={busy}
                    onClick={() => void checkout("leave")}
                  >
                    Leave changes and check out
                  </button>
                  <button
                    type="button"
                    className={`${styles.btn} ${styles.btnPrimary}`}
                    disabled={busy}
                    onClick={() => void checkout("bring")}
                  >
                    Bring changes
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnPrimary}`}
                  disabled={busy}
                  onClick={() => void checkout("bring")}
                >
                  {busy ? "Checking out…" : "Check out"}
                </button>
              )}
            </div>
          </>
        ) : (
          <>
            <div className={styles.body}>
              {loading && !env && <div className={styles.note}>Loading…</div>}
              {sentence && <div className={styles.notice}>{sentence}</div>}
              {list && list.prs.length === 0 && (
                <div className={styles.note}>
                  Nothing open on {list.host}.
                </div>
              )}
              {list && list.prs.length > 0 && (
                <div className={styles.list}>
                  {list.prs.map((pr) => (
                    <div className={styles.item} key={pr.number}>
                      <div className={styles.itemMain}>
                        <div className={styles.itemTitle} title={pr.title}>
                          #{pr.number} {pr.title}
                        </div>
                        <div className={styles.itemMeta}>
                          {pr.draft && <span className={styles.badge}>draft</span>}
                          {pr.is_fork && <span className={styles.badge}>fork</span>}
                          <span className={styles.mono}>
                            {pr.head_ref} → {pr.base_ref}
                          </span>
                          {pr.author && <> by {pr.author}</>}
                        </div>
                      </div>
                      {pr.url && (
                        <button
                          type="button"
                          className={styles.btn}
                          onClick={() => open(pr.url!)}
                        >
                          Open
                        </button>
                      )}
                      <button
                        type="button"
                        className={styles.btn}
                        onClick={() =>
                          setConfirming({
                            pr,
                            expected: {
                              host: list.host,
                              kind: list.provider_kind,
                              repo: list.repo_path,
                            },
                          })
                        }
                      >
                        Check out
                      </button>
                    </div>
                  ))}
                </div>
              )}
              {list?.maybe_more && (
                <div className={styles.note}>
                  Showing the first {list.prs.length}. There may be more on the
                  forge.
                </div>
              )}
            </div>
            <div className={styles.footer}>
              <button
                type="button"
                className={styles.btn}
                disabled={loading}
                onClick={() => void load()}
              >
                {loading ? "Refreshing…" : "Refresh"}
              </button>
              <button type="button" className={styles.btn} onClick={closePrList}>
                Close
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
