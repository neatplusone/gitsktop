import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import type { FileDiff } from "../types";
import {
  MAX_BLOB_BYTES,
  PARSER_CONFIG_VERSION,
  TokenLru,
  detectLanguage,
  mapRevealedTokens,
  mapSideTokens,
  reconstructSide,
  sideHasLines,
  type DiffSide,
  type DiffSource,
  type DiffTokens,
  type SideTokens,
} from "../utils/diffTokens";
import { tokenizeInWorker } from "../utils/syntaxClient";

const CACHE_MAX_COST = 2_000_000;

/** Keyed by blob OID, never by spec: `HEAD` and `:0` move, and an earlier new
 * `/*` changes the tokens of lines the per-line guard would call unchanged.
 * `WORK` has no OID and so is never in here. */
const cache = new TokenLru(CACHE_MAX_COST);

const NO_LINES: ReadonlyMap<number, string> = new Map();

export function clearDiffTokenCache(): void {
  cache.clear();
}

async function loadSide(
  file: FileDiff,
  side: DiffSide,
  source: DiffSource | undefined,
  isStale: () => boolean,
  force: boolean
): Promise<SideTokens | null> {
  if (!force && !sideHasLines(file.hunks, side)) return null;
  const path = side === "old" ? (file.old_path ?? file.path) : file.path;
  const lang = detectLanguage(path);
  if (!lang) return null;
  const keyFor = (oid: string) => `${oid}\0${lang}\0${PARSER_CONFIG_VERSION}`;

  const spec = side === "old" ? source?.oldSpec : source?.newSpec;
  if (source && spec) {
    if (spec !== "WORK") {
      const oid = await api.resolveBlobOid(source.repoPath, spec, path).catch(() => null);
      const hit = oid ? cache.get(keyFor(oid)) : undefined;
      if (hit) return hit;
    }
    if (isStale()) return null;
    const blob = await api
      .readTextBlobAt(source.repoPath, spec, path, MAX_BLOB_BYTES)
      .catch(() => null);
    if (blob?.text != null) {
      const tokens = await tokenizeInWorker(blob.text, lang, isStale);
      if (!tokens) return null;
      const result: SideTokens = { text: blob.text, tokens };
      // The OID the read itself saw, in case the index moved after resolving.
      if (blob.oid) cache.set(keyFor(blob.oid), result);
      return result;
    }
  }

  const rebuilt = reconstructSide(file.hunks, side);
  if (!rebuilt) return null;
  const tokens = await tokenizeInWorker(rebuilt.text, lang, isStale);
  return tokens ? { ...rebuilt, tokens } : null;
}

interface LoadedSides {
  identity: string;
  old: SideTokens | null;
  new: SideTokens | null;
}

/**
 * Tokens for the rows of a diff, empty until they arrive, so the caller's plain
 * rendering is always first. A refresh of the file on screen keeps the previous
 * tokens until the new ones land rather than flashing plain on every status
 * poll, and the guard re-checks them against the new hunks. Any other file
 * starts from nothing.
 */
export function useDiffTokens(
  file: FileDiff,
  source: DiffSource | undefined,
  enabled: boolean,
  /** Revealed context, by new-side line number. Looked up in the tokens already
   *  loaded, so opening a gap doesn't re-read or re-parse anything. */
  revealed: ReadonlyMap<number, string> = NO_LINES
): DiffTokens {
  const identity = [
    source?.repoPath,
    source?.oldSpec,
    source?.newSpec,
    file.old_path,
    file.path,
  ].join("\0");
  const [loaded, setLoaded] = useState<LoadedSides | null>(null);
  const requestRef = useRef(0);
  // The one case revealing a line needs a read: a zero-context, deletions-only
  // diff has no new-side row, so that side wasn't worth loading until now.
  const forceNew = revealed.size > 0 && !sideHasLines(file.hunks, "new");

  useEffect(() => {
    const request = ++requestRef.current;
    if (!enabled) {
      setLoaded(null);
      return;
    }
    const isStale = () => request !== requestRef.current;
    for (const side of ["old", "new"] as const) {
      loadSide(file, side, source, isStale, side === "new" && forceNew)
        .catch(() => null)
        .then((tokens) => {
          if (isStale()) return;
          setLoaded((prev) => ({
            ...(prev?.identity === identity
              ? prev
              : { identity, old: null, new: null }),
            [side]: tokens,
          }));
        });
    }
    return () => {
      requestRef.current++;
    };
    // `source` is covered by `identity`; callers build it inline every render.
  }, [file, identity, enabled, forceNew]);

  const current = enabled && loaded?.identity === identity ? loaded : null;
  return useMemo(() => {
    const newTokens = mapSideTokens(file.hunks, "new", current?.new ?? null);
    for (const [lineNo, tokens] of mapRevealedTokens(revealed, current?.new ?? null)) {
      newTokens.set(lineNo, tokens);
    }
    return new Map([
      ["old", mapSideTokens(file.hunks, "old", current?.old ?? null)],
      ["new", newTokens],
    ]);
  }, [file, current, revealed]);
}
