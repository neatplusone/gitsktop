import { Archive, GitFork, Lock } from "lucide-react";
import { useRepoVisibility } from "../../contexts/RepoVisibilityContext";
import styles from "./RepoVisibilityBadges.module.css";

/** Small private / fork / archived icon badges for a repo, sourced from its
 *  provider. Renders nothing for public repos or when visibility can't be
 *  determined (no linked account / unsupported / still loading). */
export function RepoVisibilityBadges({ path }: { path: string }) {
  const vis = useRepoVisibility(path);
  if (!vis || vis === "loading") return null;
  if (!vis.private && !vis.fork && !vis.archived) return null;
  return (
    <span className={styles.badges}>
      {vis.private && (
        <span className={styles.icon} title="Private repository">
          <Lock size={12} strokeWidth={1.8} aria-hidden="true" />
        </span>
      )}
      {vis.fork && (
        <span className={styles.icon} title="Fork">
          <GitFork size={12} strokeWidth={1.8} aria-hidden="true" />
        </span>
      )}
      {vis.archived && (
        <span className={`${styles.icon} ${styles.archived}`} title="Archived">
          <Archive size={12} strokeWidth={1.8} aria-hidden="true" />
        </span>
      )}
    </span>
  );
}
