import { GitlinkCard } from "./GitlinkCard";
import { parseGitlinkDiff } from "../../utils/gitlink";
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { api } from "../../api";
import { usePreferences } from "../../contexts/PreferencesContext";
import { useDiffExpansion } from "../../hooks/useDiffExpansion";
import { useDiffTokens } from "../../hooks/useDiffTokens";
import { useEscapeKey } from "../../hooks/useEscapeKey";
import { EXPAND_STEP, type ExpandedRow, type GapBlock } from "../../utils/diffExpand";
import { findInRows, type FindRange, type FindRow } from "../../utils/diffFind";
import { pairHunkLines } from "../../utils/diffSplit";
import {
  imageEndpoints,
  stackGeometry,
  type ImageSize,
} from "../../utils/imagePreview";
import {
  HIGHLIGHT_SHOWN_LINE_CAP,
  TOKEN_CLASSES,
  buildSegments,
  diffSource,
  hunkLineNumbers,
  tokensByRow,
  type DiffSource,
} from "../../utils/diffTokens";
import {
  BIDI_CONTROL_RE,
  computeIntraLineRanges,
  detectEolFlip,
  type IntraRange,
} from "../../utils/intraline";
import {
  EMPTY_SELECTION,
  countSelection,
  isLineSelected,
  isSelectableLine,
  lineKey,
  lineStagingBlocked,
  selectableLines,
  setLine,
  setRange,
  stepLine,
  toHunkSelections,
  type LinePos,
  type LineSelection,
  type SelectionCounts,
} from "../../utils/lineSelection";
import type { DiffLine, FileDiff, HunkLineSelection } from "../../types";
import { TextBox } from "../TextBox/TextBox";
import styles from "./DiffView.module.css";

/** Above this many rendered lines the diff collapses behind "Show diff
 * anyway" — a multi-MB lockfile or generated bundle would otherwise stall
 * the webview laying out tens of thousands of rows. */
const LARGE_DIFF_LINES = 5000;

const SYNTAX_CLASS: Record<(typeof TOKEN_CLASSES)[number], string> = {
  keyword: styles.synKeyword,
  string: styles.synString,
  comment: styles.synComment,
  number: styles.synNumber,
  type: styles.synType,
  function: styles.synFunction,
};

/** A line's text, with syntax colour and the changed span inside a paired
 * del/add line painted over the base row color. Zero-width spans (pure
 * insertion on the other side) render nothing. Text only ever reaches React as
 * children, so nothing in a diff can become markup. */
function LineContent({
  content,
  range,
  tokens,
  kind,
  marks,
  activeMark,
}: {
  content: string;
  range: IntraRange | null;
  tokens: Uint32Array | undefined;
  kind: DiffLine["kind"];
  marks?: readonly FindRange[];
  activeMark?: number | null;
}) {
  if (!content) return <>{" "}</>;
  if (!tokens && !marks && (!range || range.start >= range.end)) return <>{content}</>;
  return (
    <>
      {buildSegments(content, tokens, range, marks).map((seg, i) => {
        const active = seg.mark !== undefined && seg.mark === activeMark;
        const classes = [
          seg.emphasis ? (kind === "add" ? styles.emphAdd : styles.emphDel) : "",
          seg.tag !== null ? (SYNTAX_CLASS[TOKEN_CLASSES[seg.tag]] ?? "") : "",
          seg.mark !== undefined ? styles.findMark : "",
          active ? styles.findMarkActive : "",
        ]
          .filter(Boolean)
          .join(" ");
        return classes ? (
          <span key={i} className={classes} data-find-active={active ? "" : undefined}>
            {seg.text}
          </span>
        ) : (
          seg.text
        );
      })}
    </>
  );
}

function gutter(kind: DiffLine["kind"]): string {
  switch (kind) {
    case "add":
      return "+";
    case "del":
      return "-";
    default:
      return " ";
  }
}

/** Drawn from these attributes by CSS, so the numbers can't join copied text, find
 * matches or a screen reader's reading of the line. One element whichever the
 * layout, because a diff can run to tens of thousands of rows. Outside the gutter
 * button, so they take no part in selecting lines. An attribute is left off
 * altogether for a side this cell doesn't show. */
function LineNumbers({ old: oldNo, new: newNo }: { old?: number | null; new?: number | null }) {
  return (
    <div
      className={styles.lineNos}
      data-old={oldNo === undefined ? undefined : (oldNo ?? "")}
      data-new={newNo === undefined ? undefined : (newNo ?? "")}
    />
  );
}

function lineClass(kind: DiffLine["kind"]): string {
  switch (kind) {
    case "add":
      return styles.lineAdd;
    case "del":
      return styles.lineDel;
    default:
      return "";
  }
}

// Git conflict markers: exactly seven of `< | = >` at the start of a line
// (optionally followed by a label). Highlighting them makes the ours/base/
// theirs regions legible when resolving a conflict in the diff.
const CONFLICT_MARKER_RE = /^(<{7}|\|{7}|={7}|>{7})(\s|$)/;

function conflictMarkerClass(content: string): string {
  return CONFLICT_MARKER_RE.test(content) ? styles.conflictMarker : "";
}

export type LineActionKind = "stage" | "unstage" | "discard";

const LINE_ACTION_LABELS: Record<LineActionKind, string> = {
  stage: "Stage",
  unstage: "Unstage",
  discard: "Discard…",
};

export interface HunkAction {
  /** Button text — typically "Stage hunk" or "Unstage hunk". An untracked file
   * has lines to pick but no hunk button, so this and `onAct` are optional. */
  label?: string;
  /** Called with the hunk index when the user clicks the button. */
  onAct?: (index: number) => void;
  /** When set, the button at this hunk index renders disabled with a busy label. */
  busy?: number | null;
  /** The actions on offer for selected lines. Selection is off when empty. */
  lineActions?: LineActionKind[];
  /** Called with the selected lines when a bar button is clicked. */
  onActLines?: (
    kind: LineActionKind,
    selection: HunkLineSelection[],
    counts: SelectionCounts
  ) => void;
  /** An action is running or awaiting confirmation: buttons disable, and
   * Escape belongs to whatever is in front. */
  linesBusy?: boolean;
}

interface LineRowProps {
  line: DiffLine;
  hunk: number;
  index: number;
  range: IntraRange | null;
  tokens: Uint32Array | undefined;
  selectable: boolean;
  selected: boolean;
  tabbable: boolean;
  marks?: readonly FindRange[];
  activeMark?: number | null;
  /** Unified has both; a split cell only its own side's. */
  oldNo?: number | null;
  newNo?: number | null;
  onGutterMouseDown: (pos: LinePos, shift: boolean) => void;
  onGutterEnter: (pos: LinePos) => void;
  onGutterClick: (pos: LinePos) => void;
  onGutterKey: (pos: LinePos, e: React.KeyboardEvent) => void;
}

/** One row. Memoised because a drag changes the selection on every line it
 * crosses, and a diff can have thousands of rows that didn't change. */
const LineRow = memo(function LineRow({
  line,
  hunk,
  index,
  range,
  tokens,
  selectable,
  selected,
  tabbable,
  marks,
  activeMark,
  oldNo,
  newNo,
  onGutterMouseDown,
  onGutterEnter,
  onGutterClick,
  onGutterKey,
}: LineRowProps) {
  const pos = { hunk, line: index };
  return (
    <div
      className={`${styles.line} ${lineClass(line.kind)} ${conflictMarkerClass(line.content)} ${selected ? styles.lineSelected : ""}`}
    >
      <LineNumbers old={oldNo} new={newNo} />
      {selectable ? (
        <button
          type="button"
          role="checkbox"
          aria-checked={selected}
          aria-label={`Select line: ${line.content}`}
          data-line-key={lineKey(hunk, index)}
          className={styles.gutterBtn}
          tabIndex={tabbable ? 0 : -1}
          onMouseDown={(e) => {
            if (e.button !== 0) return;
            // Keeps a drag from also selecting the page's text.
            e.preventDefault();
            e.currentTarget.focus();
            onGutterMouseDown(pos, e.shiftKey);
          }}
          onMouseEnter={() => onGutterEnter(pos)}
          onClick={(e) => {
            // detail 0 is a keyboard click; the mouse already acted on mousedown.
            if (e.detail === 0) onGutterClick(pos);
          }}
          onKeyDown={(e) => onGutterKey(pos, e)}
        >
          {gutter(line.kind)}
        </button>
      ) : (
        <div className={styles.gutter}>{gutter(line.kind)}</div>
      )}
      <div className={styles.content}>
        <LineContent
          content={line.content}
          range={range}
          // The marker band sets its own colour; a marker isn't code anyway.
          tokens={conflictMarkerClass(line.content) ? undefined : tokens}
          kind={line.kind}
          marks={marks}
          activeMark={activeMark}
        />
      </div>
    </div>
  );
});

/** A revealed line of context. Its own component with no gutter control, and no
 * hunk or line index to give one: it isn't in `file.hunks`, so it can't be
 * selected and can't reach a patch. */
const ExpandedLine = memo(function ExpandedLine({
  row,
  side,
  tokens,
  marks,
  activeMark,
}: {
  row: ExpandedRow;
  /** Which number a split cell shows; unified shows both. */
  side?: "old" | "new";
  tokens: Uint32Array | undefined;
  marks?: readonly FindRange[];
  activeMark?: number | null;
}) {
  return (
    <div className={`${styles.line} ${styles.lineExpanded}`} data-expanded-line={row.lineNo}>
      <LineNumbers
        old={side === "new" ? undefined : row.oldLineNo}
        new={side === "old" ? undefined : row.lineNo}
      />
      <div className={styles.gutter}> </div>
      <div className={styles.content}>
        <LineContent
          content={row.content}
          range={null}
          tokens={tokens}
          kind="context"
          marks={marks}
          activeMark={activeMark}
        />
      </div>
    </div>
  );
});

const expandedKey = (lineNo: number) => `x:${lineNo}`;

/** Whether a Ctrl+F in the diff belongs to it. */
function isFindChord(e: KeyboardEvent): boolean {
  return (
    (e.ctrlKey || e.metaKey) &&
    !e.shiftKey &&
    !e.altKey &&
    !e.isComposing &&
    e.key.toLowerCase() === "f"
  );
}

/**
 * Context the parent supplies so DiffView can render image previews for
 * binary image files instead of the "Binary file" stub. Two flavours:
 *
 * - Working-tree mode (Changes tab): `spec` is `"WORK"` for the unstaged /
 *   untracked / conflicted file on disk, or `"INDEX"` to show the staged
 *   blob.
 * - Commit mode (History tab): `spec` is the commit SHA.
 *
 * The other side is `imageEndpoints`' to decide unless `beforeSpec` says.
 */
export interface ImagePreviewContext {
  repoPath: string;
  /** "WORK" | "INDEX" | "<sha-or-revspec>" */
  spec: string;
  /** The old side, when it isn't what `spec` is normally diffed against: a
   *  branch comparison's merge base, a range's start, a conflict's HEAD. */
  beforeSpec?: string;
}

interface Props {
  file: FileDiff;
  hunkAction?: HunkAction;
  imagePreview?: ImagePreviewContext;
  /** Where each side's complete file comes from, for highlighting. Omitted, it
   *  follows `imagePreview`; a range must say, because its preview spec is one
   *  commit. With neither, hunks are parsed on their own (the stash viewer). */
  source?: DiffSource;
}

/** The working tree, the index, a comparison or a commit, by preview spec. */
function sourceFromPreview(ctx: ImagePreviewContext | undefined): DiffSource | undefined {
  if (!ctx) return undefined;
  if (ctx.spec === "WORK") return diffSource.unstaged(ctx.repoPath);
  if (ctx.spec === "INDEX") return diffSource.staged(ctx.repoPath);
  return ctx.beforeSpec
    ? diffSource.compare(ctx.repoPath, ctx.beforeSpec, ctx.spec)
    : diffSource.commit(ctx.repoPath, ctx.spec);
}

// Extensions the OS webview can natively decode. SVG renders too since we
// emit `data:image/svg+xml`. AVIF support depends on the webkit2gtk version
// but doesn't hurt to attempt.
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i;

function isImagePath(path: string): boolean {
  return IMAGE_EXT_RE.test(path);
}

/** SVG is the one image format git treats as text, so it reaches the normal
 *  diff path and never the image preview. Both views are legitimate: the
 *  source diff for a hand-edited icon, the rendered pair for one exported
 *  from a design tool. */
function isSvgPath(path: string): boolean {
  return /\.svg$/i.test(path);
}

const SVG_MODE_LS_KEY = "gitsktop.diff.svgMode";
type SvgMode = "source" | "rendered";

const IMAGE_MODE_LS_KEY = "gitsktop.diff.imageMode";
const IMAGE_MODES = [
  { id: "side", label: "2-up", title: "Before and after, side by side" },
  { id: "swipe", label: "Swipe", title: "Drag across, with before on the left" },
  { id: "onion", label: "Onion skin", title: "Fade between before and after" },
  { id: "difference", label: "Difference", title: "Black where the pixels match" },
] as const;
type ImageMode = (typeof IMAGE_MODES)[number]["id"];

function loadImageMode(): ImageMode {
  try {
    const saved = localStorage.getItem(IMAGE_MODE_LS_KEY);
    return IMAGE_MODES.find((m) => m.id === saved)?.id ?? "side";
  } catch {
    return "side";
  }
}

function loadSvgMode(): SvgMode {
  try {
    return localStorage.getItem(SVG_MODE_LS_KEY) === "rendered"
      ? "rendered"
      : "source";
  } catch {
    // Private window, blocked site data — the default is fine.
    return "source";
  }
}

interface PreviewState {
  before: string | null;
  after: string | null;
  loading: boolean;
  error: string | null;
}

/**
 * Load the two images the diff beside them compares, at `imageEndpoints`' specs.
 * Every mode draws from this one pair.
 */
function useImagePreview(
  file: FileDiff,
  ctx: ImagePreviewContext | undefined,
  /** False suppresses the fetch entirely — an SVG being read as source. */
  enabled: boolean
): PreviewState {
  const [state, setState] = useState<PreviewState>({
    before: null,
    after: null,
    loading: false,
    error: null,
  });
  const identity = ctx
    ? [ctx.repoPath, ctx.spec, ctx.beforeSpec, file.path, file.old_path, file.status].join("\0")
    : null;
  const shownRef = useRef<string | null>(null);

  useEffect(() => {
    // SVG is text, so `is_binary` is false — but its bytes are still what
    // the rendered view needs, and `read_image_blob_at` is happy to serve
    // them. `enabled` is what keeps us from fetching for an SVG the user is
    // reading as source.
    if (!ctx || !enabled || !isImagePath(file.path)) {
      shownRef.current = null;
      setState({ before: null, after: null, loading: false, error: null });
      return;
    }
    let cancelled = false;
    // `file` changing with the identity unchanged is a refresh: the bytes on disk
    // or in the index may have moved. Keep the images up until the new ones land.
    if (shownRef.current !== identity) {
      shownRef.current = identity;
      setState({ before: null, after: null, loading: true, error: null });
    }

    const { before, after } = imageEndpoints(ctx, file);
    const read = (end: typeof before): Promise<string | null> =>
      end
        ? api.readImageBlobAt(ctx.repoPath, end.spec, end.path).catch(() => null)
        : Promise.resolve(null);

    Promise.all([read(before), read(after)])
      .then(([before, after]) => {
        if (cancelled) return;
        setState({ before, after, loading: false, error: null });
      })
      .catch((e) => {
        if (cancelled) return;
        setState({
          before: null,
          after: null,
          loading: false,
          error: String(e),
        });
      });

    return () => {
      cancelled = true;
    };
    // `ctx` is built inline by callers; `identity` covers what's read from it.
  }, [identity, file, enabled]);

  return state;
}

const IMAGE_STACK_MAX_HEIGHT = 480;

/** The two images on one canvas, for the modes that overlay them. Only opacity,
 * clip and blend differ, so every mode shows the same pair at the same scale. */
function ImageStack({
  before,
  after,
  mode,
}: {
  before: string;
  after: string;
  mode: Exclude<ImageMode, "side">;
}) {
  const [sizes, setSizes] = useState<{ before: ImageSize | null; after: ImageSize | null }>({
    before: null,
    after: null,
  });
  const [amount, setAmount] = useState(50);
  const measure =
    (side: "before" | "after") => (e: React.SyntheticEvent<HTMLImageElement>) => {
      const { naturalWidth: width, naturalHeight: height } = e.currentTarget;
      setSizes((prev) => ({ ...prev, [side]: { width, height } }));
    };
  const geometry = stackGeometry(sizes.before, sizes.after, IMAGE_STACK_MAX_HEIGHT);
  const afterStyle: React.CSSProperties = {
    width: geometry ? `${geometry.afterPct}%` : undefined,
    // A clip percentage is of the image's own width, and the slider's is of the canvas.
    ...(mode === "swipe"
      ? {
          clipPath: `inset(0 0 0 ${Math.min(100, (amount * 100) / (geometry?.afterPct || 100))}%)`,
        }
      : {}),
    ...(mode === "onion" ? { opacity: amount / 100 } : {}),
    ...(mode === "difference" ? { mixBlendMode: "difference" as const } : {}),
  };
  return (
    <div className={styles.imageCompare}>
      <div
        className={`${styles.imageStack} ${mode === "difference" ? styles.imageStackDifference : ""}`}
        style={geometry ? { width: geometry.width, aspectRatio: geometry.aspectRatio } : undefined}
        data-mode={mode}
      >
        <img
          src={before}
          alt="Before"
          className={styles.imageLayer}
          style={geometry ? { width: `${geometry.beforePct}%` } : undefined}
          draggable={false}
          onLoad={measure("before")}
        />
        <img
          src={after}
          alt="After"
          className={styles.imageLayer}
          style={afterStyle}
          draggable={false}
          onLoad={measure("after")}
        />
        {mode === "swipe" && (
          <div className={styles.imageSwipeLine} style={{ left: `${amount}%` }} />
        )}
      </div>
      {mode !== "difference" && (
        <input
          type="range"
          min={0}
          max={100}
          value={amount}
          className={styles.imageSlider}
          aria-label={mode === "swipe" ? "Swipe position" : "After image opacity"}
          onChange={(e) => setAmount(Number(e.target.value))}
        />
      )}
      {sizes.before && sizes.after && (
        <div className={styles.imageLabel}>
          {sizes.before.width}×{sizes.before.height} → {sizes.after.width}×{sizes.after.height}
        </div>
      )}
    </div>
  );
}

function ImageDiff({ preview }: { preview: PreviewState }) {
  // Remembered like the SVG view: a set of icons is reviewed the same way.
  const [mode, setMode] = useState<ImageMode>(loadImageMode);
  if (preview.loading) {
    return <div className={styles.binary}>Loading image preview…</div>;
  }
  if (preview.error) {
    return (
      <div className={styles.binary}>
        Couldn't load image preview: {preview.error}
      </div>
    );
  }
  if (!preview.before && !preview.after) {
    return <div className={styles.binary}>Binary file — no preview.</div>;
  }

  // Single-side view for pure add / delete; a choice of comparison otherwise.
  const onlyAfter = preview.after && !preview.before;
  const onlyBefore = preview.before && !preview.after;

  if (onlyAfter) {
    return (
      <div className={styles.imageSingle}>
        <div className={styles.imageLabel}>Added</div>
        <img
          src={preview.after!}
          alt=""
          className={styles.imageBlob}
          draggable={false}
        />
      </div>
    );
  }
  if (onlyBefore) {
    return (
      <div className={styles.imageSingle}>
        <div className={styles.imageLabel}>Removed</div>
        <img
          src={preview.before!}
          alt=""
          className={styles.imageBlob}
          draggable={false}
        />
      </div>
    );
  }
  return (
    <div>
      <div className={styles.imageModes}>
        <span className={styles.svgToggle} role="radiogroup" aria-label="Image comparison">
          {IMAGE_MODES.map((m) => (
            <button
              key={m.id}
              type="button"
              role="radio"
              aria-checked={mode === m.id}
              className={`${styles.svgToggleBtn} ${mode === m.id ? styles.svgToggleBtnActive : ""}`}
              title={m.title}
              onClick={() => {
                setMode(m.id);
                try {
                  localStorage.setItem(IMAGE_MODE_LS_KEY, m.id);
                } catch {
                  // Storage blocked: it just won't outlive the session.
                }
              }}
            >
              {m.label}
            </button>
          ))}
        </span>
      </div>
      {mode !== "side" ? (
        <ImageStack before={preview.before!} after={preview.after!} mode={mode} />
      ) : (
    <div className={styles.imageSplit}>
      <div className={styles.imageSide}>
        <div className={styles.imageLabel}>Before</div>
        <img
          src={preview.before!}
          alt=""
          className={styles.imageBlob}
          draggable={false}
        />
      </div>
      <div className={styles.imageSide}>
        <div className={styles.imageLabel}>After</div>
        <img
          src={preview.after!}
          alt=""
          className={styles.imageBlob}
          draggable={false}
        />
      </div>
    </div>
      )}
    </div>
  );
}

export function DiffView({ file, hunkAction, imagePreview, source }: Props) {
  const { prefs, updatePrefs } = usePreferences();
  const isSvg = isSvgPath(file.path);
  // Remembered across files and sessions: someone working through a set of
  // icons wants the same view for all of them.
  const [svgMode, setSvgMode] = useState<SvgMode>(loadSvgMode);
  const svgRendered = isSvg && !!imagePreview && svgMode === "rendered";
  const preview = useImagePreview(
    file,
    imagePreview,
    (file.is_binary && isImagePath(file.path)) || svgRendered
  );
  const renderImage =
    (file.is_binary && imagePreview && isImagePath(file.path)) || svgRendered;

  const totalLines = useMemo(
    () => file.hunks.reduce((n, h) => n + h.lines.length, 0),
    [file]
  );
  const [showAnyway, setShowAnyway] = useState(false);
  useEffect(() => {
    setShowAnyway(false);
  }, [file.path]);
  const collapsed = totalLines > LARGE_DIFF_LINES && !showAnyway;

  // Off until asked for on a large diff, and off again past the cap. Rows paint
  // plain whichever way this goes; tokens only ever arrive on top of them.
  const diffSrc = source ?? sourceFromPreview(imagePreview);
  const expansion = useDiffExpansion(file, diffSrc, !!prefs.hide_whitespace_in_diffs);
  const diffTokens = useDiffTokens(
    file,
    diffSrc,
    !!prefs.diff_syntax_highlighting &&
      !file.is_binary &&
      !svgRendered &&
      !collapsed &&
      totalLines <= HIGHLIGHT_SHOWN_LINE_CAP,
    expansion.revealed
  );
  const rowTokens = useMemo(
    () => tokensByRow(file.hunks, diffTokens),
    [file, diffTokens]
  );

  const hunks = file.hunks;
  const linesEnabled =
    !!hunkAction?.onActLines &&
    (hunkAction.lineActions?.length ?? 0) > 0 &&
    !lineStagingBlocked(file);
  const [selection, setSelection] = useState<LineSelection>(EMPTY_SELECTION);
  const [cursor, setCursor] = useState<LinePos | null>(null);
  const anchorRef = useRef<LinePos | null>(null);
  // Set while the mouse is down: what the drag started from and whether it
  // selects or deselects.
  const dragRef = useRef<{ base: LineSelection; start: LinePos; on: boolean } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  // Handlers read through this so they stay stable and rows can stay memoised.
  const liveRef = useRef({ hunks, selection });
  liveRef.current = { hunks, selection };

  // Indices mean nothing against a different diff, so any reload clears them.
  useEffect(() => {
    setSelection(EMPTY_SELECTION);
    setCursor(null);
    anchorRef.current = null;
    dragRef.current = null;
  }, [file]);

  useEffect(() => {
    const end = () => {
      dragRef.current = null;
    };
    document.addEventListener("mouseup", end);
    return () => document.removeEventListener("mouseup", end);
  }, []);

  useEscapeKey(selection.size > 0 && !hunkAction?.linesBusy, () =>
    setSelection(EMPTY_SELECTION)
  );

  const onGutterMouseDown = useCallback((pos: LinePos, shift: boolean) => {
    const { hunks, selection } = liveRef.current;
    setCursor(pos);
    if (shift && anchorRef.current) {
      setSelection(setRange(hunks, selection, anchorRef.current, pos, true));
      return;
    }
    const on = !isLineSelected(selection, pos);
    anchorRef.current = pos;
    dragRef.current = { base: selection, start: pos, on };
    setSelection(setLine(hunks, selection, pos, on));
  }, []);

  const onGutterEnter = useCallback((pos: LinePos) => {
    const drag = dragRef.current;
    if (!drag) return;
    setSelection(setRange(liveRef.current.hunks, drag.base, drag.start, pos, drag.on));
  }, []);

  const onGutterClick = useCallback((pos: LinePos) => {
    const { hunks, selection } = liveRef.current;
    anchorRef.current = pos;
    setCursor(pos);
    setSelection(setLine(hunks, selection, pos, !isLineSelected(selection, pos)));
  }, []);

  const onGutterKey = useCallback((pos: LinePos, e: React.KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const { hunks, selection } = liveRef.current;
    const next = stepLine(hunks, pos, e.key === "ArrowDown" ? 1 : -1);
    if (e.shiftKey) {
      const anchor = anchorRef.current ?? pos;
      anchorRef.current = anchor;
      setSelection(setRange(hunks, selection, anchor, next, true));
    }
    setCursor(next);
    rootRef.current
      ?.querySelector<HTMLElement>(`[data-line-key="${lineKey(next.hunk, next.line)}"]`)
      ?.focus();
  }, []);

  // One tab stop for the whole gutter; arrows move inside it.
  const tabStop = useMemo(
    () => (linesEnabled ? (cursor ?? selectableLines(hunks)[0] ?? null) : null),
    [linesEnabled, cursor, hunks]
  );

  // Trojan-source guard: bidi control characters anywhere in the diff can
  // make the rendered code read differently than it executes.
  const hasBidi = useMemo(
    () =>
      !file.is_binary &&
      !collapsed &&
      file.hunks.some((h) => h.lines.some((l) => BIDI_CONTROL_RE.test(l.content))),
    [file, collapsed]
  );

  const intraByHunk = useMemo(
    () => (collapsed ? [] : file.hunks.map((h) => computeIntraLineRanges(h.lines))),
    [file, collapsed]
  );

  // Line-ending flips look like massive whole-file rewrites; naming the
  // real cause saves the "what did I change?!" moment.
  const eolFlip = useMemo(() => {
    if (file.is_binary || collapsed) return null;
    for (const h of file.hunks) {
      const flip = detectEolFlip(h.lines);
      if (flip) return flip;
    }
    return null;
  }, [file, collapsed]);

  const lineNumbers = useMemo(
    () => (collapsed ? [] : file.hunks.map(hunkLineNumbers)),
    [file, collapsed]
  );
  // Every row reserves room for the longest number on show, so the columns stay
  // put as context is revealed.
  const lineNoDigits = useMemo(() => {
    let max = 0;
    for (const h of file.hunks) {
      max = Math.max(max, h.old_start + h.old_lines, h.new_start + h.new_lines);
    }
    for (const b of expansion.blocks.values()) {
      for (const r of [...b.top, ...b.bottom]) max = Math.max(max, r.lineNo, r.oldLineNo);
    }
    return Math.max(String(max).length, 2);
  }, [file, expansion.blocks]);

  const split = !!prefs.diff_split_view;
  const splitPairs = useMemo(
    () => (split && !collapsed ? file.hunks.map((h) => pairHunkLines(h.lines)) : []),
    [file, split, collapsed]
  );
  // Text being read, as opposed to an image or a stub. Find has nothing to do
  // otherwise, so the shortcut stays the list filter's.
  // A submodule's two "Subproject commit" lines aren't text to read or select.
  const gitlink = useMemo(() => parseGitlinkDiff(file), [file]);
  const showingText =
    !gitlink && !file.is_binary && !svgRendered && !collapsed && file.hunks.length > 0;

  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findIndex, setFindIndex] = useState(0);
  const [findFocus, setFindFocus] = useState(0);
  const findInputRef = useRef<HTMLInputElement>(null);
  const showingTextRef = useRef(showingText);
  showingTextRef.current = showingText;

  // Capture, because the Titlebar's document listener would otherwise send this
  // to the list filter. Only while focus is in this diff: anywhere else, Ctrl+F
  // keeps meaning what it always has.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isFindChord(e) || !showingTextRef.current) return;
      if (!rootRef.current?.contains(document.activeElement)) return;
      e.preventDefault();
      e.stopPropagation();
      setFindOpen(true);
      setFindFocus((n) => n + 1);
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, []);

  useEffect(() => {
    if (findFocus === 0) return;
    findInputRef.current?.focus();
    findInputRef.current?.select();
  }, [findFocus]);

  const closeFind = useCallback(() => {
    setFindOpen(false);
    // Back to the diff, so the next Ctrl+F still lands here.
    rootRef.current?.focus();
  }, []);
  // Claimed so one Escape closes the bar and leaves a line selection, or the
  // dialog hosting this diff, alone.
  useEscapeKey(findOpen && !hunkAction?.linesBusy, closeFind, { claim: true });

  const find = useMemo(() => {
    if (!findOpen || !showingText) return findInRows([], "");
    const rows: FindRow[] = [];
    const addGap = (rowsOf: ExpandedRow[]) => {
      for (const row of rowsOf) rows.push({ key: expandedKey(row.lineNo), text: row.content });
    };
    file.hunks.forEach((h, hi) => {
      const block = expansion.blocks.get(hi);
      if (block) {
        addGap(block.top);
        addGap(block.bottom);
      }
      h.lines.forEach((l, li) => rows.push({ key: lineKey(hi, li), text: l.content }));
    });
    const tail = expansion.blocks.get(file.hunks.length);
    if (tail) addGap(tail.top);
    return findInRows(rows, findQuery);
  }, [findOpen, showingText, file, expansion.blocks, findQuery]);

  const findCount = find.matches.length;
  const findAt = findCount === 0 ? 0 : Math.min(findIndex, findCount - 1);
  const activeFind = find.matches[findAt] ?? null;
  const stepFind = (delta: number) => {
    if (findCount > 0) setFindIndex((findAt + delta + findCount) % findCount);
  };
  useEffect(() => {
    setFindIndex(0);
  }, [findQuery]);
  useEffect(() => {
    if (!activeFind) return;
    rootRef.current
      ?.querySelector("[data-find-active]")
      ?.scrollIntoView?.({ block: "center" });
  }, [activeFind?.key, activeFind?.mark]);

  const markProps = (key: string) => ({
    marks: find.marksByKey.get(key),
    activeMark: activeFind?.key === key ? activeFind.mark : null,
  });

  const lineRow = (hi: number, li: number, cell = "") => {
    const l = file.hunks[hi].lines[li];
    const nos = lineNumbers[hi]?.[li];
    return (
      <LineRow
        oldNo={cell === "R" ? undefined : (nos?.old ?? null)}
        newNo={cell === "L" ? undefined : (nos?.new ?? null)}
        key={`${li}${cell}`}
        line={l}
        hunk={hi}
        index={li}
        range={intraByHunk[hi]?.[li] ?? null}
        tokens={rowTokens[hi]?.[li]}
        selectable={linesEnabled && isSelectableLine(l)}
        selected={selection.has(lineKey(hi, li))}
        tabbable={tabStop?.hunk === hi && tabStop.line === li}
        {...markProps(lineKey(hi, li))}
        onGutterMouseDown={onGutterMouseDown}
        onGutterEnter={onGutterEnter}
        onGutterClick={onGutterClick}
        onGutterKey={onGutterKey}
      />
    );
  };

  const expandedRows = (rows: ExpandedRow[]) =>
    rows.map((row) => {
      // Both sides read the new side's text. They only differ under -w, which
      // is the setting that asked not to be shown that difference.
      const cell = (suffix: string, side?: "old" | "new") => (
        <ExpandedLine
          key={`${row.lineNo}${suffix}`}
          row={row}
          side={side}
          tokens={diffTokens.get("new")?.get(row.lineNo)}
          {...markProps(expandedKey(row.lineNo))}
        />
      );
      return split ? [cell("L", "old"), cell("R", "new")] : cell("");
    });

  const gapBlock = (block: GapBlock | undefined) => {
    if (!block) return null;
    const { gap, hidden, top, bottom } = block;
    const known = hidden !== null;
    if (known && hidden === 0 && top.length + bottom.length === 0) return null;
    const small = known && hidden <= EXPAND_STEP;
    const rowsClass = split ? styles.splitGrid : undefined;
    return (
      <div className={styles.gapBlock} key={`gap-${gap.index}`}>
        {top.length > 0 && <div className={rowsClass}>{expandedRows(top)}</div>}
        {(!known || hidden > 0) && (
          <div className={styles.gapRow} data-gap={gap.position}>
            <span className={styles.gapLabel}>
              {known ? `${hidden} unchanged ${hidden === 1 ? "line" : "lines"}` : "Rest of the file"}
            </span>
            {gap.position !== "leading" && !small && (
              <button
                type="button"
                className={styles.hunkAction}
                title="Show more lines below the hunk above"
                onClick={() => expansion.expand(gap.index, "top", EXPAND_STEP)}
              >
                ↓ {EXPAND_STEP}
              </button>
            )}
            {gap.position !== "trailing" && !small && (
              <button
                type="button"
                className={styles.hunkAction}
                title="Show more lines above the hunk below"
                onClick={() => expansion.expand(gap.index, "bottom", EXPAND_STEP)}
              >
                ↑ {EXPAND_STEP}
              </button>
            )}
            <button
              type="button"
              className={styles.hunkAction}
              title="Show every line in this gap"
              onClick={() => expansion.expand(gap.index, "top", Infinity)}
            >
              {known ? `Show all ${hidden}` : "Show"}
            </button>
          </div>
        )}
        {bottom.length > 0 && <div className={rowsClass}>{expandedRows(bottom)}</div>}
      </div>
    );
  };

  const expandNotice =
    expansion.problem === "too_big"
      ? "This file is too large to expand."
      : expansion.problem === "too_long"
        ? "This file has too many lines to show in full."
        : expansion.problem === "mismatch"
          ? "This file has changed since the diff was read, so its other lines can't be placed. Refresh to expand."
          : expansion.problem === "unavailable"
            ? "This file's other lines couldn't be read."
            : null;

  const writePref = (patch: Parameters<typeof updatePrefs>[0]) =>
    updatePrefs(patch).catch((e) => console.error("[prefs] update failed", e));

  return (
    // tab-size inherits to every code line below; clamp to sane bounds so
    // a hand-edited config.json can't produce a 0- or 900-column tab.
    <div
      ref={rootRef}
      // Focusable by click, so "the diff has focus" means what it looks like it
      // means. Not a tab stop: the gutter has one of its own.
      tabIndex={-1}
      className={
        prefs.diff_wrap_lines
          ? styles.root
          : `${styles.root} ${styles.rootNoWrap}`
      }
      style={{
        ["--line-no-digits" as string]: `${lineNoDigits}ch`,
        tabSize: Math.min(Math.max(prefs.diff_tab_size || 4, 1), 16),
        // A named family falls back to the app's own stack, so a font that
        // was uninstalled since it was chosen degrades instead of breaking.
        fontFamily: prefs.diff_font_family
          ? `${prefs.diff_font_family}, var(--font-mono)`
          : undefined,
        fontSize: prefs.diff_font_size
          ? `${Math.min(Math.max(prefs.diff_font_size, 8), 32)}px`
          : undefined,
      }}
    >
      <div className={styles.stickyHead}>
      <div className={styles.filePath}>
        <span className={styles.filePathText}>{file.path}</span>
        {showingText && expansion.canExpand && (
          <button
            type="button"
            className={styles.svgToggleSolo}
            aria-pressed={expansion.anyRevealed}
            disabled={expansion.loading}
            title={expansion.anyRevealed ? "Back to the changed lines" : "Show the whole file"}
            onClick={() =>
              expansion.anyRevealed ? expansion.collapse() : expansion.expandAll()
            }
          >
            {expansion.anyRevealed ? "Collapse" : "Whole file"}
          </button>
        )}
        {!file.is_binary && !svgRendered && (imagePreview || source) && (
          // Not in the stash viewer, whose diff doesn't read this preference.
          <button
            type="button"
            role="switch"
            aria-checked={!!prefs.hide_whitespace_in_diffs}
            className={`${styles.svgToggleSolo} ${prefs.hide_whitespace_in_diffs ? styles.svgToggleBtnActive : ""}`}
            title={
              prefs.hide_whitespace_in_diffs
                ? "Whitespace changes are hidden. Hunk and line staging are off while they are."
                : "Hide whitespace changes. Hunk and line staging turn off while they're hidden."
            }
            onClick={() =>
              writePref({ hide_whitespace_in_diffs: !prefs.hide_whitespace_in_diffs })
            }
          >
            Hide whitespace
          </button>
        )}
        {showingText && (
          <span className={styles.svgToggle} role="radiogroup" aria-label="Diff layout">
            {([false, true] as const).map((on) => (
              <button
                key={String(on)}
                type="button"
                role="radio"
                aria-checked={split === on}
                className={`${styles.svgToggleBtn} ${split === on ? styles.svgToggleBtnActive : ""}`}
                onClick={() => writePref({ diff_split_view: on })}
              >
                {on ? "Split" : "Unified"}
              </button>
            ))}
          </span>
        )}
        {isSvg && imagePreview && (
          <span
            className={styles.svgToggle}
            role="radiogroup"
            aria-label="SVG view"
          >
            {(["source", "rendered"] as const).map((m) => (
              <button
                key={m}
                type="button"
                role="radio"
                aria-checked={svgMode === m}
                className={`${styles.svgToggleBtn} ${svgMode === m ? styles.svgToggleBtnActive : ""}`}
                onClick={() => {
                  setSvgMode(m);
                  try {
                    localStorage.setItem(SVG_MODE_LS_KEY, m);
                  } catch {
                    // Storage blocked — the choice just won't outlive the
                    // session, which is not worth surfacing.
                  }
                }}
                title={
                  m === "source"
                    ? "Diff the SVG markup"
                    : "Show the image before and after"
                }
              >
                {m === "source" ? "Source" : "Rendered"}
              </button>
            ))}
          </span>
        )}
      </div>
      {gitlink && <GitlinkCard path={file.path} change={gitlink} />}
      {findOpen && showingText && (
        <div className={styles.findBar} role="search">
          <TextBox
            ref={findInputRef}
            className={styles.findInput}
            aria-label="Find in diff"
            placeholder="Find in diff"
            value={findQuery}
            onValueChange={setFindQuery}
            onEnter={() => stepFind(1)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && e.shiftKey) {
                e.preventDefault();
                stepFind(-1);
              }
            }}
          />
          <span className={styles.findCount} aria-live="polite">
            {findQuery ? (findCount > 0 ? `${findAt + 1} of ${findCount}` : "No matches") : ""}
          </span>
          <button
            type="button"
            className={styles.hunkAction}
            aria-label="Previous match"
            disabled={findCount === 0}
            onClick={() => stepFind(-1)}
          >
            ↑
          </button>
          <button
            type="button"
            className={styles.hunkAction}
            aria-label="Next match"
            disabled={findCount === 0}
            onClick={() => stepFind(1)}
          >
            ↓
          </button>
          <button
            type="button"
            className={styles.hunkAction}
            aria-label="Close find"
            onClick={closeFind}
          >
            ×
          </button>
        </div>
      )}
      </div>
      {showingText && expandNotice && (
        <div className={styles.expandNotice} role="status">
          {expandNotice}
        </div>
      )}
      {renderImage && <ImageDiff preview={preview} />}
      {file.is_binary && !renderImage && (
        <div className={styles.binary}>Binary file — diff not shown.</div>
      )}
      {!file.is_binary && !svgRendered && file.hunks.length === 0 && (
        <div className={styles.binary}>No textual changes.</div>
      )}
      {!svgRendered && hasBidi && (
        <div className={styles.bidiWarning} role="alert">
          ⚠ This diff contains hidden bidirectional Unicode characters that
          can change how the code reads versus how it executes ("trojan
          source"). Review it carefully.
        </div>
      )}
      {!svgRendered && eolFlip && (
        <div className={styles.bidiWarning} role="status">
          Line endings changed (
          {eolFlip === "lf-to-crlf" ? "LF → CRLF" : "CRLF → LF"}) — lines
          that differ only by their ending show as changed. Check your
          editor's EOL setting or <code>core.autocrlf</code> if this wasn't
          intentional.
        </div>
      )}
      {!svgRendered && collapsed && (
        <div className={styles.binary}>
          Large diff — {totalLines.toLocaleString()} lines. Rendering it may
          be slow.
          <button
            type="button"
            className={styles.showAnywayBtn}
            onClick={() => setShowAnyway(true)}
          >
            Show diff anyway
          </button>
        </div>
      )}
      {!gitlink && !svgRendered && !collapsed && file.hunks.map((h, hi) => (
        <Fragment key={hi}>
          {gapBlock(expansion.blocks.get(hi))}
          <div className={styles.hunk}>
            <div className={styles.hunkHeader}>
              <span className={styles.hunkHeaderText}>{h.header}</span>
              {hunkAction?.onAct && (
                <button
                  type="button"
                  className={styles.hunkAction}
                  disabled={hunkAction.busy === hi}
                  onClick={() => hunkAction.onAct?.(hi)}
                  title={hunkAction.label}
                >
                  {hunkAction.busy === hi ? "Working…" : hunkAction.label}
                </button>
              )}
            </div>
            {split ? (
              <div className={styles.splitGrid}>
                {splitPairs[hi]?.map((pair, pi) => (
                  <Fragment key={pi}>
                    {pair.left !== null ? lineRow(hi, pair.left, "L") : <div className={styles.lineEmpty} />}
                    {pair.right !== null ? lineRow(hi, pair.right, "R") : <div className={styles.lineEmpty} />}
                  </Fragment>
                ))}
              </div>
            ) : (
              h.lines.map((_, li) => lineRow(hi, li))
            )}
          </div>
        </Fragment>
      ))}
      {!svgRendered && !collapsed && gapBlock(expansion.blocks.get(file.hunks.length))}
      {linesEnabled && !svgRendered && selection.size > 0 && (
        <div className={styles.lineBar} role="toolbar" aria-label="Selected lines">
          <span className={styles.lineBarCount}>
            {selection.size} {selection.size === 1 ? "line" : "lines"} selected
          </span>
          {hunkAction?.lineActions?.map((kind) => (
            <button
              key={kind}
              type="button"
              className={`${styles.hunkAction} ${kind === "discard" ? styles.lineBarDanger : ""}`}
              disabled={hunkAction.linesBusy}
              onClick={() =>
                hunkAction.onActLines?.(
                  kind,
                  toHunkSelections(hunks, selection),
                  countSelection(hunks, selection)
                )
              }
            >
              {LINE_ACTION_LABELS[kind]}
            </button>
          ))}
          <button
            type="button"
            className={styles.hunkAction}
            onClick={() => setSelection(EMPTY_SELECTION)}
          >
            Clear
          </button>
        </div>
      )}
    </div>
  );
}
