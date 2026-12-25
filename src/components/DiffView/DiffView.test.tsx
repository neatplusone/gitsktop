// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";
import type { FileDiff } from "../../types";
import { DiffView, type HunkAction } from "./DiffView";

vi.mock("../../api", () => ({ api: {} }));
vi.mock("../../contexts/PreferencesContext", () => ({
  usePreferences: () => ({ prefs: { diff_wrap_lines: true, diff_tab_size: 4 } }),
}));

afterEach(cleanup);

const file = (): FileDiff => ({
  path: "a.txt",
  old_path: null,
  status: "modified",
  is_binary: false,
  hunks: [
    {
      header: "@@ -1,3 +1,3 @@",
      old_start: 1,
      old_lines: 3,
      new_start: 1,
      new_lines: 3,
      lines: [
        { kind: "context", content: "a" },
        { kind: "del", content: "b" },
        { kind: "add", content: "B" },
        { kind: "add", content: "C" },
      ],
    },
  ],
});

function setup(action: Partial<HunkAction> = {}) {
  const onActLines = vi.fn();
  const props: HunkAction = {
    lineActions: ["stage", "discard"],
    onActLines,
    ...action,
  };
  const view = render(<DiffView file={file()} hunkAction={props} />);
  const gutters = () =>
    [...view.container.querySelectorAll<HTMLElement>("[data-line-key]")];
  const bar = () => view.container.querySelector('[role="toolbar"]');
  return { view, onActLines, gutters, bar, props };
}

describe("DiffView line selection", () => {
  it("offers a gutter control only on changed lines, one tab stop in all", () => {
    const { gutters } = setup();
    expect(gutters().map((g) => g.dataset.lineKey)).toEqual(["0:1", "0:2", "0:3"]);
    expect(gutters().filter((g) => g.tabIndex === 0)).toHaveLength(1);
  });

  it("has no gutter controls without line actions", () => {
    const { gutters } = setup({ lineActions: [], onActLines: undefined });
    expect(gutters()).toHaveLength(0);
  });

  it("drags across lines, then acts with the selected text", () => {
    const { gutters, bar, onActLines } = setup();
    fireEvent.mouseDown(gutters()[0], { button: 0 });
    fireEvent.mouseEnter(gutters()[1]);
    fireEvent.mouseUp(document);
    // After the mouse is up, passing over a line selects nothing.
    fireEvent.mouseEnter(gutters()[2]);
    expect(bar()?.textContent).toContain("2 lines selected");
    fireEvent.click(bar()!.querySelectorAll("button")[0]);
    expect(onActLines).toHaveBeenCalledWith(
      "stage",
      [{ hunk_index: 0, line_indices: [1, 2], expected_lines: ["-b", "+B"] }],
      { added: 1, removed: 1 }
    );
  });

  it("works from the keyboard: click toggles, arrows move, shift extends", () => {
    const { gutters, bar } = setup();
    fireEvent.click(gutters()[0], { detail: 0 });
    expect(bar()?.textContent).toContain("1 line selected");
    fireEvent.keyDown(gutters()[0], { key: "ArrowDown", shiftKey: true });
    expect(bar()?.textContent).toContain("2 lines selected");
    expect(document.activeElement).toBe(gutters()[1]);
    expect(gutters()[1].tabIndex).toBe(0);
  });

  it("clears on Escape, but leaves it alone while an action is in front", () => {
    const first = setup({ linesBusy: true });
    fireEvent.click(first.gutters()[0], { detail: 0 });
    fireEvent.keyDown(document, { key: "Escape" });
    expect(first.bar()).not.toBeNull();
    cleanup();

    const second = setup();
    fireEvent.click(second.gutters()[0], { detail: 0 });
    fireEvent.keyDown(document, { key: "Escape" });
    expect(second.bar()).toBeNull();
  });

  it("clears when the diff reloads, since the indices no longer apply", () => {
    const { view, gutters, bar, props } = setup();
    fireEvent.click(gutters()[0], { detail: 0 });
    expect(bar()).not.toBeNull();
    view.rerender(<DiffView file={file()} hunkAction={props} />);
    expect(bar()).toBeNull();
  });

  it("keeps the selection across a re-render of the same diff", () => {
    const f = file();
    const hunkAction: HunkAction = { lineActions: ["stage"], onActLines: vi.fn() };
    const view = render(<DiffView file={f} hunkAction={hunkAction} />);
    fireEvent.click(view.container.querySelector("[data-line-key]")!, { detail: 0 });
    view.rerender(<DiffView file={f} hunkAction={{ ...hunkAction }} />);
    expect(view.container.querySelector('[role="toolbar"]')).not.toBeNull();
  });
});
