import type {
  BulkAddOrchestrator,
  BulkAddRowInput,
  BulkAddRowState,
} from "../../hooks/useBulkAddOrchestrator";
import styles from "./BulkAddDialog.module.css";

interface Props {
  rows: BulkAddRowInput[];
  orchestrator: BulkAddOrchestrator;
}

function statusLabel(s: BulkAddRowState): {
  text: string;
  toneClass: string;
} {
  switch (s.status) {
    case "queued":
      return { text: "Queued", toneClass: "" };
    case "cloning": {
      const p = s.progress;
      if (!p) return { text: "Cloning…", toneClass: "" };
      const phase = humanPhase(p.phase);
      if (p.received_text) {
        return {
          text: `${phase} · ${p.received_text}${p.bytes_per_sec_text ? ` · ${p.bytes_per_sec_text}` : ""}`,
          toneClass: "",
        };
      }
      if (p.value != null && p.total != null) {
        return {
          text: `${phase} · ${p.value.toLocaleString()} / ${p.total.toLocaleString()}`,
          toneClass: "",
        };
      }
      return { text: phase, toneClass: "" };
    }
    case "registering":
      return { text: "Adding to workspace…", toneClass: "" };
    case "done":
      return {
        text: s.alreadyInWorkspace
          ? "Done (already in workspace)"
          : "Added to workspace",
        toneClass: styles.bulkRowSubOk,
      };
    case "failed":
      return {
        text: s.errorReason ?? "Failed",
        toneClass: styles.bulkRowSubFail,
      };
    case "cancelled":
      return { text: "Cancelled", toneClass: "" };
    case "skipped":
      return { text: "Skipped", toneClass: "" };
    case "auth_paused":
      return {
        text: "Paused — re-authenticate to resume",
        toneClass: styles.bulkRowSubFail,
      };
    case "disk_paused":
      return {
        text: "Paused — disk full",
        toneClass: styles.bulkRowSubFail,
      };
  }
}

function humanPhase(phase: string): string {
  switch (phase) {
    case "connecting":
      return "Connecting";
    case "counting":
      return "Counting objects";
    case "enumerating":
      return "Enumerating objects";
    case "compressing":
      return "Compressing objects";
    case "receiving":
      return "Receiving objects";
    case "resolving":
      return "Resolving deltas";
    case "checking-out":
      return "Checking out files";
    default:
      return phase;
  }
}

function dotClass(status: BulkAddRowState["status"]): string {
  switch (status) {
    case "queued":
      return styles.statusDotQueued;
    case "cloning":
      return styles.statusDotCloning;
    case "registering":
      return styles.statusDotRegistering;
    case "done":
      return styles.statusDotDone;
    case "failed":
      return styles.statusDotFailed;
    case "cancelled":
    case "skipped":
      return styles.statusDotCancelled;
    case "auth_paused":
    case "disk_paused":
      return styles.statusDotPaused;
  }
}

export function BulkRowList({ rows, orchestrator }: Props) {
  return (
    <div className={styles.bulkRowList}>
      {rows.map((row) => {
        const st = orchestrator.states.get(row.key) ?? { status: "queued" as const };
        const { text, toneClass } = statusLabel(st);
        const overall = st.progress?.overall_percent ?? null;
        const indeterminate =
          st.status === "cloning" &&
          (overall === null ||
            ["connecting", "counting", "enumerating"].includes(st.progress?.phase ?? ""));
        const sub =
          row.source.kind === "clone"
            ? row.source.url
            : row.source.path;
        const canCancelRow =
          st.status === "queued" ||
          st.status === "cloning" ||
          st.status === "auth_paused" ||
          st.status === "disk_paused";
        const canRetryRow =
          st.status === "failed" ||
          st.status === "cancelled" ||
          st.status === "auth_paused" ||
          st.status === "disk_paused";
        return (
          <div key={row.key} className={styles.bulkRow}>
            <div
              className={`${styles.statusDot} ${dotClass(st.status)}`}
              aria-hidden="true"
            />
            <div className={styles.bulkRowMain}>
              <span className={styles.bulkRowTitle} title={row.displayName}>
                {row.displayName}
              </span>
              <span className={styles.bulkRowSub} title={sub}>
                {sub}
              </span>
              <span className={`${styles.bulkRowSub} ${toneClass}`}>
                {text}
              </span>
              {st.status === "cloning" && (
                <div
                  className={`${styles.miniBar} ${indeterminate ? styles.miniBarIndeterminate : ""}`}
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={overall ?? undefined}
                >
                  <div
                    className={styles.miniBarFill}
                    style={{ width: indeterminate ? "30%" : `${overall ?? 0}%` }}
                  />
                </div>
              )}
            </div>
            <div style={{ display: "flex", gap: 4 }}>
              {canRetryRow && (
                <button
                  type="button"
                  className={styles.smallBtn}
                  onClick={() => orchestrator.retryRow(row.key)}
                  title="Re-queue this row"
                >
                  Retry
                </button>
              )}
              {canCancelRow && (
                <button
                  type="button"
                  className={styles.smallBtn}
                  onClick={() => void orchestrator.cancelRow(row.key)}
                  title="Cancel this row"
                >
                  Cancel
                </button>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
