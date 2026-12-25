/**
 * Lane assignment for the commit graph.
 *
 * A pure function of (ordered commits, their parents) — no DOM, no React —
 * so it can be tested directly. That matters because the failure mode of a
 * graph is a picture that is subtly wrong rather than an error.
 *
 * The input must be in `git log` order: newest first, and a commit must
 * appear before its parents. That is what git gives us and what the history
 * list renders.
 *
 * The model is the standard one. Each lane holds the sha it is *waiting to
 * draw* — the commit that will eventually occupy it. Walking newest to
 * oldest, a commit takes the lane that was waiting for it (allocating one if
 * nothing was), hands that lane to its first parent, and gives any
 * additional parents lanes of their own. A topic branch therefore draws its
 * own diagonal back into the mainline at the row where it rejoins, rather
 * than every line converging at the merge commit.
 */

export interface GraphCommit {
  sha: string;
  parents: string[];
}

/**
 * Everything one row needs to draw itself, in lane indices. The renderer
 * treats a row as a box: lines enter at the top edge, leave at the bottom
 * edge, and the node sits at the vertical middle of its own lane.
 */
export interface GraphRow {
  /** Lane this commit's node sits in. */
  lane: number;
  /** Lanes occupied anywhere in this row — drives the gutter width. */
  width: number;
  /** Lanes drawn straight top-to-bottom, passing this commit by. */
  through: number[];
  /** Other lanes starting at this node: a diagonal out to the bottom edge,
   *  one per parent that did not inherit this commit's own lane.
   *
   *  There is deliberately no matching "merge in". A lane is never assigned
   *  a sha another lane is already waiting for, so two lanes cannot converge
   *  on one node from above — a topic branch instead draws its own diagonal
   *  back to the mainline at the row where it rejoins, which is how gitk and
   *  GitHub Desktop draw it too. */
  branchOut: number[];
  /** A vertical line from the top edge down into the node — something newer
   *  points at this commit in its own lane. False for the newest commit on
   *  a line, which starts here. */
  lineUp: boolean;
  /** A vertical line from the node down to the bottom edge — a parent
   *  continues in this commit's own lane. */
  lineDown: boolean;
  /** No parents at all: an actual root commit, drawn as a stub. Distinct
   *  from simply being the oldest row loaded, which still has `lineDown`. */
  terminal: boolean;
}

/**
 * Assign lanes. Returns one row per input commit, in the same order.
 *
 * `maxLanes` caps how wide the gutter can get. A pathological history — a
 * commit merging thirty topic branches at once — would otherwise produce a
 * gutter wider than the list itself. Past the cap, extra lanes share the
 * last column: a slightly wrong picture rather than an unusable one.
 */
export function assignLanes(commits: GraphCommit[], maxLanes = 12): GraphRow[] {
  // lanes[i] is the sha lane i is waiting for, or null when free.
  const lanes: (string | null)[] = [];
  const rows: GraphRow[] = [];

  const claim = (sha: string): number => {
    const existing = lanes.indexOf(sha);
    if (existing !== -1) return existing;
    const free = lanes.indexOf(null);
    if (free !== -1) {
      lanes[free] = sha;
      return free;
    }
    if (lanes.length >= maxLanes) {
      // Out of room. Overflow shares the last column — but only when it is
      // actually free. Overwriting an occupied slot would silently drop the
      // sha that lane was waiting for, so its line would descend into the
      // column and dead-end while the commit it belonged to reappeared
      // elsewhere with nothing arriving. Better to draw an honest stub in a
      // shared column than an invented connection.
      const last = maxLanes - 1;
      if (lanes[last] === null) lanes[last] = sha;
      return last;
    }
    lanes.push(sha);
    return lanes.length - 1;
  };

  for (const c of commits) {
    const before = lanes.slice();
    const lane = claim(c.sha);

    // Was something above already pointing at this commit's lane?
    const lineUp = before[lane] === c.sha;

    // Free the lane; it is re-assigned to a parent just below.
    for (let i = 0; i < lanes.length; i++) {
      if (lanes[i] === c.sha) lanes[i] = null;
    }

    const outgoing: number[] = [];
    if (c.parents.length > 0) {
      // The first parent keeps this commit's own lane when it can, which is
      // what holds a branch's mainline visually straight.
      const first = c.parents[0];
      if (lanes[lane] === null && lanes.indexOf(first) === -1) {
        lanes[lane] = first;
        outgoing.push(lane);
      } else {
        outgoing.push(claim(first));
      }
      for (const p of c.parents.slice(1)) outgoing.push(claim(p));
    }
    const lineDown = outgoing.includes(lane);
    const branchOut = outgoing.filter((o) => o !== lane);

    // Lanes that neither start nor end here just pass by.
    const through: number[] = [];
    for (let i = 0; i < Math.max(before.length, lanes.length); i++) {
      const wasBusy = before[i] != null && before[i] !== c.sha;
      const stillBusy = lanes[i] != null;
      if (wasBusy && stillBusy && i !== lane) through.push(i);
    }

    // Trailing free lanes shouldn't widen the gutter.
    while (lanes.length > 0 && lanes[lanes.length - 1] === null) lanes.pop();

    const width = Math.min(
      maxLanes,
      Math.max(
        lane + 1,
        lanes.length,
        before.length,
        ...through.map((t) => t + 1),
        ...branchOut.map((b) => b + 1)
      )
    );

    rows.push({
      lane,
      width,
      through,
      branchOut,
      lineUp,
      lineDown,
      terminal: c.parents.length === 0,
    });
  }

  return rows;
}

/**
 * How many distinct colours the graph cycles through. Kept small on purpose:
 * more colours make adjacent lanes harder to tell apart, not easier, and a
 * lane's *position* is the primary signal anyway.
 */
export const GRAPH_LANE_COLORS = 6;

/** Stable colour index for a lane. */
export function laneColor(lane: number): number {
  return lane % GRAPH_LANE_COLORS;
}
