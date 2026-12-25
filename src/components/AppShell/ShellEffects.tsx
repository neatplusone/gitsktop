import { useEffect, useRef } from "react";
import { api, appErrorMessage } from "../../api";
import { usePreferences } from "../../contexts/PreferencesContext";
import { usePullRequests } from "../../contexts/PullRequestContext";
import { useRepo } from "../../contexts/RepoContext";
import { useToast } from "../../contexts/ToastContext";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import { basename } from "../../utils/path";
import {
  checksNotice,
  longOpNotice,
  type ChecksSnapshot,
  type Notice,
} from "../../utils/shellNotifications";

const HEARTBEAT_MS = 5_000;

/** Renders nothing: the heartbeat for the webview watchdog, and desktop notifications. */
export function ShellEffects() {
  useEffect(() => {
    const beat = () => void api.webviewHeartbeat().catch(() => {});
    beat();
    const id = window.setInterval(beat, HEARTBEAT_MS);
    return () => window.clearInterval(id);
  }, []);

  const { prefs } = usePreferences();
  const { showError } = useToast();
  const { activeRepoPath } = useWorkspaces();
  const { networkOp, networkError } = useRepo();
  const { active } = usePullRequests();
  const enabled = prefs.notifications_enabled;

  const reportedFailure = useRef(false);
  const send = (notice: Notice | null) => {
    if (!enabled || !notice) return;
    api.showNotification(notice.title, notice.body).catch((e) => {
      // Once: a machine with no notification daemon would otherwise repeat this
      // on every push. Options has a test button for finding out why.
      if (reportedFailure.current) return;
      reportedFailure.current = true;
      showError(appErrorMessage(e));
    });
  };

  const opStart = useRef<{ op: string; at: number; repo: string } | null>(null);
  useEffect(() => {
    if (networkOp) {
      opStart.current ??= {
        op: networkOp,
        at: Date.now(),
        repo: activeRepoPath ? basename(activeRepoPath) : "",
      };
      return;
    }
    const started = opStart.current;
    opStart.current = null;
    if (started) {
      send(
        longOpNotice(
          started.op,
          Date.now() - started.at,
          document.hasFocus(),
          networkError !== null,
          started.repo
        )
      );
    }
    // Runs on the transition. The error is read as it stands when the op ends.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [networkOp]);

  const checksPrev = useRef<ChecksSnapshot | null>(null);
  const pr = active.current;
  const checks = active.checks;
  const key = `${activeRepoPath}#${pr?.number ?? ""}@${checks?.sha ?? ""}`;
  useEffect(() => {
    const next: ChecksSnapshot = { key, state: checks?.state ?? null };
    const label = pr ? `#${pr.number} ${pr.title}` : "";
    send(checksNotice(checksPrev.current, next, document.hasFocus(), label));
    checksPrev.current = next;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, checks?.state]);

  return null;
}
