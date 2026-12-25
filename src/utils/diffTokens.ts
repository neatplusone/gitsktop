// The main-thread half of syntax highlighting: everything between a tokenised
// file and the spans a diff row renders. No parser is imported here, so none of
// this pulls Lezer into the main bundle; that lives in `syntaxTokenizer.ts`,
// which only the worker loads.
import type { DiffHunk, DiffLine } from "../types";
import type { IntraRange } from "./intraline";

export type DiffSide = "old" | "new";

/** Index in this list is the `tag` in a token triple. */
export const TOKEN_CLASSES = [
  "keyword",
  "string",
  "comment",
  "number",
  "type",
  "function",
] as const;

export const MAX_BLOB_BYTES = 1024 * 1024;
export const MAX_TOKEN_LINE_CHARS = 1024;
/** After "Show diff anyway" on a large diff, highlight only below this. */
export const HIGHLIGHT_SHOWN_LINE_CAP = 20000;
/** Bump when the grammar set or the tag mapping changes what tokens mean. */
export const PARSER_CONFIG_VERSION = 1;

export type SyntaxLanguage =
  | "js"
  | "jsx"
  | "ts"
  | "tsx"
  | "python"
  | "rust"
  | "go"
  | "java"
  | "cpp"
  | "css"
  | "html"
  | "json"
  | "markdown"
  | "yaml"
  | "xml"
  | "php";

const LANGUAGE_BY_EXT: Record<string, SyntaxLanguage> = {
  js: "js",
  mjs: "js",
  cjs: "js",
  jsx: "jsx",
  ts: "ts",
  mts: "ts",
  cts: "ts",
  tsx: "tsx",
  py: "python",
  pyi: "python",
  rs: "rust",
  go: "go",
  java: "java",
  c: "cpp",
  h: "cpp",
  cc: "cpp",
  cpp: "cpp",
  cxx: "cpp",
  hh: "cpp",
  hpp: "cpp",
  hxx: "cpp",
  css: "css",
  html: "html",
  htm: "html",
  json: "json",
  md: "markdown",
  markdown: "markdown",
  yml: "yaml",
  yaml: "yaml",
  xml: "xml",
  svg: "xml",
  xsd: "xml",
  xsl: "xml",
  php: "php",
};

export function detectLanguage(path: string): SyntaxLanguage | null {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  if (dot < 0) return null;
  const ext = name.slice(dot + 1).toLowerCase();
  return Object.prototype.hasOwnProperty.call(LANGUAGE_BY_EXT, ext) ? LANGUAGE_BY_EXT[ext] : null;
}

/** Which version of the file each side of a diff shows. `read_text_blob_at`
 * reads these specs: a revision, `:0` for the index, `WORK` for the disk. A
 * null side, or no source at all, parses text reconstructed from the hunks. */
export interface DiffSource {
  repoPath: string;
  oldSpec: string | null;
  newSpec: string | null;
}

export const diffSource = {
  /** A root commit's `sha^` doesn't resolve, and it has no old lines to ask. */
  commit: (repoPath: string, sha: string): DiffSource => ({
    repoPath,
    oldSpec: `${sha}^`,
    newSpec: sha,
  }),
  range: (repoPath: string, from: string, to: string): DiffSource => ({
    repoPath,
    oldSpec: `${from}^`,
    newSpec: to,
  }),
  compare: (repoPath: string, mergeBase: string | null, head: string): DiffSource => ({
    repoPath,
    oldSpec: mergeBase,
    newSpec: head,
  }),
  staged: (repoPath: string): DiffSource => ({
    repoPath,
    oldSpec: "HEAD",
    newSpec: ":0",
  }),
  unstaged: (repoPath: string): DiffSource => ({
    repoPath,
    oldSpec: ":0",
    newSpec: "WORK",
  }),
};

/** A whole file's tokens, flat so it can be transferred from the worker. Line
 * `i` owns triples `offsets[i]` to `offsets[i + 1]` of `data`, each
 * `[start within the line, length, tag]`. */
export interface FileTokens {
  offsets: Uint32Array;
  data: Uint32Array;
}

/** Tokens plus the text they came from, which the per-line guard reads. With
 * `lineIndex` the text was reconstructed from hunks, so a real line number has
 * to be translated to its position in it. */
export interface SideTokens {
  text: string;
  tokens: FileTokens;
  lineIndex?: Map<number, number>;
}

export type DiffTokens = Map<DiffSide, Map<number, Uint32Array>>;

export function lineTokens(tokens: FileTokens, index: number): Uint32Array {
  if (index < 0 || index + 1 >= tokens.offsets.length) return new Uint32Array(0);
  return tokens.data.subarray(tokens.offsets[index] * 3, tokens.offsets[index + 1] * 3);
}

const SYNTHETIC_LINE_RE = /^… \(\d+ more lines\)$/;

/** The placeholder `get_working_diff` appends to a truncated untracked file. It
 * stands for many lines, so it isn't a line of the file and doesn't count. */
export function isSyntheticLine(line: DiffLine): boolean {
  return line.kind === "context" && SYNTHETIC_LINE_RE.test(line.content);
}

/** Which side and line number each row is read from. Context and added lines
 * count on the new side, removed lines on the old. */
export function hunkPositions(hunk: DiffHunk): ({ side: DiffSide; lineNo: number } | null)[] {
  let oldNo = hunk.old_start;
  let newNo = hunk.new_start;
  return hunk.lines.map((line) => {
    if (isSyntheticLine(line)) return null;
    if (line.kind === "del") return { side: "old" as const, lineNo: oldNo++ };
    oldNo += line.kind === "context" ? 1 : 0;
    return { side: "new" as const, lineNo: newNo++ };
  });
}

/** Each row's number on both sides, for display. A context line has both, a
 * change one, and the backend's truncation marker none. */
export function hunkLineNumbers(hunk: DiffHunk): { old: number | null; new: number | null }[] {
  let oldNo = hunk.old_start;
  let newNo = hunk.new_start;
  return hunk.lines.map((line) => {
    if (isSyntheticLine(line)) return { old: null, new: null };
    if (line.kind === "del") return { old: oldNo++, new: null };
    if (line.kind === "add") return { old: null, new: newNo++ };
    return { old: oldNo++, new: newNo++ };
  });
}

/** Whether a side has any row to paint; if not there's nothing to fetch. */
export function sideHasLines(hunks: DiffHunk[], side: DiffSide): boolean {
  return hunks.some((h) => hunkPositions(h).some((p) => p?.side === side));
}

/** Select one side's hunk lines out of its complete-file tokens. A line whose
 * text isn't what the blob holds at that number gets nothing: the descriptor,
 * `-w`, textconv or a lossy decode can all disagree with the diff, and plain
 * text is always a correct rendering. */
export function mapSideTokens(
  hunks: DiffHunk[],
  side: DiffSide,
  source: SideTokens | null
): Map<number, Uint32Array> {
  const out = new Map<number, Uint32Array>();
  if (!source) return out;
  const blobLines = source.text.split("\n");
  for (const hunk of hunks) {
    const positions = hunkPositions(hunk);
    hunk.lines.forEach((line, i) => {
      const pos = positions[i];
      if (!pos || pos.side !== side) return;
      if (line.content.length > MAX_TOKEN_LINE_CHARS) return;
      const index = source.lineIndex ? source.lineIndex.get(pos.lineNo) : pos.lineNo - 1;
      if (index === undefined || blobLines[index] !== line.content) return;
      const tokens = lineTokens(source.tokens, index);
      if (tokens.length > 0) out.set(pos.lineNo, tokens);
    });
  }
  return out;
}

/** Tokens for revealed context lines, which aren't in any hunk. The same guard as
 * above; text rebuilt from hunks doesn't hold these lines, so they stay plain. */
export function mapRevealedTokens(
  revealed: ReadonlyMap<number, string>,
  source: SideTokens | null
): Map<number, Uint32Array> {
  const out = new Map<number, Uint32Array>();
  if (!source || source.lineIndex || revealed.size === 0) return out;
  const blobLines = source.text.split("\n");
  for (const [lineNo, content] of revealed) {
    if (content.length > MAX_TOKEN_LINE_CHARS || blobLines[lineNo - 1] !== content) continue;
    const tokens = lineTokens(source.tokens, lineNo - 1);
    if (tokens.length > 0) out.set(lineNo, tokens);
  }
  return out;
}

/** Per-row tokens in display shape, so a row receives a stable array. */
export function tokensByRow(hunks: DiffHunk[], tokens: DiffTokens): (Uint32Array | undefined)[][] {
  return hunks.map((hunk) =>
    hunkPositions(hunk).map((pos) => (pos ? tokens.get(pos.side)?.get(pos.lineNo) : undefined))
  );
}

/** One side's text from the hunks alone, for a blob that is missing or too big.
 * Worse than the real file, since a comment opened above the hunk is invisible,
 * and better than nothing. Context belongs to both sides, so parser state stays
 * right through it. Null when it would itself be over the blob cap. */
export function reconstructSide(
  hunks: DiffHunk[],
  side: DiffSide
): { text: string; lineIndex: Map<number, number> } | null {
  const lines: string[] = [];
  const lineIndex = new Map<number, number>();
  let size = 0;
  for (const hunk of hunks) {
    let lineNo = side === "old" ? hunk.old_start : hunk.new_start;
    for (const line of hunk.lines) {
      if (isSyntheticLine(line)) continue;
      if (line.kind === (side === "old" ? "add" : "del")) continue;
      lineIndex.set(lineNo++, lines.length);
      lines.push(line.content);
      size += line.content.length + 1;
    }
  }
  if (size > MAX_BLOB_BYTES) return null;
  return { text: lines.join("\n"), lineIndex };
}

export interface LineSegment {
  text: string;
  /** Index into TOKEN_CLASSES. */
  tag: number | null;
  emphasis: boolean;
  /** Which of `marks` this segment belongs to, when it's in a find match. */
  mark?: number;
}

/** Cut a line at every token and intra-line boundary. Together the segments
 * always spell exactly `content`, even if a token runs past its end. */
export function buildSegments(
  content: string,
  tokens: Uint32Array | undefined,
  range: IntraRange | null,
  marks?: readonly IntraRange[]
): LineSegment[] {
  const emphasis = range && range.start < range.end ? range : null;
  const cuts = new Set<number>([0, content.length]);
  const clip = (n: number) => Math.min(n, content.length);
  if (emphasis) {
    cuts.add(clip(emphasis.start));
    cuts.add(clip(emphasis.end));
  }
  for (const m of marks ?? []) {
    cuts.add(clip(m.start));
    cuts.add(clip(m.end));
  }
  const count = tokens ? tokens.length / 3 : 0;
  for (let i = 0; i < count; i++) {
    cuts.add(clip(tokens![i * 3]));
    cuts.add(clip(tokens![i * 3] + tokens![i * 3 + 1]));
  }
  const points = [...cuts].sort((a, b) => a - b);
  const segments: LineSegment[] = [];
  let next = 0;
  for (let i = 0; i + 1 < points.length; i++) {
    const [from, to] = [points[i], points[i + 1]];
    while (next < count && tokens![next * 3] + tokens![next * 3 + 1] <= from) next++;
    const inToken = next < count && tokens![next * 3] <= from;
    const segment: LineSegment = {
      text: content.slice(from, to),
      tag: inToken ? tokens![next * 3 + 2] : null,
      emphasis: !!emphasis && from >= emphasis.start && to <= emphasis.end,
    };
    const mark = marks?.findIndex((m) => from >= m.start && to <= m.end) ?? -1;
    if (mark >= 0) segment.mark = mark;
    segments.push(segment);
  }
  return segments;
}

/** Most-recently-used cache of complete-file tokens. Text counts towards the
 * cap alongside tokens because the guard keeps it, and a large file with few
 * tokens would otherwise be free. At the cap it holds at most about 24 MB of
 * token data. */
export class TokenLru {
  private entries = new Map<string, { value: SideTokens; cost: number }>();
  private total = 0;

  constructor(private readonly maxCost: number) {}

  get(key: string): SideTokens | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: SideTokens): void {
    const cost = value.tokens.data.length / 3 + Math.ceil(value.text.length / 4);
    if (cost > this.maxCost) return;
    const previous = this.entries.get(key);
    if (previous) {
      this.total -= previous.cost;
      this.entries.delete(key);
    }
    this.entries.set(key, { value, cost });
    this.total += cost;
    for (const [oldest, entry] of this.entries) {
      if (this.total <= this.maxCost) break;
      this.entries.delete(oldest);
      this.total -= entry.cost;
    }
  }

  clear(): void {
    this.entries.clear();
    this.total = 0;
  }

  get size(): number {
    return this.entries.size;
  }
}
