// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import type { FileDiff } from "../../types";
import type { DiffTokens } from "../../utils/diffTokens";
import { diffSource } from "../../utils/diffTokens";
import { lineKey, selectableLines, toHunkSelections } from "../../utils/lineSelection";
import { DiffView, type HunkAction, type ImagePreviewContext } from "./DiffView";

const mocks = vi.hoisted(() => ({
  useDiffTokens: vi.fn(),
  readTextBlobAt: vi.fn(),
  readImageBlobAt: vi.fn(),
  updatePrefs: vi.fn(),
  prefs: {} as Record<string, unknown>,
}));

vi.mock("../../api", () => ({
  api: { readTextBlobAt: mocks.readTextBlobAt, readImageBlobAt: mocks.readImageBlobAt },
}));
vi.mock("../../contexts/PreferencesContext", () => ({
  usePreferences: () => ({ prefs: mocks.prefs, updatePrefs: mocks.updatePrefs }),
}));
vi.mock("../../hooks/useDiffTokens", () => ({ useDiffTokens: mocks.useDiffTokens }));

const noTokens: DiffTokens = new Map([
  ["old", new Map()],
  ["new", new Map()],
]);

beforeEach(() => {
  mocks.prefs = { diff_wrap_lines: true, diff_tab_size: 4 };
  mocks.useDiffTokens.mockReset().mockReturnValue(noTokens);
  mocks.updatePrefs.mockReset().mockResolvedValue(undefined);
  mocks.readImageBlobAt.mockReset().mockImplementation(async (_r, spec) => `data:image/png,${spec}`);
  // Lines 1-10; 4 and 8 are the ones the diff changed.
  const text = ["1", "2", "3", "four", "5", "6", "7", "eight", "9", "10", ""].join("\n");
  mocks.readTextBlobAt.mockReset().mockResolvedValue({ oid: null, text, too_big: false });
});
afterEach(cleanup);

const file = (): FileDiff => ({
  path: "a.ts",
  old_path: null,
  status: "modified",
  is_binary: false,
  hunks: [
    {
      header: "@@ -3,2 +3,2 @@",
      old_start: 3,
      old_lines: 2,
      new_start: 3,
      new_lines: 2,
      lines: [
        { kind: "context", content: "3" },
        { kind: "del", content: "4" },
        { kind: "add", content: "four" },
      ],
    },
    {
      header: "@@ -8,1 +8,1 @@",
      old_start: 8,
      old_lines: 1,
      new_start: 8,
      new_lines: 1,
      lines: [
        { kind: "del", content: "8" },
        { kind: "add", content: "eight" },
      ],
    },
  ],
});

const source = diffSource.unstaged("/r");

function view(f = file(), action?: HunkAction) {
  const r = render(<DiffView file={f} source={source} hunkAction={action} />);
  const q = (s: string) => r.container.querySelector<HTMLElement>(s);
  const all = (s: string) => [...r.container.querySelectorAll<HTMLElement>(s)];
  const button = (text: string) =>
    all("button").find((b) => b.textContent === text) as HTMLElement | undefined;
  return { ...r, q, all, button };
}

const shownLines = (all: (s: string) => HTMLElement[]) =>
  all("[data-expanded-line]").map((e) => Number(e.dataset.expandedLine));

describe("expanded context", () => {
  it("reads the file on the first click and shows the lines at their numbers", async () => {
    const { button, all } = view();
    expect(mocks.readTextBlobAt).not.toHaveBeenCalled();
    fireEvent.click(button("Show all 2")!);
    await waitFor(() => expect(shownLines(all)).toEqual([1, 2]));
    expect(mocks.readTextBlobAt).toHaveBeenCalledWith("/r", "WORK", "a.ts", expect.any(Number));
    expect(all("[data-expanded-line='2']")[0].textContent).toContain("2");
  });

  it("shows the whole file, in order, with Whole file", async () => {
    const { button, all, container } = view();
    fireEvent.click(button("Whole file")!);
    await waitFor(() => expect(shownLines(all)).toEqual([1, 2, 5, 6, 7, 9, 10]));
    const order = container.textContent!;
    expect(order.indexOf("four")).toBeLessThan(order.indexOf("eight"));
    fireEvent.click(button("Collapse")!);
    expect(shownLines(all)).toEqual([]);
  });

  it("offers nothing without a source, for an added file, or a capped one", () => {
    const stash = render(<DiffView file={file()} />);
    expect(stash.container.querySelector("[data-gap]")).toBeNull();
    cleanup();
    expect(view({ ...file(), status: "added" }).q("[data-gap]")).toBeNull();
    cleanup();
    const capped = file();
    capped.hunks[1].lines.push({ kind: "context", content: "… (9 more lines)" });
    expect(view(capped).q("[data-gap]")).toBeNull();
  });

  it("refuses a file that no longer matches the diff", async () => {
    mocks.readTextBlobAt.mockResolvedValue({ oid: null, text: "moved\n", too_big: false });
    const { button, all, q } = view();
    fireEvent.click(button("Whole file")!);
    await waitFor(() => expect(q("[role=status]")?.textContent).toContain("changed since"));
    expect(shownLines(all)).toEqual([]);
  });

  it("says so when the file is too big", async () => {
    mocks.readTextBlobAt.mockResolvedValue({ oid: null, text: null, too_big: true });
    const { button, q } = view();
    fireEvent.click(button("Whole file")!);
    await waitFor(() => expect(q("[role=status]")?.textContent).toContain("too large"));
  });
});

describe("synthetic rows stay out of selection and patches", () => {
  const act = (extra: Partial<HunkAction> = {}): HunkAction => ({
    label: "Stage hunk",
    onAct: vi.fn(),
    lineActions: ["stage"],
    onActLines: vi.fn(),
    ...extra,
  });

  it("gives a revealed row no control and leaves every index alone", async () => {
    for (const split of [false, true]) {
      mocks.prefs.diff_split_view = split;
      const f = file();
      const before = JSON.stringify(f.hunks);
      const action = act();
      const { button, all, q } = view(f, action);
      const keysBefore = all("[data-line-key]").map((g) => g.dataset.lineKey);

      fireEvent.click(button("Whole file")!);
      await waitFor(() => expect(shownLines(all).length).toBeGreaterThan(0));

      // No control on any revealed row, and the real rows keep their keys.
      for (const row of all("[data-expanded-line]")) {
        expect(row.querySelector("button, [data-line-key]")).toBeNull();
      }
      expect(all("[data-line-key]").map((g) => g.dataset.lineKey)).toEqual(keysBefore);
      // The data the patch is built from wasn't touched.
      expect(JSON.stringify(f.hunks)).toBe(before);

      // A range across the revealed gap between hunks selects only real lines.
      fireEvent.mouseDown(q("[data-line-key='0:1']")!, { button: 0 });
      fireEvent.mouseUp(document);
      fireEvent.mouseDown(q("[data-line-key='1:1']")!, { button: 0, shiftKey: true });
      fireEvent.mouseUp(document);
      fireEvent.click(q('[role="toolbar"] button')!);
      const [, selection] = (action.onActLines as ReturnType<typeof vi.fn>).mock.lastCall!;
      expect(selection).toEqual([
        { hunk_index: 0, line_indices: [1, 2], expected_lines: ["-4", "+four"] },
        { hunk_index: 1, line_indices: [0, 1], expected_lines: ["-8", "+eight"] },
      ]);

      // The hunk button still addresses the hunk git numbered.
      fireEvent.click(all("button").filter((b) => b.textContent === "Stage hunk")[1]);
      expect(action.onAct).toHaveBeenCalledWith(1);
      cleanup();
    }
  });

  it("selects with the same keys in split as in unified", () => {
    const unified = view(file(), act()).all("[data-line-key]").map((g) => g.dataset.lineKey);
    cleanup();
    mocks.prefs.diff_split_view = true;
    const splitKeys = view(file(), act()).all("[data-line-key]").map((g) => g.dataset.lineKey);
    expect([...splitKeys].sort()).toEqual([...unified].sort());
    expect(new Set(splitKeys).size).toBe(splitKeys.length);
    expect(selectableLines(file().hunks).map((p) => lineKey(p.hunk, p.line)).sort()).toEqual(
      [...splitKeys].sort()
    );
    expect(toHunkSelections(file().hunks, new Set(["x:1", "0:0"]))).toEqual([]);
  });
});

describe("split view", () => {
  beforeEach(() => {
    mocks.prefs.diff_split_view = true;
  });

  it("lays a change side by side and context on both sides", () => {
    const { q } = view();
    const grid = q("[class*=splitGrid]")!;
    const cells = [...grid.children].map((c) => c.textContent);
    expect(cells).toEqual([" 3", " 3", "-4", "+four"]);
  });

  it("leaves a blank opposite an unpaired line", () => {
    const f = file();
    f.hunks[0].lines = [{ kind: "add", content: "only" }];
    const { q } = view(f);
    const grid = q("[class*=splitGrid]")!;
    expect(grid.children[0].className).toContain("lineEmpty");
    expect(grid.children[1].textContent).toBe("+only");
  });

  it("paints tokens on both kinds of row, including revealed ones", async () => {
    // Line 3 is a hunk row, line 1 a revealed one, on the new side both.
    mocks.useDiffTokens.mockReturnValue(
      new Map([
        ["old", new Map([[4, Uint32Array.of(0, 1, 0)]])],
        [
          "new",
          new Map([
            [1, Uint32Array.of(0, 1, 0)],
            [3, Uint32Array.of(0, 1, 0)],
            [4, Uint32Array.of(0, 4, 0)],
          ]),
        ],
      ])
    );
    const { button, all } = view();
    expect(all("[class*=synKeyword]").map((s) => s.textContent)).toEqual(["3", "3", "4", "four"]);
    fireEvent.click(button("Show all 2")!);
    await waitFor(() => expect(all("[data-expanded-line='1']")).toHaveLength(2));
    for (const cell of all("[data-expanded-line='1']")) {
      expect(cell.querySelector("[class*=synKeyword]")?.textContent).toBe("1");
    }
  });

  it("hands the highlighter the revealed lines", async () => {
    const { button, all } = view();
    fireEvent.click(button("Show all 2")!);
    await waitFor(() => expect(all("[data-expanded-line]").length).toBeGreaterThan(0));
    const revealed = mocks.useDiffTokens.mock.lastCall![3] as Map<number, string>;
    expect([...revealed.entries()]).toEqual(
      expect.arrayContaining([
        [1, "1"],
        [2, "2"],
      ])
    );
  });

  it("switches through the preference", () => {
    const { button } = view();
    fireEvent.click(button("Unified")!);
    expect(mocks.updatePrefs).toHaveBeenCalledWith({ diff_split_view: false });
  });
});

describe("find in diff", () => {
  const ctrlF = () => fireEvent.keyDown(document.activeElement ?? document.body, { key: "f", ctrlKey: true });

  it("opens only with focus in the diff, and otherwise leaves the key alone", () => {
    const outer = vi.fn();
    document.addEventListener("keydown", outer);
    const { q, container } = view();
    fireEvent.keyDown(document.body, { key: "f", ctrlKey: true });
    expect(q("[role=search]")).toBeNull();
    expect(outer).toHaveBeenCalledTimes(1);

    (container.firstElementChild as HTMLElement).focus();
    ctrlF();
    expect(q("[role=search]")).not.toBeNull();
    // The titlebar's document listener must not have seen it.
    expect(outer).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(q("[role=search] input"));
    document.removeEventListener("keydown", outer);
  });

  it("stays out of a diff with no text to find", () => {
    const f = { ...file(), is_binary: true, hunks: [] };
    const { q, container } = view(f);
    (container.firstElementChild as HTMLElement).focus();
    ctrlF();
    expect(q("[role=search]")).toBeNull();
  });

  const open = async (r: ReturnType<typeof view>, query: string) => {
    (r.container.firstElementChild as HTMLElement).focus();
    ctrlF();
    fireEvent.change(r.q("[role=search] input")!, { target: { value: query } });
  };

  it("counts, marks and steps through matches, wrapping", async () => {
    const r = view();
    await open(r, "e");
    // four has none; eight has one.
    const count = () => r.q("[aria-live]")!.textContent;
    expect(count()).toBe("1 of 1");
    expect(r.q("[data-find-active]")!.textContent).toBe("e");

    fireEvent.change(r.q("[role=search] input")!, { target: { value: "o" } });
    expect(count()).toBe("1 of 1");
    fireEvent.change(r.q("[role=search] input")!, { target: { value: "zzz" } });
    expect(count()).toBe("No matches");

    fireEvent.change(r.q("[role=search] input")!, { target: { value: "4" } });
    expect(count()).toBe("1 of 1");
    fireEvent.change(r.q("[role=search] input")!, { target: { value: "t" } });
    expect(count()).toBe("1 of 1");
  });

  it("moves with Enter and Shift+Enter and the buttons", async () => {
    const f = file();
    f.hunks[0].lines[0].content = "aa";
    const r = view(f);
    await open(r, "a");
    const count = () => r.q("[aria-live]")!.textContent;
    const input = r.q("[role=search] input")!;
    expect(count()).toBe("1 of 2");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(count()).toBe("2 of 2");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(count()).toBe("1 of 2");
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(count()).toBe("2 of 2");
    fireEvent.click(r.q("[aria-label='Previous match']")!);
    expect(count()).toBe("1 of 2");
  });

  it("doesn't step on a composing Enter", async () => {
    const f = file();
    f.hunks[0].lines[0].content = "aa";
    const r = view(f);
    await open(r, "a");
    fireEvent.keyDown(r.q("[role=search] input")!, { key: "Enter", isComposing: true });
    expect(r.q("[aria-live]")!.textContent).toBe("1 of 2");
  });

  it("finds in revealed rows", async () => {
    const r = view();
    fireEvent.click(r.button("Show all 2")!);
    await waitFor(() => expect(r.all("[data-expanded-line='1']")).toHaveLength(1));
    await open(r, "1");
    expect(r.q("[data-expanded-line='1'] [data-find-active]")!.textContent).toBe("1");
  });

  it("keeps token spans intact under a mark", () => {
    mocks.useDiffTokens.mockReturnValue(
      new Map([
        ["old", new Map()],
        ["new", new Map([[4, Uint32Array.of(0, 4, 0)]])],
      ])
    );
    const r = view();
    (r.container.firstElementChild as HTMLElement).focus();
    ctrlF();
    fireEvent.change(r.q("[role=search] input")!, { target: { value: "ou" } });
    const mark = r.q("[data-find-active]")!;
    expect(mark.textContent).toBe("ou");
    expect(mark.className).toContain("synKeyword");
    expect(mark.parentElement!.textContent).toBe("four");
  });

  it("Escape closes the bar first, and only the bar", async () => {
    const action: HunkAction = { lineActions: ["stage"], onActLines: vi.fn() };
    const r = view(file(), action);
    fireEvent.click(r.q("[data-line-key='0:1']")!, { detail: 0 });
    await open(r, "a");
    fireEvent.keyDown(r.q("[role=search] input")!, { key: "Escape" });
    expect(r.q("[role=search]")).toBeNull();
    expect(r.q('[role="toolbar"]')).not.toBeNull();
    expect(document.activeElement).toBe(r.container.firstElementChild);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(r.q('[role="toolbar"]')).toBeNull();
  });

  it("marks both sides of a split context row but counts it once", async () => {
    mocks.prefs.diff_split_view = true;
    const r = view();
    await open(r, "3");
    expect(r.q("[aria-live]")!.textContent).toBe("1 of 1");
    expect(r.all("[data-find-active]")).toHaveLength(2);
  });
});

describe("whitespace control", () => {
  it("writes the preference", () => {
    const { button } = view();
    fireEvent.click(button("Hide whitespace")!);
    expect(mocks.updatePrefs).toHaveBeenCalledWith({ hide_whitespace_in_diffs: true });
  });

  it("stays reachable when hiding whitespace left nothing to show", () => {
    mocks.prefs.hide_whitespace_in_diffs = true;
    const { button } = view({ ...file(), hunks: [] });
    expect(button("Hide whitespace")!.getAttribute("aria-checked")).toBe("true");
  });

  it("isn't offered where the diff doesn't read the preference", () => {
    const r = render(<DiffView file={file()} />);
    expect(r.container.textContent).not.toContain("Hide whitespace");
  });
});

describe("image comparison", () => {
  const image = (status = "modified"): FileDiff => ({
    path: "i.png",
    old_path: null,
    status: status as FileDiff["status"],
    is_binary: true,
    hunks: [],
  });
  const srcs = (c: HTMLElement) => [...c.querySelectorAll("img")].map((i) => i.getAttribute("src"));
  const modes = ["2-up", "Swipe", "Onion skin", "Difference"];

  // Committed A, staged B, on disk C. `window.rs` proves each spec reads the
  // right bytes against real git; this proves each diff asks for the right pair.
  const ends: [string, ImagePreviewContext, string[]][] = [
    ["staged: A to B", { repoPath: "/r", spec: "INDEX" }, ["HEAD", "INDEX"]],
    ["unstaged: B to C", { repoPath: "/r", spec: "WORK" }, ["INDEX", "WORK"]],
    ["a commit", { repoPath: "/r", spec: "abc" }, ["abc^", "abc"]],
    ["a range", { repoPath: "/r", spec: "z", beforeSpec: "a^" }, ["a^", "z"]],
    ["a conflict", { repoPath: "/r", spec: "WORK", beforeSpec: "HEAD" }, ["HEAD", "WORK"]],
  ];

  it.each(ends)("%s, in every mode", async (_name, ctx, specs) => {
    const { container } = render(<DiffView file={image()} imagePreview={ctx} />);
    const expected = specs.map((s) => `data:image/png,${s}`);
    await waitFor(() => expect(srcs(container)).toEqual(expected));
    for (const label of modes) {
      fireEvent.click([...container.querySelectorAll("button")].find((b) => b.textContent === label)!);
      expect(srcs(container)).toEqual(expected);
    }
    expect(mocks.readImageBlobAt.mock.calls.map((c) => c[1])).toEqual(specs);
  });

  it("applies each mode to the after image", async () => {
    const { container } = render(<DiffView file={image()} imagePreview={{ repoPath: "/r", spec: "WORK" }} />);
    await waitFor(() => expect(srcs(container)).toHaveLength(2));
    const pick = (label: string) =>
      fireEvent.click([...container.querySelectorAll("button")].find((b) => b.textContent === label)!);
    const after = () => [...container.querySelectorAll("img")][1];

    pick("Swipe");
    expect(after().style.clipPath).toContain("50%");
    fireEvent.change(container.querySelector("input[type=range]")!, { target: { value: "20" } });
    expect(after().style.clipPath).toContain("20%");

    pick("Onion skin");
    // The one slider carries over; only what it drives changes.
    expect(after().style.opacity).toBe("0.2");

    pick("Difference");
    expect(after().style.mixBlendMode).toBe("difference");
    expect(container.querySelector("input[type=range]")).toBeNull();
    pick("2-up");
    localStorage.clear();
  });

  it("re-reads when the same file refreshes, with no flash of loading", async () => {
    const ctx = { repoPath: "/r", spec: "WORK" };
    const { container, rerender } = render(<DiffView file={image()} imagePreview={ctx} />);
    await waitFor(() => expect(srcs(container)).toHaveLength(2));
    mocks.readImageBlobAt.mockImplementation(async (_r, spec) => `data:image/png,new-${spec}`);
    rerender(<DiffView file={image()} imagePreview={ctx} />);
    expect(container.textContent).not.toContain("Loading");
    await waitFor(() => expect(srcs(container)[1]).toBe("data:image/png,new-WORK"));
  });

  it("offers no comparison with only one side", async () => {
    const { container } = render(<DiffView file={image("added")} imagePreview={{ repoPath: "/r", spec: "WORK" }} />);
    await waitFor(() => expect(srcs(container)).toHaveLength(1));
    expect(container.querySelector("[aria-label='Image comparison']")).toBeNull();
  });
});
