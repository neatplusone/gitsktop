import { describe, expect, it } from "vitest";
import { adjacentMenu, nextMenuIndex } from "./menuNav";

const items = [
  { disabled: true },
  {},
  { separator: true },
  { disabled: true },
  {},
];

describe("menu traversal", () => {
  it("skips separators and disabled items", () => {
    expect(nextMenuIndex(items, -1, 1)).toBe(1);
    expect(nextMenuIndex(items, 1, 1)).toBe(4);
  });
  it("wraps both ways", () => {
    expect(nextMenuIndex(items, 4, 1)).toBe(1);
    expect(nextMenuIndex(items, 1, -1)).toBe(4);
    expect(nextMenuIndex(items, -1, -1)).toBe(4);
  });
  it("reports nothing usable", () => {
    expect(nextMenuIndex([{ disabled: true }], -1, 1)).toBe(-1);
    expect(nextMenuIndex([], -1, 1)).toBe(-1);
  });
  it("moves between menus with wrap", () => {
    expect(adjacentMenu(6, 5, 1)).toBe(0);
    expect(adjacentMenu(6, 0, -1)).toBe(5);
  });
});
