import { useEffect, useState } from "react";
import { api, appErrorMessage } from "../../api";
import { useRepo } from "../../contexts/RepoContext";
import { useToast } from "../../contexts/ToastContext";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import type { TutorialState } from "../../types";
import { currentStep, tutorialSteps } from "../../utils/tutorialSteps";
import styles from "./AppShell.module.css";

/** Shows only in a repository the tutorial created. Re-reads whenever the status
 *  changes, so progress follows the repository rather than clicks in this panel. */
export function TutorialPanel() {
  const { activeRepoPath } = useWorkspaces();
  const { status } = useRepo();
  const { showError } = useToast();
  const [state, setState] = useState<TutorialState | null>(null);

  useEffect(() => {
    if (!activeRepoPath) {
      setState(null);
      return;
    }
    let cancelled = false;
    api
      .tutorialState(activeRepoPath)
      .then((s) => {
        if (!cancelled) setState(s);
      })
      .catch(() => {
        // Not readable as a tutorial means not a tutorial. The rest of the app
        // already has its own report of a repository it can't read.
        if (!cancelled) setState(null);
      });
    return () => {
      cancelled = true;
    };
  }, [activeRepoPath, status]);

  if (!state?.is_tutorial || !activeRepoPath) return null;
  const steps = tutorialSteps(state);
  const at = currentStep(steps);
  const end = () => {
    api
      .endTutorial(activeRepoPath)
      .then(() => setState(null))
      .catch((e) => showError(`Couldn't end the tutorial: ${appErrorMessage(e)}`));
  };

  return (
    <div className={styles.tutorial} role="status">
      <div className={styles.tutorialHead}>
        <span>
          {at === null ? (
            <span className={styles.tutorialTitle}>
              That's the whole loop: change, commit, branch, merge.
            </span>
          ) : (
            <>
              <span className={styles.tutorialProgress}>
                Step {at + 1} of {steps.length}
              </span>
              <span className={styles.tutorialTitle}>{steps[at].title}</span>
            </>
          )}
        </span>
        <button type="button" className={styles.btn} onClick={end}>
          {at === null ? "Finish" : "End tutorial"}
        </button>
      </div>
      <div className={styles.hint}>
        {at === null
          ? "This folder is yours now. Keep it to practise in, or delete it."
          : steps[at].detail}
      </div>
    </div>
  );
}
