import { describe, expect, it } from "vitest";
import { applyEmoji, emojiQueryAt, renderEmojiShortcodes, searchEmoji } from "./emoji";

describe("renderEmojiShortcodes", () => {
  it("replaces a known shortcode", () => {
    expect(renderEmojiShortcodes(":sparkles: add feature")).toBe(
      "✨ add feature"
    );
    expect(renderEmojiShortcodes(":bug: fix crash")).toBe("🐛 fix crash");
  });

  it("replaces several in one message", () => {
    expect(renderEmojiShortcodes(":bug: and :fire:")).toBe("🐛 and 🔥");
  });

  it("leaves an unknown code exactly as written", () => {
    // Verbatim rather than disappearing: a code the curated map does not
    // carry is far more likely a typo than something to hide.
    expect(renderEmojiShortcodes(":not_a_real_code:")).toBe(
      ":not_a_real_code:"
    );
  });

  it("is case-insensitive on the code", () => {
    expect(renderEmojiShortcodes(":BUG:")).toBe("🐛");
  });

  it("does not fire on ordinary text with colons", () => {
    // The pattern is kept narrow so a stray colon never triggers a lookup.
    expect(renderEmojiShortcodes("see foo: bar")).toBe("see foo: bar");
    expect(renderEmojiShortcodes("at 10:30:45")).toBe("at 10:30:45");
    expect(renderEmojiShortcodes("::")).toBe("::");
    expect(renderEmojiShortcodes("http://x")).toBe("http://x");
  });

  it("is not stateful across calls despite the global flag", () => {
    // String.replace resets lastIndex, unlike RegExp.test — but this is the
    // exact shape that silently starts skipping every other call when it is
    // got wrong, so it is worth pinning.
    for (let i = 0; i < 3; i++) {
      expect(renderEmojiShortcodes(":bug: x")).toBe("🐛 x");
    }
  });

  it("passes through text with no colon at all, untouched", () => {
    expect(renderEmojiShortcodes("plain message")).toBe("plain message");
    expect(renderEmojiShortcodes("")).toBe("");
  });
});

describe("emojiQueryAt", () => {
  const at = (t: string) => emojiQueryAt(t, t.length);

  it("finds a shortcode being typed", () => {
    expect(at(":sp")).toEqual({ start: 0, query: "sp" });
    expect(at("fix :BU")).toEqual({ start: 4, query: "bu" });
    expect(at("(:bu")).toEqual({ start: 1, query: "bu" });
  });

  it("stays quiet for colons that aren't shortcodes", () => {
    for (const t of ["12:30", "foo:bar", "feat: x", ":", "a :sparkles: b", ":sparkles:"]) {
      expect(at(t)).toBeNull();
    }
  });

  it("reads up to the caret, not the end", () => {
    expect(emojiQueryAt(":sp rest", 3)).toEqual({ start: 0, query: "sp" });
  });
});

describe("searchEmoji", () => {
  it("ranks prefixes above other matches and respects the limit", () => {
    const codes = searchEmoji("bug").map((r) => r.code);
    expect(codes[0]).toBe("bug");
    expect(searchEmoji("a", 3)).toHaveLength(3);
    expect(searchEmoji("zzzznothing")).toEqual([]);
  });

  it("only offers what the history can render", () => {
    for (const { code, emoji } of searchEmoji("s", 50)) {
      expect(renderEmojiShortcodes(`:${code}:`)).toBe(emoji);
    }
  });
});

describe("applyEmoji", () => {
  it("replaces the query and puts the caret after it", () => {
    const text = "fix :bu";
    const r = applyEmoji(text, text.length, emojiQueryAt(text, text.length)!, "bug");
    expect(r).toEqual({ text: "fix :bug: ", caret: 10 });
  });

  it("keeps what follows the caret without doubling a space", () => {
    const r = applyEmoji(":bu rest", 3, { start: 0, query: "bu" }, "bug");
    expect(r.text).toBe(":bug: rest");
  });
});
