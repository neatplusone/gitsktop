export interface FindRow {
  /** Identifies the row on screen. */
  key: string;
  text: string;
}

export interface FindRange {
  start: number;
  end: number;
}

export interface FindMatch {
  key: string;
  /** Position among this row's matches. */
  mark: number;
}

export interface FindResult {
  matches: FindMatch[];
  marksByKey: ReadonlyMap<string, readonly FindRange[]>;
}

const NOTHING: FindResult = { matches: [], marksByKey: new Map() };

/** Case-insensitive literal search. The query is escaped, so it can't be a
 * pattern and can't backtrack. A RegExp rather than lowercasing both sides,
 * because lowercasing can change a string's length and shift every offset. */
export function findInRows(rows: readonly FindRow[], query: string): FindResult {
  if (!query) return NOTHING;
  const re = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
  const matches: FindMatch[] = [];
  const marksByKey = new Map<string, FindRange[]>();
  for (const { key, text } of rows) {
    const ranges = Array.from(text.matchAll(re), (m) => ({
      start: m.index,
      end: m.index + m[0].length,
    }));
    if (ranges.length === 0) continue;
    marksByKey.set(key, ranges);
    ranges.forEach((_, mark) => matches.push({ key, mark }));
  }
  return { matches, marksByKey };
}
