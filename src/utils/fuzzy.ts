/// Small fuzzy subsequence matcher for filter boxes (branch names, repo
/// names). Greedy left-to-right: every query character must appear in order
/// in the text. Scoring rewards matches that land at the start, right after a
/// separator (`/ - _ .`), or in a consecutive run, so "mn" ranks `main` above
/// `dev/mono` and "feat" highlights the leading run rather than scattered
/// letters. Case-insensitive. Not a full Smith-Waterman — greedy is plenty
/// for short ref names and stays O(n).

export interface FuzzyMatch {
  /** Higher is a better match. Only meaningful for ranking within one query. */
  score: number;
  /** Indices into the original text that matched, ascending. Use to highlight. */
  positions: number[];
}

const SEPARATORS = new Set(["/", "-", "_", ".", " "]);

/**
 * Match `query` against `text` as an ordered subsequence. Returns null when a
 * query character can't be found (no match). An empty query matches with a
 * neutral score and no highlights.
 */
export function fuzzyMatch(text: string, query: string): FuzzyMatch | null {
  if (!query) return { score: 0, positions: [] };
  const t = text.toLowerCase();
  const q = query.toLowerCase();

  const positions: number[] = [];
  let score = 0;
  let ti = 0;
  let prevMatch = -2; // so the first match is never counted "consecutive"
  for (let qi = 0; qi < q.length; qi++) {
    const ch = q[qi];
    let found = -1;
    for (let i = ti; i < t.length; i++) {
      if (t[i] === ch) {
        found = i;
        break;
      }
    }
    if (found === -1) return null; // a query char has no home → no match
    positions.push(found);

    // Base point for the match, plus positional bonuses.
    score += 1;
    if (found === 0) {
      score += 4; // very start of the string
    } else if (SEPARATORS.has(t[found - 1])) {
      score += 3; // start of a path/word segment
    }
    if (found === prevMatch + 1) {
      score += 2; // consecutive with the previous match
    }
    // Gaps between matches cost a little, so tighter matches win.
    if (prevMatch >= 0) {
      score -= Math.min(found - prevMatch - 1, 3) * 0.1;
    }
    prevMatch = found;
    ti = found + 1;
  }
  return { score, positions };
}
