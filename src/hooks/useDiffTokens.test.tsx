// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { DiffHunk, FileDiff, TextBlob } from "../types";
import { MAX_BLOB_BYTES, diffSource, type DiffSource, type FileTokens } from "../utils/diffTokens";
import { clearDiffTokenCache, useDiffTokens } from "./useDiffTokens";

const mocks = vi.hoisted(() => ({
  resolveBlobOid: vi.fn(),
  readTextBlobAt: vi.fn(),
  tokenizeInWorker: vi.fn(),
}));

vi.mock("../api", () => ({
  api: { resolveBlobOid: mocks.resolveBlobOid, readTextBlobAt: mocks.readTextBlobAt },
}));
vi.mock("../utils/syntaxClient", () => ({ tokenizeInWorker: mocks.tokenizeInWorker }));

/** One token covering the first character of every line. */
function tokensFor(text: string): FileTokens {
  const count = text.split("\n").length;
  const offsets = new Uint32Array(count + 1).map((_, i) => i);
  const data = new Uint32Array(count * 3);
  for (let i = 0; i < count; i++) data.set([0, 1, 2], i * 3);
  return { offsets, data };
}

const hunk = (start: number, content: string): DiffHunk => ({
  header: "",
  old_start: start,
  old_lines: 1,
  new_start: start,
  new_lines: 1,
  lines: [{ kind: "context", content }],
});

const file = (path: string, hunks: DiffHunk[]): FileDiff => ({
  path,
  old_path: null,
  status: "modified",
  is_binary: false,
  hunks,
});

const blob = (text: string, oid: string | null = "oid1"): TextBlob => ({ oid, text, too_big: false });

afterEach(cleanup);

beforeEach(() => {
  clearDiffTokenCache();
  mocks.resolveBlobOid.mockReset().mockResolvedValue("oid1");
  mocks.readTextBlobAt.mockReset().mockResolvedValue(blob("// a\nb\n// c\n"));
  mocks.tokenizeInWorker.mockReset().mockImplementation(async (text: string) => tokensFor(text));
});

const source = diffSource.commit("/r", "abc");

/** The file is built once: a real caller's diff object is stable between
 * renders, and the hook reloads when it isn't. */
const mount = (f: FileDiff, s: DiffSource | undefined, enabled: boolean) =>
  renderHook(() => useDiffTokens(f, s, enabled));

const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 10)));

describe("useDiffTokens", () => {
  it("is empty on the first render, whatever the cache holds", () => {
    const { result } = mount(file("a.ts", [hunk(1, "// a")]), source, true);
    expect(result.current.get("new")!.size).toBe(0);
  });

  it("does nothing at all while disabled", async () => {
    const { result } = mount(file("a.ts", [hunk(1, "// a")]), source, false);
    await settle();
    expect(mocks.resolveBlobOid).not.toHaveBeenCalled();
    expect(result.current.get("new")!.size).toBe(0);
  });

  it("does nothing for a language it doesn't know", async () => {
    mount(file("a.txt", [hunk(1, "x")]), source, true);
    await settle();
    expect(mocks.resolveBlobOid).not.toHaveBeenCalled();
  });

  it("hits the cache for one blob seen through disjoint hunks", async () => {
    const first = mount(file("a.ts", [hunk(1, "// a")]), source, true);
    await waitFor(() => expect([...first.result.current.get("new")!.keys()]).toEqual([1]));
    first.unmount();
    expect(mocks.tokenizeInWorker).toHaveBeenCalledTimes(1);

    const other = diffSource.compare("/r", "x", "y");
    const second = mount(file("a.ts", [hunk(3, "// c")]), other, true);
    await waitFor(() => expect([...second.result.current.get("new")!.keys()]).toEqual([3]));
    expect(mocks.tokenizeInWorker).toHaveBeenCalledTimes(1);
    expect(mocks.readTextBlobAt).toHaveBeenCalledTimes(1);
  });

  it("keys on language as well as OID", async () => {
    const a = mount(file("a.ts", [hunk(1, "// a")]), source, true);
    await waitFor(() => expect(a.result.current.get("new")!.size).toBe(1));
    a.unmount();
    const b = mount(file("a.js", [hunk(1, "// a")]), source, true);
    await waitFor(() => expect(b.result.current.get("new")!.size).toBe(1));
    expect(mocks.tokenizeInWorker).toHaveBeenCalledTimes(2);
  });

  it("re-tokenises when a moved spec resolves to a new blob", async () => {
    const staged = diffSource.staged("/r");
    const a = mount(file("a.ts", [hunk(1, "// a")]), staged, true);
    await waitFor(() => expect(a.result.current.get("new")!.size).toBe(1));
    a.unmount();
    mocks.tokenizeInWorker.mockClear();
    mocks.resolveBlobOid.mockResolvedValue("oid2");
    mocks.readTextBlobAt.mockResolvedValue(blob("// a\n", "oid2"));
    const b = mount(file("a.ts", [hunk(1, "// a")]), staged, true);
    await waitFor(() => expect(b.result.current.get("new")!.size).toBe(1));
    expect(mocks.tokenizeInWorker).toHaveBeenCalledTimes(1);
  });

  it("never caches WORK", async () => {
    const work = diffSource.unstaged("/r");
    mocks.readTextBlobAt.mockResolvedValue(blob("// a\n", null));
    for (let i = 0; i < 2; i++) {
      const view = mount(file("a.ts", [hunk(1, "// a")]), work, true);
      await waitFor(() => expect(view.result.current.get("new")!.size).toBe(1));
      view.unmount();
    }
    expect(mocks.tokenizeInWorker).toHaveBeenCalledTimes(2);
    expect(mocks.resolveBlobOid).not.toHaveBeenCalled();
  });

  it("drops a stale answer when the file changes under it", async () => {
    let release!: (b: TextBlob) => void;
    mocks.readTextBlobAt.mockImplementationOnce(
      () => new Promise<TextBlob>((resolve) => (release = resolve))
    );
    const { result, rerender } = renderHook(({ f }) => useDiffTokens(f, source, true), {
      initialProps: { f: file("slow.ts", [hunk(1, "// slow")]) },
    });
    await waitFor(() => expect(mocks.readTextBlobAt).toHaveBeenCalled());

    mocks.resolveBlobOid.mockResolvedValue("oid9");
    mocks.readTextBlobAt.mockResolvedValue(blob("// fast\n", "oid9"));
    rerender({ f: file("fast.ts", [hunk(1, "// fast")]) });
    await waitFor(() => expect(result.current.get("new")!.size).toBe(1));
    const settled = result.current;

    await act(async () => release(blob("// slow\n", "oid1")));
    expect(result.current).toBe(settled);
  });

  it("starts another file from plain, immediately", async () => {
    const { result, rerender } = renderHook(({ f }) => useDiffTokens(f, source, true), {
      initialProps: { f: file("a.ts", [hunk(1, "// a")]) },
    });
    await waitFor(() => expect(result.current.get("new")!.size).toBe(1));
    rerender({ f: file("b.ts", [hunk(1, "// a")]) });
    expect(result.current.get("new")!.size).toBe(0);
    await settle();
  });

  it("keeps tokens through a refresh of the same file", async () => {
    const { result, rerender } = renderHook(({ f }) => useDiffTokens(f, source, true), {
      initialProps: { f: file("a.ts", [hunk(1, "// a")]) },
    });
    await waitFor(() => expect(result.current.get("new")!.size).toBe(1));
    rerender({ f: file("a.ts", [hunk(1, "// a")]) });
    expect(result.current.get("new")!.size).toBe(1);
    await settle();
  });

  it("parses the hunks when the blob is too big", async () => {
    mocks.readTextBlobAt.mockResolvedValue({ oid: "big", text: null, too_big: true });
    const { result } = mount(file("a.ts", [hunk(500, "// here")]), source, true);
    await waitFor(() => expect([...result.current.get("new")!.keys()]).toEqual([500]));
    expect(mocks.tokenizeInWorker).toHaveBeenCalledWith("// here", "ts", expect.any(Function));
    expect(mocks.readTextBlobAt).toHaveBeenCalledWith("/r", "abc", "a.ts", MAX_BLOB_BYTES);
  });

  it("parses the hunks when the blob is missing or the read fails", async () => {
    mocks.resolveBlobOid.mockResolvedValue(null);
    mocks.readTextBlobAt.mockRejectedValue(new Error("nope"));
    const { result } = mount(file("a.ts", [hunk(7, "// here")]), source, true);
    await waitFor(() => expect([...result.current.get("new")!.keys()]).toEqual([7]));
  });

  it("parses the hunks with no source at all", async () => {
    const { result } = mount(file("a.ts", [hunk(7, "// here")]), undefined, true);
    await waitFor(() => expect([...result.current.get("new")!.keys()]).toEqual([7]));
    expect(mocks.readTextBlobAt).not.toHaveBeenCalled();
  });

  it("stays plain when tokenising fails", async () => {
    mocks.tokenizeInWorker.mockResolvedValue(null);
    const { result } = mount(file("a.ts", [hunk(1, "// a")]), source, true);
    await settle();
    expect(result.current.get("new")!.size).toBe(0);
  });

  it("reads a rename's old side under its old path, and a root commit asks no old side", async () => {
    const renamed: FileDiff = {
      path: "new.ts",
      old_path: "old.ts",
      status: "renamed",
      is_binary: false,
      hunks: [
        {
          header: "",
          old_start: 1,
          old_lines: 1,
          new_start: 1,
          new_lines: 1,
          lines: [
            { kind: "del", content: "// a" },
            { kind: "add", content: "// a2" },
          ],
        },
      ],
    };
    const view = mount(renamed, source, true);
    await settle();
    expect(mocks.readTextBlobAt).toHaveBeenCalledWith("/r", "abc^", "old.ts", MAX_BLOB_BYTES);
    expect(mocks.readTextBlobAt).toHaveBeenCalledWith("/r", "abc", "new.ts", MAX_BLOB_BYTES);
    view.unmount();

    mocks.resolveBlobOid.mockClear();
    const added: FileDiff = {
      path: "a.ts",
      old_path: null,
      status: "added",
      is_binary: false,
      hunks: [
        {
          header: "",
          old_start: 0,
          old_lines: 0,
          new_start: 1,
          new_lines: 1,
          lines: [{ kind: "add", content: "// a" }],
        },
      ],
    };
    mount(added, source, true);
    await settle();
    expect(mocks.resolveBlobOid.mock.calls.map((c) => c[1])).toEqual(["abc"]);
  });
});
