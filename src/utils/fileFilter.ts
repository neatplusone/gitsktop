/**
 * The file-list filter, shared by the Changes tab and a commit's changed
 * files so the same text finds the same rows in both. A case-insensitive
 * substring of the path, or of the path it was renamed or copied from.
 */
export function matchesFileFilter(
  path: string,
  oldPath: string | null | undefined,
  query: string
): boolean {
  if (!query) return true;
  const lower = query.toLowerCase();
  return (
    path.toLowerCase().includes(lower) ||
    (oldPath?.toLowerCase().includes(lower) ?? false)
  );
}
