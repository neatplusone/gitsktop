// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import type { FileDiff } from "../../types";
import type { DiffTokens } from "../../utils/diffTokens";
import { diffSource, hunkLineNumbers } from "../../utils/diffTokens";
import { DiffView, type HunkAction } from "./DiffView";

const mocks = vi.hoisted(() => ({
  useDiffTokens: vi.fn(),
  readTextBlobAt: vi.fn(),
  prefs: {} as Record<string, unknown>,
}));
vi.mock("../../api", () => ({ api: { readTextBlobAt: mocks.readTextBlobAt } }));
vi.mock("../../contexts/PreferencesContext", () => ({
  usePreferences: () => ({ prefs: mocks.prefs, updatePrefs: vi.fn(async () => {}) }),
}));
vi.mock("../../hooks/useDiffTokens", () => ({ useDiffTokens: mocks.useDiffTokens }));

const noTokens: DiffTokens = new Map([
  ["old", new Map()],
  ["new", new Map()],
]);

// An added line shifts the new side, so the two columns visibly differ.
const file = (): FileDiff => ({
  path: "a.ts",
  old_path: null,
  status: "modified",
  is_binary: false,
  hunks: [
    {
      header: "@@ -3,2 +3,3 @@",
      old_start: 3,
      old_lines: 2,
      new_start: 3,
      new_lines: 3,
      lines: [
        { kind: "context", content: "c3" },
        { kind: "del", content: "d4" },
        { kind: "add", content: "a4" },
        { kind: "add", content: "a5" },
      ],
    },
  ],
});

beforeEach(() => {
  mocks.prefs = { diff_wrap_lines: true, diff_tab_size: 4 };
  mocks.useDiffTokens.mockReset().mockReturnValue(noTokens);
  const text = ["1", "2", "c3", "a4", "a5", "6", "7", ""].join("\n");
  mocks.readTextBlobAt.mockReset().mockResolvedValue({ oid: null, text, too_big: false });
});
afterEach(cleanup);

const nos = (row: Element) => {
  const el = row.querySelector("[data-old], [data-new]")!;
  return ["data-old", "data-new"].flatMap((a) => (el.hasAttribute(a) ? [el.getAttribute(a)] : []));
};
const rowOf = (c: HTMLElement, text: string) =>
  [...c.querySelectorAll('[class*="line"]')].find(
    (r) => r.querySelector("[data-old], [data-new]") && r.textContent?.includes(text)
  )!;

describe("hunkLineNumbers", () => {
  it("numbers each side and skips the truncation marker", () => {
    const h = file().hunks[0];
    h.lines.push({ kind: "context", content: "… (3 more lines)" });
    expect(hunkLineNumbers(h)).toEqual([
      { old: 3, new: 3 },
      { old: 4, new: null },
      { old: null, new: 4 },
      { old: null, new: 5 },
      { old: null, new: null },
    ]);
  });
});

describe("line numbers", () => {
  it("shows both sides in unified", () => {
    const { container } = render(<DiffView file={file()} />);
    expect(nos(rowOf(container, "c3"))).toEqual(["3", "3"]);
    expect(nos(rowOf(container, "d4"))).toEqual(["4", ""]);
    expect(nos(rowOf(container, "a5"))).toEqual(["", "5"]);
  });

  it("shows each cell's own side in split", () => {
    mocks.prefs.diff_split_view = true;
    const { container } = render(<DiffView file={file()} />);
    expect(nos(rowOf(container, "d4"))).toEqual(["4"]);
    expect(nos(rowOf(container, "a4"))).toEqual(["4"]);
    expect(nos(rowOf(container, "a5"))).toEqual(["5"]);
  });

  it("aren't part of the row's text, so copying and find can't pick them up", () => {
    const { container } = render(<DiffView file={file()} />);
    expect(rowOf(container, "d4").textContent).toBe("-d4");
  });

  it.each([false, true])("number revealed rows with both sides (split %s)", async (split) => {
    mocks.prefs.diff_split_view = split;
    const { container, getByText } = render(
      <DiffView file={file()} source={diffSource.unstaged("/r")} />
    );
    await waitFor(() => expect(getByText("Whole file")).toBeTruthy());
    fireEvent.click(getByText("Whole file"));
    const rows = () => [...container.querySelectorAll("[data-expanded-line]")];
    await waitFor(() => expect(rows().length).toBeGreaterThan(0));
    const first = (line: string) =>
      rows().filter((r) => r.getAttribute("data-expanded-line") === line);
    // Above the hunk the sides agree; below it the new side has moved on by one.
    if (split) {
      expect(first("6").map((r) => nos(r))).toEqual([["5"], ["6"]]);
    } else {
      expect(nos(first("1")[0])).toEqual(["1", "1"]);
      expect(nos(first("6")[0])).toEqual(["5", "6"]);
    }
  });

  it("don't get in the way of selecting with the gutter", () => {
    const onActLines = vi.fn();
    const hunkAction: HunkAction = { lineActions: ["stage"], onActLines };
    const { container, getByText } = render(<DiffView file={file()} hunkAction={hunkAction} />);
    const row = rowOf(container, "d4");
    // A press on the number selects nothing.
    fireEvent.mouseDown(row.querySelector("[data-old]")!);
    fireEvent.mouseUp(window);
    expect(container.querySelector('[role="toolbar"]')).toBeNull();
    // The gutter still does, and the number is not inside its button.
    const gutter = row.querySelector("button")!;
    expect(gutter.querySelector("[data-old], [data-new]")).toBeNull();
    fireEvent.mouseDown(gutter, { button: 0 });
    fireEvent.mouseUp(window);
    expect(getByText("1 line selected")).toBeTruthy();
  });
});
