import { GitPullRequest } from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { appErrorMessage } from "../../api";
import { usePullRequests } from "../../contexts/PullRequestContext";
import { useRepo } from "../../contexts/RepoContext";
import { useToast } from "../../contexts/ToastContext";
import { useUI } from "../../contexts/UIContext";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import { checksSummary, prNoun } from "../../utils/pullRequest";
import toolbar from "../Toolbar/Toolbar.module.css";
import styles from "./PullRequests.module.css";

/**
 * The current branch's PR and checks. Renders nothing unless the forge answered,
 * so a repository with no account shows no broken control: the Branch menu still
 * reaches the dialogs, which do explain.
 */
export function PrIndicator() {
  const { activeRepoPath } = useWorkspaces();
  const { status } = useRepo();
  const { active } = usePullRequests();
  const { openCreatePr, openPrList } = useUI();
  const { showError } = useToast();

  if (!activeRepoPath || active.status === null) return null;
  const noun = prNoun(active.kind);
  const pr = active.current;

  if (!pr) {
    if (
      active.status !== "ok" ||
      !status?.current_branch ||
      status.detached_head ||
      status.operation
    ) {
      return null;
    }
    return (
      <button
        type="button"
        className={toolbar.action}
        title={`Create a ${noun.long} for ${status.current_branch}`}
        onClick={() => openCreatePr(activeRepoPath)}
      >
        <GitPullRequest size={14} strokeWidth={1.6} aria-hidden="true" />
        <span style={{ marginLeft: 4 }}>Create {noun.short}</span>
      </button>
    );
  }

  const checks = active.checks;
  const summary = checksSummary(checks);
  const title = [
    `${noun.short} #${pr.number}${pr.draft ? " (draft)" : ""}${pr.state === "open" ? "" : ` (${pr.state})`}: ${pr.title}`,
    summary,
    pr.url ? "Click to open in your browser" : `Click to list ${noun.long}s`,
  ]
    .filter(Boolean)
    .join("\n");

  return (
    <button
      type="button"
      className={toolbar.action}
      title={title}
      onClick={() => {
        if (!pr.url) {
          openPrList(activeRepoPath);
          return;
        }
        void openUrl(pr.url).catch((e) =>
          showError(`Couldn't open browser: ${appErrorMessage(e)}`)
        );
      }}
    >
      <GitPullRequest size={14} strokeWidth={1.6} aria-hidden="true" />
      <span style={{ marginLeft: 4 }}>#{pr.number}</span>
      {checks && checks.state !== "none" && (
        <span
          className={styles.dot}
          data-state={checks.state}
          role="img"
          aria-label={summary}
        />
      )}
    </button>
  );
}
