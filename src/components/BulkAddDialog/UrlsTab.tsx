import { useMemo } from "react";
import { parseUrlList, type ParsedUrlLine } from "../../utils/repoUrl";
import styles from "./BulkAddDialog.module.css";

/// Per-line collision policy. When the precomputed `<parent>/<name>` already
/// exists on disk, `skip` filters the row out of the batch and `rename`
/// auto-increments to `<name>-2` (or `-3` etc) until a free path is found.
export type Collision = "skip" | "rename";

/// Decisions the parent dialog needs to track for each URL row in the
/// preview list. Mirrors the inputs to `precomputePaths()` below.
export interface UrlsTabSelection {
  /** Map of `parsed.url` → user choice. Rows whose URL isn't in the map
   *  default to `included: true, collision: "skip"`. */
  overrides: Map<string, { included: boolean; collision: Collision }>;
}

interface Props {
  text: string;
  onTextChange: (next: string) => void;
  parent: string;
  /** Per-row metadata: collision detected against the chosen parent dir.
   *  Computed by the parent dialog (it's the only one that knows the FS). */
  collisions: Map<string, boolean>;
  selection: UrlsTabSelection;
  onSelectionChange: (next: UrlsTabSelection) => void;
  disabled?: boolean;
}

export function UrlsTab({
  text,
  onTextChange,
  parent,
  collisions,
  selection,
  onSelectionChange,
  disabled,
}: Props) {
  const parsed = useMemo(() => parseUrlList(text), [text]);
  const valid = parsed.filter((r) => r.valid);
  const invalid = parsed.filter((r) => !r.valid);

  const getOverride = (url: string) =>
    selection.overrides.get(url) ?? { included: true, collision: "skip" as Collision };

  const setOverride = (
    url: string,
    patch: Partial<{ included: boolean; collision: Collision }>,
  ) => {
    const next = new Map(selection.overrides);
    const cur = getOverride(url);
    next.set(url, { ...cur, ...patch });
    onSelectionChange({ overrides: next });
  };

  const setAllCollisions = (col: Collision) => {
    const next = new Map(selection.overrides);
    for (const row of valid) {
      if (!collisions.get(row.url)) continue;
      const cur = next.get(row.url) ?? { included: true, collision: "skip" as Collision };
      next.set(row.url, { ...cur, collision: col });
    }
    onSelectionChange({ overrides: next });
  };

  const collisionCount = valid.filter((r) => collisions.get(r.url)).length;

  return (
    <>
      <div className={styles.row}>
        <label className={styles.label} htmlFor="bulk-urls">
          Repository URLs (one per line)
        </label>
        <textarea
          id="bulk-urls"
          className={styles.textarea}
          value={text}
          onChange={(e) => onTextChange(e.target.value)}
          placeholder={
            "https://github.com/owner/repo.git\n" +
            "git@gitlab.com:owner/repo.git\n" +
            "# lines starting with # are skipped"
          }
          spellCheck={false}
          disabled={disabled}
        />
        <div className={styles.helperLine}>
          {valid.length} valid URL{valid.length === 1 ? "" : "s"} ready.
          {invalid.length > 0 && (
            <>
              {" "}
              <strong>{invalid.length}</strong> line
              {invalid.length === 1 ? "" : "s"} couldn't be parsed.
            </>
          )}
        </div>
        {invalid.length > 0 && (
          <div className={styles.warnLine}>
            Unparseable lines (these will be skipped):
            <ul style={{ margin: "4px 0 0 16px", padding: 0 }}>
              {invalid.slice(0, 4).map((row) => (
                <li key={row.lineNo} style={{ fontFamily: "var(--font-mono)" }}>
                  L{row.lineNo}: {row.url}
                </li>
              ))}
              {invalid.length > 4 && (
                <li>and {invalid.length - 4} more…</li>
              )}
            </ul>
          </div>
        )}
      </div>

      {valid.length > 0 && (
        <div className={styles.row}>
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
            }}
          >
            <span className={styles.label}>
              {valid.filter((r) => getOverride(r.url).included).length} of {valid.length} selected
            </span>
            {collisionCount > 0 && (
              <span className={styles.label} style={{ display: "flex", gap: 6 }}>
                <strong>{collisionCount}</strong> target collision
                {collisionCount === 1 ? "" : "s"}:
                <button
                  type="button"
                  className={styles.smallBtn}
                  onClick={() => setAllCollisions("skip")}
                  disabled={disabled}
                >
                  Skip all
                </button>
                <button
                  type="button"
                  className={styles.smallBtn}
                  onClick={() => setAllCollisions("rename")}
                  disabled={disabled}
                >
                  Rename all
                </button>
              </span>
            )}
          </div>
          <div className={styles.previewList}>
            {valid.map((row) => (
              <PreviewRow
                key={row.url}
                row={row}
                parent={parent}
                collision={collisions.get(row.url) ?? false}
                included={getOverride(row.url).included}
                policy={getOverride(row.url).collision}
                onToggle={() =>
                  setOverride(row.url, {
                    included: !getOverride(row.url).included,
                  })
                }
                onSetPolicy={(p) => setOverride(row.url, { collision: p })}
                disabled={disabled}
              />
            ))}
          </div>
        </div>
      )}
    </>
  );
}

function PreviewRow({
  row,
  parent,
  collision,
  included,
  policy,
  onToggle,
  onSetPolicy,
  disabled,
}: {
  row: ParsedUrlLine;
  parent: string;
  collision: boolean;
  included: boolean;
  policy: Collision;
  onToggle: () => void;
  onSetPolicy: (p: Collision) => void;
  disabled?: boolean;
}) {
  const target = parent
    ? `${parent.replace(/\/+$/, "")}/${row.name}`
    : "(pick a parent dir)";
  return (
    <div className={styles.previewRow}>
      <input
        type="checkbox"
        className={styles.checkbox}
        checked={included}
        onChange={onToggle}
        disabled={disabled}
        aria-label={`Include ${row.url}`}
      />
      <div className={styles.previewMain}>
        <span className={styles.previewName} title={row.url}>
          {row.name || "(invalid name)"}
        </span>
        <span className={styles.previewTarget} title={target}>
          {target}
        </span>
      </div>
      {collision && (
        <button
          type="button"
          className={`${styles.collisionPill} ${styles.collisionPillActive}`}
          onClick={() => onSetPolicy(policy === "skip" ? "rename" : "skip")}
          disabled={disabled}
          title={
            policy === "skip"
              ? "Skip — folder already exists. Click to rename instead."
              : "Rename to next free path. Click to skip instead."
          }
        >
          {policy === "skip" ? "exists — skip" : "rename"}
        </button>
      )}
    </div>
  );
}
