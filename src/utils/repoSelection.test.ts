import { describe, expect, it } from "vitest";
import { clickSelect, NO_SELECTION } from "./repoSelection";

const rows = ["a", "b", "c", "d"];

describe("clickSelect", () => {
  it("picks the open repository along with the first Ctrl+clicked one", () => {
    expect(clickSelect(NO_SELECTION, rows, "c", "a", false).paths).toEqual(["a", "c"]);
  });

  it("picks just the clicked row when nothing is open", () => {
    expect(clickSelect(NO_SELECTION, rows, null, "b", false).paths).toEqual(["b"]);
    expect(clickSelect(NO_SELECTION, rows, "b", "b", false).paths).toEqual(["b"]);
  });

  it("toggles, and lets the open repository be left out", () => {
    const two = clickSelect(NO_SELECTION, rows, "a", "c", false);
    const three = clickSelect(two, rows, "a", "d", false);
    expect(clickSelect(three, rows, "a", "a", false).paths).toEqual(["c", "d"]);
  });

  it("selects a range in either direction, keeping its start", () => {
    const start = clickSelect(NO_SELECTION, rows, null, "c", false);
    const up = clickSelect(start, rows, null, "a", true);
    expect(up).toEqual({ paths: ["a", "b", "c"], anchor: "c" });
    expect(clickSelect(up, rows, null, "d", true).paths).toEqual(["c", "d"]);
  });

  it("starts a range at the open repository", () => {
    expect(clickSelect(NO_SELECTION, rows, "b", "d", true).paths).toEqual(["b", "c", "d"]);
  });

  it("forgets rows a filter has hidden", () => {
    const sel = { paths: ["a", "b"], anchor: "a" };
    expect(clickSelect(sel, ["b", "c"], "a", "c", false).paths).toEqual(["b", "c"]);
    expect(clickSelect(sel, ["b", "c"], "a", "c", true).paths).toEqual(["c"]);
  });
});
