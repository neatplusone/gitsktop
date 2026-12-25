import { ArrowDown, ArrowUp, GitBranch } from "lucide-react";
import type { RepoStatus } from "../../types";
import { operationLabel } from "../../utils/operationLabels";
import styles from "./RepoStatusBadges.module.css";

/**
 * The at-a-glance state of one repository: which branch, how far it has
 * drifted from its upstream, and whether anything is uncommitted.
 *
 * Ordered by how often it changes what you do next. The dirty dot comes
 * first because uncommitted work is the thing you most need to be reminded
 * of before switching away; then divergence, which tells you whether to
 * push or pull; then the branch, which is context rather than a prompt.
 *
 * Everything that is zero, clean or absent renders nothing at all. A sidebar
 * where every row carries a "0 ahead, 0 behind, clean" badge is a sidebar
 * where the one row that needs attention no longer stands out, so the quiet
 * state is deliberately silent.
 */
export function RepoStatusBadges({
  status,
  /** Some layouts already name the branch elsewhere on the row. */
  showBranch = true,
}: {
  status: RepoStatus | null | undefined;
  showBranch?: boolean;
}) {
  if (!status) return null;

  const { ahead, behind, has_conflicts, detached_head } = status;
  const dirty = !status.working_tree_clean;
  const branch = detached_head ? "detached" : (status.current_branch ?? null);

  // An operation left paused outranks everything: the repository is not in a
  // state you can just start working in, and it is the state most likely to
  // have been forgotten about, since the reason it is paused was usually a
  // conflict in a *different* repository's window.
  const paused = status.operation ? operationLabel(status.operation.kind) : null;

  const parts: string[] = [];
  if (paused) parts.push(paused);
  if (has_conflicts) parts.push("has conflicts to resolve");
  else if (dirty) parts.push("uncommitted changes");
  if (ahead) parts.push(`${ahead} to push`);
  if (behind) parts.push(`${behind} to pull`);
  if (branch) parts.push(`on ${branch}`);
  if (!parts.length) parts.push("clean, up to date");

  return (
    <>
      {/* A paused operation or a conflict outranks plain dirtiness — both are
          states you cannot commit out of without acting first, so they take
          the dot's place rather than crowding in beside it. */}
      {paused || has_conflicts ? (
        <span
          className={styles.conflict}
          title={paused ? `Paused mid-${paused}` : "Conflicts to resolve"}
          aria-label={paused ? `Paused mid-${paused}` : "Has conflicts"}
        >
          !
        </span>
      ) : (
        dirty && (
          <span
            className={styles.dirty}
            title="Uncommitted changes"
            aria-label="Uncommitted changes"
          />
        )
      )}

      {(ahead > 0 || behind > 0) && (
        <span className={styles.divergence} title={parts.join(", ")}>
          {ahead > 0 && (
            <span className={styles.count}>
              <ArrowUp size={9} strokeWidth={2.4} aria-hidden="true" />
              {ahead}
            </span>
          )}
          {behind > 0 && (
            <span className={styles.count}>
              <ArrowDown size={9} strokeWidth={2.4} aria-hidden="true" />
              {behind}
            </span>
          )}
        </span>
      )}

      {showBranch && branch && (
        <span
          className={`${styles.branch} ${detached_head ? styles.detached : ""}`}
          title={parts.join(", ")}
        >
          <GitBranch size={9} strokeWidth={2} aria-hidden="true" />
          <span className={styles.branchName}>{branch}</span>
        </span>
      )}
    </>
  );
}
