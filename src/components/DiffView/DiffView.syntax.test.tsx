// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";
import type { DiffLine, FileDiff } from "../../types";
import type { DiffTokens } from "../../utils/diffTokens";
import { diffSource } from "../../utils/diffTokens";
import { DiffView, type HunkAction } from "./DiffView";

const mocks = vi.hoisted(() => ({
  useDiffTokens: vi.fn(),
  prefs: { diff_wrap_lines: true, diff_tab_size: 4, diff_syntax_highlighting: true },
}));

vi.mock("../../api", () => ({ api: {} }));
vi.mock("../../contexts/PreferencesContext", () => ({
  usePreferences: () => ({ prefs: mocks.prefs }),
}));
vi.mock("../../hooks/useDiffTokens", () => ({ useDiffTokens: mocks.useDiffTokens }));

afterEach(cleanup);

const fileWith = (lines: DiffLine[], path = "a.ts"): FileDiff => ({
  path,
  old_path: null,
  status: "modified",
  is_binary: false,
  hunks: [{ header: "@@", old_start: 1, old_lines: 1, new_start: 1, new_lines: 1, lines }],
});

const empty: DiffTokens = new Map([
  ["old", new Map()],
  ["new", new Map()],
]);
const keywordAt = (lineNo: number, len: number): DiffTokens =>
  new Map([
    ["old", new Map()],
    ["new", new Map([[lineNo, Uint32Array.of(0, len, 0)]])],
  ]);

beforeEach(() => {
  mocks.prefs.diff_syntax_highlighting = true;
  mocks.useDiffTokens.mockReset().mockReturnValue(empty);
});

const enabledArg = () => mocks.useDiffTokens.mock.lastCall![2];

describe("DiffView highlighting", () => {
  it("renders plain text with no spans before tokens arrive", () => {
    const { container } = render(<DiffView file={fileWith([{ kind: "add", content: "const a" }])} />);
    expect(container.querySelector("[class*=syn]")).toBeNull();
    expect(container.textContent).toContain("const a");
  });

  it("adds spans and leaves the text identical", () => {
    mocks.useDiffTokens.mockReturnValue(keywordAt(1, 5));
    const { container } = render(<DiffView file={fileWith([{ kind: "add", content: "const a" }])} />);
    const span = container.querySelector("[class*=synKeyword]")!;
    expect(span.textContent).toBe("const");
    expect(span.parentElement!.textContent).toBe("const a");
  });

  it("renders markup in a diff as text, even inside a token", () => {
    const content = "<img src=x onerror=alert(1)>";
    mocks.useDiffTokens.mockReturnValue(keywordAt(1, 4));
    const { container } = render(<DiffView file={fileWith([{ kind: "add", content }])} />);
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain(content);
  });

  it("keeps the gutter out of it: the same selection works with tokens on", () => {
    mocks.useDiffTokens.mockReturnValue(keywordAt(1, 5));
    const action: HunkAction = { lineActions: ["stage"], onActLines: vi.fn() };
    const { container } = render(
      <DiffView file={fileWith([{ kind: "add", content: "const a" }])} hunkAction={action} />
    );
    const gutter = container.querySelector<HTMLElement>("[data-line-key='0:0']")!;
    expect(gutter.textContent).toBe("+");
    expect(gutter.querySelector("span")).toBeNull();
    expect(gutter.getAttribute("aria-label")).toBe("Select line: const a");
    fireEvent.mouseDown(gutter, { button: 0 });
    expect(gutter.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(container.querySelector('[role="toolbar"] button')!);
    expect(action.onActLines).toHaveBeenCalledWith(
      "stage",
      [{ hunk_index: 0, line_indices: [0], expected_lines: ["+const a"] }],
      expect.anything()
    );
  });

  it("does not clear a selection when tokens land", () => {
    const file = fileWith([{ kind: "add", content: "const a" }]);
    const action: HunkAction = { lineActions: ["stage"], onActLines: vi.fn() };
    const { container, rerender } = render(<DiffView file={file} hunkAction={action} />);
    fireEvent.mouseDown(container.querySelector("[data-line-key='0:0']")!, { button: 0 });
    mocks.useDiffTokens.mockReturnValue(keywordAt(1, 5));
    rerender(<DiffView file={file} hunkAction={action} />);
    expect(container.querySelector("[class*=synKeyword]")).not.toBeNull();
    expect(container.querySelector("[data-line-key='0:0']")!.getAttribute("aria-checked")).toBe("true");
  });

  it("highlights a no_newline line and adds nothing to its text", () => {
    mocks.useDiffTokens.mockReturnValue(keywordAt(1, 5));
    const { container } = render(
      <DiffView file={fileWith([{ kind: "add", content: "const a", no_newline: true }])} />
    );
    expect(container.querySelector("[class*=synKeyword]")!.textContent).toBe("const");
    expect(container.querySelector("[class*=synKeyword]")!.parentElement!.textContent).toBe("const a");
  });

  it("leaves a conflict marker plain", () => {
    mocks.useDiffTokens.mockReturnValue(keywordAt(1, 7));
    const { container } = render(<DiffView file={fileWith([{ kind: "add", content: "<<<<<<< ours" }])} />);
    expect(container.querySelector("[class*=synKeyword]")).toBeNull();
  });

  it("is off when the preference is off", () => {
    mocks.prefs.diff_syntax_highlighting = false;
    render(<DiffView file={fileWith([{ kind: "add", content: "a" }])} />);
    expect(enabledArg()).toBe(false);
  });

  it("is off for a large diff until shown, then on under the cap", () => {
    const lines = (n: number): DiffLine[] =>
      Array.from({ length: n }, () => ({ kind: "add", content: "a" }));
    const { container } = render(<DiffView file={fileWith(lines(5001))} />);
    expect(enabledArg()).toBe(false);
    fireEvent.click(container.querySelector("button[class*=showAnyway]")!);
    expect(enabledArg()).toBe(true);
    cleanup();

    const { container: huge } = render(<DiffView file={fileWith(lines(20001))} />);
    fireEvent.click(huge.querySelector("button[class*=showAnyway]")!);
    expect(enabledArg()).toBe(false);
    // Rendering 25,000 rows in jsdom takes seconds, more on a loaded machine.
  }, 30_000);

  it("derives each diff's source from the preview, and an explicit one wins", () => {
    const f = fileWith([{ kind: "add", content: "a" }]);
    const sourceFor = (el: React.ReactElement) => {
      render(el);
      const source = mocks.useDiffTokens.mock.lastCall![1];
      cleanup();
      return source;
    };
    expect(sourceFor(<DiffView file={f} />)).toBeUndefined();
    expect(sourceFor(<DiffView file={f} imagePreview={{ repoPath: "/r", spec: "WORK" }} />)).toEqual(
      diffSource.unstaged("/r")
    );
    expect(sourceFor(<DiffView file={f} imagePreview={{ repoPath: "/r", spec: "INDEX" }} />)).toEqual(
      diffSource.staged("/r")
    );
    expect(sourceFor(<DiffView file={f} imagePreview={{ repoPath: "/r", spec: "abc" }} />)).toEqual(
      diffSource.commit("/r", "abc")
    );
    expect(
      sourceFor(<DiffView file={f} imagePreview={{ repoPath: "/r", spec: "head", beforeSpec: "mb" }} />)
    ).toEqual(diffSource.compare("/r", "mb", "head"));
    expect(
      sourceFor(
        <DiffView
          file={f}
          imagePreview={{ repoPath: "/r", spec: "b" }}
          source={diffSource.range("/r", "a", "b")}
        />
      )
    ).toEqual(diffSource.range("/r", "a", "b"));
  });
});
