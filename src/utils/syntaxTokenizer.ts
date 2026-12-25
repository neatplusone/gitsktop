// Worker-side tokenising. Only `syntaxHighlight.worker.ts` should import this,
// which is what keeps Lezer out of the main bundle, and each grammar sits behind
// its own `import()` so a diff of one language loads one grammar.
import type { Parser } from "@lezer/common";
import { highlightTree, tagHighlighter, tags as t } from "@lezer/highlight";
import {
  MAX_TOKEN_LINE_CHARS,
  TOKEN_CLASSES,
  type FileTokens,
  type SyntaxLanguage,
} from "./diffTokens";

const parsers = new Map<SyntaxLanguage, Parser>();

async function importParser(lang: SyntaxLanguage): Promise<Parser> {
  switch (lang) {
    case "js":
      return (await import("@lezer/javascript")).parser;
    case "jsx":
      return (await import("@lezer/javascript")).parser.configure({ dialect: "jsx" });
    case "ts":
      return (await import("@lezer/javascript")).parser.configure({ dialect: "ts" });
    case "tsx":
      return (await import("@lezer/javascript")).parser.configure({ dialect: "jsx ts" });
    case "python":
      return (await import("@lezer/python")).parser;
    case "rust":
      return (await import("@lezer/rust")).parser;
    case "go":
      return (await import("@lezer/go")).parser;
    case "java":
      return (await import("@lezer/java")).parser;
    case "cpp":
      return (await import("@lezer/cpp")).parser;
    case "css":
      return (await import("@lezer/css")).parser;
    case "html":
      return (await import("@lezer/html")).parser;
    case "json":
      return (await import("@lezer/json")).parser;
    case "markdown":
      return (await import("@lezer/markdown")).parser;
    case "yaml":
      return (await import("@lezer/yaml")).parser;
    case "xml":
      return (await import("@lezer/xml")).parser;
    case "php":
      return (await import("@lezer/php")).parser;
  }
}

export async function loadParser(lang: SyntaxLanguage): Promise<Parser> {
  let parser = parsers.get(lang);
  if (!parser) {
    parser = await importParser(lang);
    parsers.set(lang, parser);
  }
  return parser;
}

// A tag resolves to its most specific listed entry, so tagName wins over its
// parent typeName, and unlisted plain variables and properties stay uncoloured.
const highlighter = tagHighlighter([
  { tag: t.comment, class: "comment" },
  { tag: t.quote, class: "comment" },
  { tag: t.string, class: "string" },
  { tag: t.attributeValue, class: "string" },
  { tag: t.link, class: "string" },
  { tag: t.url, class: "string" },
  { tag: t.monospace, class: "string" },
  { tag: t.number, class: "number" },
  { tag: t.atom, class: "number" },
  { tag: t.keyword, class: "keyword" },
  { tag: t.tagName, class: "keyword" },
  { tag: t.heading, class: "keyword" },
  { tag: t.typeName, class: "type" },
  { tag: t.className, class: "type" },
  { tag: t.namespace, class: "type" },
  { tag: t.definition(t.propertyName), class: "type" },
  { tag: t.attributeName, class: "function" },
  { tag: t.function(t.variableName), class: "function" },
  { tag: t.function(t.propertyName), class: "function" },
  { tag: t.macroName, class: "function" },
]);

const TAG_BY_CLASS = new Map<string, number>(TOKEN_CLASSES.map((name, i) => [name, i]));

/** Tokenise a complete text. A span crossing lines, such as a block comment, is
 * cut at each newline, which is what lets a hunk opening inside one come out
 * right. Lines over the cap get no tokens but stay counted. */
export function tokenizeText(parser: Parser, text: string): FileTokens {
  const starts = [0];
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  const lineEnd = (line: number) =>
    line + 1 < starts.length ? starts[line + 1] - 1 : text.length;

  const counts = new Uint32Array(starts.length);
  const triples: number[] = [];
  let line = 0;
  // Spans arrive in document order, so the line only ever moves forward.
  highlightTree(parser.parse(text), highlighter, (from, to, classes) => {
    const tag = TAG_BY_CLASS.get(classes.split(" ")[0]);
    if (tag === undefined) return;
    while (line + 1 < starts.length && starts[line + 1] <= from) line++;
    for (let l = line; l < starts.length && starts[l] < to; l++) {
      const end = lineEnd(l);
      const spanFrom = Math.max(from, starts[l]);
      const spanTo = Math.min(to, end);
      if (spanTo > spanFrom && end - starts[l] <= MAX_TOKEN_LINE_CHARS) {
        triples.push(spanFrom - starts[l], spanTo - spanFrom, tag);
        counts[l]++;
      }
    }
  });

  const offsets = new Uint32Array(starts.length + 1);
  for (let l = 0; l < starts.length; l++) offsets[l + 1] = offsets[l] + counts[l];
  return { offsets, data: Uint32Array.from(triples) };
}
