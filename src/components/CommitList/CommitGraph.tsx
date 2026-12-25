import type { GraphRow } from "../../utils/commitGraph";
import { laneColor } from "../../utils/commitGraph";
import styles from "./CommitGraph.module.css";

/** Horizontal distance between lane centres, in px. */
const LANE_W = 12;
/** Left padding before the first lane centre. */
const PAD = 7;
/** Node radius. Merges get a slightly larger one — a merge is a landmark
 *  when you are scanning, so it earns the extra weight. */
const R = 3.5;
const R_MERGE = 4.5;

function x(lane: number): number {
  return PAD + lane * LANE_W;
}

/**
 * The graph gutter for one commit row.
 *
 * Drawn per row rather than as one tall SVG over the whole list, because
 * rows are not a fixed height — a commit with co-authors is taller. Vertical
 * positions are therefore percentages (`0`, `50%`, `100%`) which stretch
 * with whatever height the row ends up being, while horizontal positions are
 * pixels so lane spacing stays constant.
 *
 * `preserveAspectRatio` is deliberately not used: there is no viewBox, so
 * nothing scales and the node stays a circle at any row height.
 */
export function CommitGraph({
  row,
  isMerge,
  dimmed,
}: {
  row: GraphRow;
  isMerge: boolean;
  /** Search results are not a contiguous history, so the lines between rows
   *  would be lies. The gutter still reserves its width and shows the node,
   *  which keeps rows aligned when the view switches back. */
  dimmed?: boolean;
}) {
  const width = x(Math.max(row.width - 1, 0)) + PAD;
  const nodeX = x(row.lane);
  const color = `var(--graph-lane-${laneColor(row.lane)})`;

  return (
    <svg
      className={`${styles.graph} ${dimmed ? styles.dimmed : ""}`}
      width={width}
      height="100%"
      aria-hidden="true"
      focusable="false"
    >
      {!dimmed &&
        row.through.map((lane) => (
          <line
            key={`t${lane}`}
            x1={x(lane)}
            y1="0"
            x2={x(lane)}
            y2="100%"
            stroke={`var(--graph-lane-${laneColor(lane)})`}
            strokeWidth="1.5"
          />
        ))}

      {!dimmed && row.lineUp && (
        <line
          x1={nodeX}
          y1="0"
          x2={nodeX}
          y2="50%"
          stroke={color}
          strokeWidth="1.5"
        />
      )}

      {!dimmed && row.lineDown && (
        <line
          x1={nodeX}
          y1="50%"
          x2={nodeX}
          y2="100%"
          stroke={color}
          strokeWidth="1.5"
        />
      )}

      {!dimmed &&
        row.branchOut.map((lane) => (
          // A parent that took a lane of its own. The line leaves the node
          // and lands on that lane at the row's bottom edge, which is where
          // the next row picks it up.
          <line
            key={`b${lane}`}
            x1={nodeX}
            y1="50%"
            x2={x(lane)}
            y2="100%"
            stroke={`var(--graph-lane-${laneColor(lane)})`}
            strokeWidth="1.5"
          />
        ))}

      {/* A merge is drawn hollow and slightly larger, so it reads as a
          landmark at a glance rather than relying on size alone. */}
      <circle
        cx={nodeX}
        cy="50%"
        r={isMerge ? R_MERGE : R}
        fill={isMerge ? "var(--bg)" : dimmed ? "var(--text-muted)" : color}
        stroke={isMerge ? (dimmed ? "var(--text-muted)" : color) : undefined}
        strokeWidth={isMerge ? 2 : undefined}
      />
    </svg>
  );
}

/** Gutter width for a row, so the list can reserve space consistently. */
export function graphWidth(row: GraphRow): number {
  return x(Math.max(row.width - 1, 0)) + PAD;
}
