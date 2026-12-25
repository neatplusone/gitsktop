import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../api";
import type { FileDiff } from "../types";
import {
  blobLines,
  blobMatchesHunks,
  computeGaps,
  revealGap,
  type GapBlock,
  type GapReveal,
} from "../utils/diffExpand";
import { MAX_BLOB_BYTES, isSyntheticLine, type DiffSource } from "../utils/diffTokens";

/** Past this, opening everything would stall the webview the same way the large
 * diff guard exists to prevent. There's no virtualised list to fall back on. */
export const MAX_REVEALED_LINES = 20000;

type ExpandProblem = "unavailable" | "too_big" | "too_long" | "mismatch";

const EMPTY_REVEALS: ReadonlyMap<number, GapReveal> = new Map();
const EMPTY_BLOCKS: ReadonlyMap<number, GapBlock> = new Map();

export interface DiffExpansion {
  blocks: ReadonlyMap<number, GapBlock>;
  /** Revealed lines by new-side number, which is what the highlighter needs. */
  revealed: ReadonlyMap<number, string>;
  canExpand: boolean;
  anyRevealed: boolean;
  loading: boolean;
  problem: ExpandProblem | null;
  expand: (gapIndex: number, edge: "top" | "bottom", count: number) => void;
  expandAll: () => void;
  collapse: () => void;
}

/**
 * The lines between hunks, read on the first click. A refresh of the same diff
 * keeps what's open and re-reads the file; a diff with different hunks starts
 * closed, since a gap's position is meaningless against it.
 */
export function useDiffExpansion(
  file: FileDiff,
  source: DiffSource | undefined,
  ignoreWhitespace: boolean
): DiffExpansion {
  const repoPath = source?.repoPath ?? null;
  const newSpec = source?.newSpec ?? null;
  // An added or deleted file is all hunk, and a capped untracked file ends in a
  // placeholder whose numbering stops partway.
  const canExpand =
    !!repoPath &&
    !!newSpec &&
    !file.is_binary &&
    file.status !== "added" &&
    file.status !== "deleted" &&
    !file.hunks.some((h) => h.lines.some(isSyntheticLine));

  const key = [repoPath, newSpec, file.path, ...file.hunks.map((h) => h.header)].join("\0");
  const gaps = useMemo(() => (canExpand ? computeGaps(file.hunks) : []), [canExpand, file]);

  const [revealState, setRevealState] = useState<{
    key: string;
    map: ReadonlyMap<number, GapReveal>;
  }>({ key, map: EMPTY_REVEALS });
  const reveals = revealState.key === key ? revealState.map : EMPTY_REVEALS;
  const anyRevealed = reveals.size > 0;

  const [blob, setBlob] = useState<{
    key: string;
    lines: string[] | null;
    problem: ExpandProblem | null;
  } | null>(null);

  useEffect(() => {
    if (!anyRevealed || !repoPath || !newSpec) return;
    let cancelled = false;
    api
      .readTextBlobAt(repoPath, newSpec, file.path, MAX_BLOB_BYTES)
      .then((read) => {
        if (cancelled) return;
        if (read?.too_big) {
          setBlob({ key, lines: null, problem: "too_big" });
        } else if (read?.text == null) {
          setBlob({ key, lines: null, problem: "unavailable" });
        } else {
          const lines = blobLines(read.text);
          setBlob(
            blobMatchesHunks(file.hunks, lines, ignoreWhitespace)
              ? { key, lines, problem: null }
              : { key, lines: null, problem: "mismatch" }
          );
        }
      })
      .catch(() => {
        if (!cancelled) setBlob({ key, lines: null, problem: "unavailable" });
      });
    return () => {
      cancelled = true;
    };
  }, [anyRevealed, repoPath, newSpec, file, key, ignoreWhitespace]);

  const current = blob?.key === key ? blob : null;
  const lines = current?.lines ?? null;

  const { blocks, tooLong } = useMemo(() => {
    if (gaps.length === 0) return { blocks: EMPTY_BLOCKS, tooLong: false };
    const opened = gaps.map((g) => revealGap(g, reveals.get(g.index), lines));
    const total = opened.reduce((n, b) => n + b.top.length + b.bottom.length, 0);
    const tooLong = total > MAX_REVEALED_LINES;
    const map = new Map<number, GapBlock>();
    gaps.forEach((g, i) => {
      map.set(g.index, tooLong ? revealGap(g, undefined, lines) : opened[i]);
    });
    return { blocks: map as ReadonlyMap<number, GapBlock>, tooLong };
  }, [gaps, reveals, lines]);

  const revealed = useMemo(() => {
    const out = new Map<number, string>();
    for (const block of blocks.values()) {
      for (const row of [...block.top, ...block.bottom]) out.set(row.lineNo, row.content);
    }
    return out;
  }, [blocks]);

  const expand = useCallback(
    (gapIndex: number, edge: "top" | "bottom", count: number) => {
      setRevealState((prev) => {
        const map = new Map(prev.key === key ? prev.map : EMPTY_REVEALS);
        const at = map.get(gapIndex) ?? { top: 0, bottom: 0 };
        map.set(gapIndex, { ...at, [edge]: at[edge] + count });
        return { key, map };
      });
    },
    [key]
  );

  const expandAll = useCallback(() => {
    setRevealState({
      key,
      map: new Map(gaps.map((g) => [g.index, { top: Infinity, bottom: 0 }])),
    });
  }, [key, gaps]);

  const collapse = useCallback(() => {
    setRevealState({ key, map: EMPTY_REVEALS });
  }, [key]);

  return {
    blocks,
    revealed,
    canExpand: gaps.length > 0,
    anyRevealed,
    loading: anyRevealed && !current,
    problem: tooLong ? "too_long" : (current?.problem ?? null),
    expand,
    expandAll,
    collapse,
  };
}
