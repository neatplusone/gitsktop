import { useWorkspaces } from "../../contexts/WorkspaceContext";
import { useToast } from "../../contexts/ToastContext";
import { joinRepoPath } from "../../utils/path";
import { appErrorMessage } from "../../api";
import type { GitlinkChange } from "../../utils/gitlink";
import styles from "./DiffView.module.css";

const short = (sha: string | null) => (sha ? sha.slice(0, 10) : "none");

/** What a submodule's diff means. Git prints it as two "Subproject commit" lines,
 *  which read as text but can't be staged or searched as text. */
export function GitlinkCard({ path, change }: { path: string; change: GitlinkChange }) {
  const { activeRepoPath, activeWorkspace, addRepoToActiveWorkspace, openRepo } = useWorkspaces();
  const { showError } = useToast();

  const open = async () => {
    if (!activeRepoPath || !activeWorkspace) return;
    const full = joinRepoPath(activeRepoPath, path);
    try {
      await addRepoToActiveWorkspace(full);
      await openRepo(activeWorkspace.id, full);
    } catch (e) {
      showError(`Couldn't open the submodule: ${appErrorMessage(e)}`);
    }
  };

  return (
    <div className={styles.binary}>
      <div>
        Submodule <code>{path}</code>
      </div>
      <div>
        <code>{short(change.oldSha)}</code> → <code>{short(change.newSha)}</code>
        {change.dirty && " (with uncommitted changes inside)"}
      </div>
      <button type="button" className={styles.hunkAction} onClick={() => void open()}>
        Open
      </button>
    </div>
  );
}
