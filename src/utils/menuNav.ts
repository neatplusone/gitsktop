/** Arrow traversal for menus. Separators and disabled items are skipped, and it
 *  wraps, as native menus do. */
export interface NavItem {
  separator?: boolean;
  disabled?: boolean;
}

/** The next usable index from `from` in direction `dir`, or -1 if none. `from` of
 *  -1 with dir 1 finds the first item, and with dir -1 the last. */
export function nextMenuIndex(items: NavItem[], from: number, dir: 1 | -1): number {
  const n = items.length;
  if (n === 0) return -1;
  let i = from === -1 && dir === -1 ? n : from;
  for (let step = 0; step < n; step++) {
    i = (i + dir + n) % n;
    if (!items[i].separator && !items[i].disabled) return i;
  }
  return -1;
}

export function adjacentMenu(count: number, current: number, dir: 1 | -1): number {
  return (current + dir + count) % count;
}
