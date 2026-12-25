import { describe, expect, it } from "vitest";
import type { DiffHunk, DiffLine } from "../types";
import {
  MAX_BLOB_BYTES,
  MAX_TOKEN_LINE_CHARS,
  TOKEN_CLASSES,
  TokenLru,
  buildSegments,
  detectLanguage,
  diffSource,
  hunkPositions,
  isSyntheticLine,
  mapRevealedTokens,
  mapSideTokens,
  reconstructSide,
  sideHasLines,
  tokensByRow,
  type FileTokens,
  type SideTokens,
} from "./diffTokens";
import { loadParser, tokenizeText } from "./syntaxTokenizer";

const COMMENT = TOKEN_CLASSES.indexOf("comment");

const l = (kind: DiffLine["kind"], content: string, extra: Partial<DiffLine> = {}): DiffLine => ({
  kind,
  content,
  ...extra,
});

const hunk = (old_start: number, new_start: number, lines: DiffLine[]): DiffHunk => ({
  header: "",
  old_start,
  old_lines: 0,
  new_start,
  new_lines: 0,
  lines,
});

async function tokenize(lang: Parameters<typeof loadParser>[0], text: string): Promise<SideTokens> {
  return { text, tokens: tokenizeText(await loadParser(lang), text) };
}

describe("detectLanguage", () => {
  it.each([
    ["src/a.ts", "ts"],
    ["A.TSX", "tsx"],
    ["x/y.h", "cpp"],
    ["icon.svg", "xml"],
    ["README.md", "markdown"],
  ])("%s is %s", (path, lang) => {
    expect(detectLanguage(path)).toBe(lang);
  });

  it("knows nothing about other files, whatever the name", () => {
    for (const path of ["Makefile", "a.txt", "x.constructor", "dir.ts/file"]) {
      expect(detectLanguage(path)).toBeNull();
    }
  });
});

describe("diffSource", () => {
  it("names both sides of each kind of diff", () => {
    expect(diffSource.commit("/r", "abc")).toMatchObject({ oldSpec: "abc^", newSpec: "abc" });
    expect(diffSource.range("/r", "a", "b")).toMatchObject({ oldSpec: "a^", newSpec: "b" });
    expect(diffSource.compare("/r", "mb", "head")).toMatchObject({ oldSpec: "mb", newSpec: "head" });
    expect(diffSource.staged("/r")).toMatchObject({ oldSpec: "HEAD", newSpec: ":0" });
    expect(diffSource.unstaged("/r")).toMatchObject({ oldSpec: ":0", newSpec: "WORK" });
  });
});

describe("every v1 grammar", () => {
  it.each([
    ["js", "// c\nconst a = 1;"],
    ["jsx", "// c\nconst a = <b/>;"],
    ["ts", "// c\nconst a: number = 1;"],
    ["tsx", "// c\nconst a: number = <b/>;"],
    ["python", "# c\ndef f(): pass"],
    ["rust", "// c\nfn f() {}"],
    ["go", "// c\nfunc f() {}"],
    ["java", "// c\nclass A {}"],
    ["cpp", "// c\nint f() { return 1; }"],
    ["css", "/* c */\na { color: red; }"],
    ["html", "<!-- c -->\n<a href='x'></a>"],
    ["json", '{"a": 1}'],
    ["markdown", "# heading\n`code`"],
    ["yaml", "# c\na: 1"],
    ["xml", "<!-- c -->\n<a b='c'/>"],
    ["php", "<?php\n// c\necho 1;"],
  ] as const)("%s produces tokens", async (lang, text) => {
    const { tokens } = await tokenize(lang, text);
    expect(tokens.data.length).toBeGreaterThan(0);
    expect(tokens.data.length % 3).toBe(0);
    expect(tokens.offsets.length).toBe(text.split("\n").length + 1);
  });
});

describe("hunkPositions", () => {
  it("counts context and additions on the new side, removals on the old", () => {
    const positions = hunkPositions(
      hunk(10, 20, [l("context", "a"), l("del", "b"), l("add", "c"), l("context", "d"), l("del", "e")])
    );
    expect(positions).toEqual([
      { side: "new", lineNo: 20 },
      { side: "old", lineNo: 11 },
      { side: "new", lineNo: 21 },
      { side: "new", lineNo: 22 },
      { side: "old", lineNo: 13 },
    ]);
  });

  it("gives the truncation placeholder no position", () => {
    const line = l("context", "… (120 more lines)");
    expect(isSyntheticLine(line)).toBe(true);
    expect(isSyntheticLine(l("add", "… (120 more lines)"))).toBe(false);
    expect(hunkPositions(hunk(0, 1, [l("add", "a"), line]))[1]).toBeNull();
  });

  it("no_newline changes nothing about numbering", () => {
    const positions = hunkPositions(
      hunk(1, 1, [l("del", "a", { no_newline: true }), l("add", "a"), l("add", "b", { no_newline: true })])
    );
    expect(positions).toEqual([
      { side: "old", lineNo: 1 },
      { side: "new", lineNo: 1 },
      { side: "new", lineNo: 2 },
    ]);
  });
});

describe("sideHasLines", () => {
  it("says a root commit's file has no old side and a deletion no new side", () => {
    const added = [hunk(0, 1, [l("add", "a")])];
    const deleted = [hunk(1, 0, [l("del", "a")])];
    expect(sideHasLines(added, "old")).toBe(false);
    expect(sideHasLines(added, "new")).toBe(true);
    expect(sideHasLines(deleted, "new")).toBe(false);
  });
});

describe("mapSideTokens", () => {
  it("is right for a hunk starting inside a block comment", async () => {
    const text = "/* begin\nstill comment\nend */\nconst a = 1;\n";
    const hunks = [hunk(2, 2, [l("context", "still comment"), l("context", "end */")])];
    const map = mapSideTokens(hunks, "new", await tokenize("js", text));
    expect([...map.keys()]).toEqual([2, 3]);
    expect([...map.get(2)!]).toEqual([0, "still comment".length, COMMENT]);
    expect([...map.get(3)!]).toEqual([0, "end */".length, COMMENT]);
  });

  it("selects disjoint hunks from one set of tokens", async () => {
    const text = "// one\nconst a = 1;\n// three\nconst b = 2;\n// five\n";
    const side = await tokenize("js", text);
    const first = mapSideTokens([hunk(1, 1, [l("context", "// one")])], "new", side);
    const second = mapSideTokens([hunk(5, 5, [l("context", "// five")])], "new", side);
    expect([...first.keys()]).toEqual([1]);
    expect([...second.keys()]).toEqual([5]);
  });

  it("drops only the line that disagrees with the blob", async () => {
    const side = await tokenize("js", "// one\n// two\n");
    const map = mapSideTokens(
      [hunk(1, 1, [l("context", "// one"), l("context", "//  two (whitespace hidden)")])],
      "new",
      side
    );
    expect([...map.keys()]).toEqual([1]);
  });

  it("guards CRLF: a blob line with \\r doesn't match a diff line without", async () => {
    const side = await tokenize("js", "// one\r\n// two\r\n");
    expect(mapSideTokens([hunk(1, 1, [l("context", "// one")])], "new", side).size).toBe(0);
    expect(mapSideTokens([hunk(1, 1, [l("context", "// one\r")])], "new", side).size).toBe(1);
  });

  it("maps the old side of a rename by old numbers", async () => {
    const side = await tokenize("js", "// gone\nkeep();\n");
    const map = mapSideTokens([hunk(1, 1, [l("del", "// gone"), l("context", "keep();")])], "old", side);
    expect([...map.keys()]).toEqual([1]);
  });

  it("leaves a line over the cap plain", async () => {
    const long = `// ${"x".repeat(MAX_TOKEN_LINE_CHARS)}`;
    const side = await tokenize("js", `${long}\n// ok\n`);
    const map = mapSideTokens([hunk(1, 1, [l("context", long), l("context", "// ok")])], "new", side);
    expect([...map.keys()]).toEqual([2]);
  });

  it("never reads tokens for the placeholder", async () => {
    const placeholder = "… (5 more lines)";
    const side = await tokenize("js", `// a\n${placeholder}\n`);
    const hunks = [hunk(0, 1, [l("add", "// a"), l("context", placeholder)])];
    const map = mapSideTokens(hunks, "new", side);
    expect(tokensByRow(hunks, new Map([["new", map]]))[0]).toEqual([map.get(1), undefined]);
  });

  it("handles a line with no trailing newline", async () => {
    const side = await tokenize("js", "// last");
    const map = mapSideTokens([hunk(1, 1, [l("add", "// last", { no_newline: true })])], "new", side);
    expect([...map.keys()]).toEqual([1]);
  });

  it("is empty without a source", () => {
    expect(mapSideTokens([hunk(1, 1, [l("add", "a")])], "new", null).size).toBe(0);
  });
});

describe("reconstructSide", () => {
  const hunks = [
    hunk(5, 5, [l("context", "// a"), l("del", "// old"), l("add", "// new")]),
    hunk(50, 50, [l("add", "// later"), l("context", "… (3 more lines)")]),
  ];

  it("keeps real line numbers while packing the text", async () => {
    const rebuilt = reconstructSide(hunks, "new")!;
    expect(rebuilt.text).toBe("// a\n// new\n// later");
    const map = mapSideTokens(hunks, "new", {
      ...rebuilt,
      tokens: tokenizeText(await loadParser("js"), rebuilt.text),
    });
    expect([...map.keys()]).toEqual([5, 6, 50]);
  });

  it("builds the old side from context and removals", () => {
    expect(reconstructSide(hunks, "old")!.text).toBe("// a\n// old");
  });

  it("refuses to exceed the blob cap", () => {
    const big = "x".repeat(1000);
    const many = Array.from({ length: MAX_BLOB_BYTES / 1000 + 1 }, () => l("add", big));
    expect(reconstructSide([hunk(0, 1, many)], "new")).toBeNull();
  });
});

describe("buildSegments", () => {
  const tokens = Uint32Array.of(0, 5, 0, 8, 2, 1);
  const spell = (segments: { text: string }[]) => segments.map((s) => s.text).join("");

  it("always spells the original text", () => {
    const content = "const a = 1;";
    expect(spell(buildSegments(content, tokens, { start: 2, end: 9 }))).toBe(content);
  });

  it("merges tokens with an emphasis range crossing them", () => {
    const segments = buildSegments("const a = 1;", tokens, { start: 3, end: 9 });
    expect(segments).toEqual([
      { text: "con", tag: 0, emphasis: false },
      { text: "st", tag: 0, emphasis: true },
      { text: " a ", tag: null, emphasis: true },
      { text: "=", tag: 1, emphasis: true },
      { text: " ", tag: 1, emphasis: false },
      { text: "1;", tag: null, emphasis: false },
    ]);
  });

  it("treats a zero-width range as no emphasis", () => {
    expect(buildSegments("abc", undefined, { start: 1, end: 1 })).toEqual([
      { text: "abc", tag: null, emphasis: false },
    ]);
  });

  it("clips a token that runs past the line", () => {
    const segments = buildSegments("ab", Uint32Array.of(0, 50, 2), null);
    expect(segments).toEqual([{ text: "ab", tag: 2, emphasis: false }]);
  });
});

describe("TokenLru", () => {
  const entry = (tokenCount: number): SideTokens => ({
    text: "",
    tokens: { offsets: new Uint32Array(0), data: new Uint32Array(tokenCount * 3) } as FileTokens,
  });

  it("evicts the least recently used past the cap", () => {
    const lru = new TokenLru(10);
    lru.set("a", entry(4));
    lru.set("b", entry(4));
    lru.get("a");
    lru.set("c", entry(4));
    expect(lru.get("b")).toBeUndefined();
    expect(lru.get("a")).toBeDefined();
    expect(lru.get("c")).toBeDefined();
  });

  it("counts text, so a long file with few tokens isn't free", () => {
    const lru = new TokenLru(10);
    lru.set("a", { ...entry(0), text: "x".repeat(100) });
    expect(lru.size).toBe(0);
  });

  it("re-setting a key doesn't double count it", () => {
    const lru = new TokenLru(10);
    lru.set("a", entry(6));
    lru.set("a", entry(6));
    lru.set("b", entry(4));
    expect(lru.size).toBe(2);
  });
});

describe("buildSegments with find marks", () => {
  it("cuts at a mark without changing the text, keeping token and emphasis", () => {
    const segs = buildSegments("const a", Uint32Array.of(0, 5, 0), { start: 3, end: 7 }, [
      { start: 2, end: 4 },
    ]);
    expect(segs.map((s) => s.text).join("")).toBe("const a");
    expect(segs.find((s) => s.text === "n")).toMatchObject({ mark: 0, tag: 0, emphasis: false });
    expect(segs.find((s) => s.text === "s")).toMatchObject({ mark: 0, tag: 0, emphasis: true });
    expect(segs.find((s) => s.text === "co")?.mark).toBeUndefined();
  });

  it("tells adjacent marks apart", () => {
    const segs = buildSegments("aabb", undefined, null, [
      { start: 0, end: 2 },
      { start: 2, end: 4 },
    ]);
    expect(segs.map((s) => s.mark)).toEqual([0, 1]);
  });
});

describe("mapRevealedTokens", () => {
  const tokens: FileTokens = {
    offsets: Uint32Array.of(0, 1, 2, 2),
    data: Uint32Array.of(0, 1, 0, 0, 1, 1),
  };

  it("finds a revealed line's tokens in the blob", () => {
    const out = mapRevealedTokens(new Map([[2, "b"]]), { text: "a\nb\nc", tokens });
    expect([...out.get(2)!]).toEqual([0, 1, 1]);
    expect(out.has(1)).toBe(false);
  });

  it("gives nothing when the text disagrees, or a line has no tokens", () => {
    const source = { text: "a\nb\nc", tokens };
    expect(mapRevealedTokens(new Map([[2, "other"]]), source).size).toBe(0);
    expect(mapRevealedTokens(new Map([[3, "c"]]), source).size).toBe(0);
  });

  it("gives nothing from text rebuilt out of hunks", () => {
    const source = { text: "a\nb", tokens, lineIndex: new Map([[1, 0]]) };
    expect(mapRevealedTokens(new Map([[1, "a"]]), source).size).toBe(0);
  });
});
