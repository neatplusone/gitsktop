import styles from "./FuzzyHighlight.module.css";

/** Renders `text` with the fuzzy-matched characters emphasised.
 * `positions` are code-unit indices (matching `fuzzyMatch`), so split by code
 * unit to keep them aligned. Empty positions → plain text. Shared by the
 * branch popover and the Ctrl+K search. */
export function FuzzyHighlight({
  text,
  positions,
}: {
  text: string;
  positions: number[];
}) {
  if (positions.length === 0) return <>{text}</>;
  const set = new Set(positions);
  return (
    <>
      {text.split("").map((ch, i) =>
        set.has(i) ? (
          <mark key={i} className={styles.hl}>
            {ch}
          </mark>
        ) : (
          ch
        )
      )}
    </>
  );
}
