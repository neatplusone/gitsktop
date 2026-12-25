import { afterEach, describe, expect, it, vi } from "vitest";
import {
  displayTime,
  formatAbsolute,
  lastFetchedLine,
  relativeTime,
  setPreferAbsoluteDates,
} from "./time";

afterEach(() => vi.useRealTimers());

/** Pin "now" so the buckets are checked against a fixed point. */
function at(iso: string) {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(iso));
}

const ago = (seconds: number) =>
  new Date(Date.parse("2026-06-15T12:00:00Z") - seconds * 1000).toISOString();

describe("relativeTime", () => {
  it("picks the right unit at each boundary", () => {
    at("2026-06-15T12:00:00Z");
    expect(relativeTime(ago(5))).toBe("5s ago");
    expect(relativeTime(ago(59))).toBe("59s ago");
    expect(relativeTime(ago(60))).toBe("1m ago");
    expect(relativeTime(ago(3599))).toBe("59m ago");
    expect(relativeTime(ago(3600))).toBe("1h ago");
    expect(relativeTime(ago(86399))).toBe("23h ago");
    expect(relativeTime(ago(86400))).toBe("1d ago");
    expect(relativeTime(ago(86400 * 29))).toBe("29d ago");
    expect(relativeTime(ago(86400 * 30))).toBe("1mo ago");
    // 364 days is 12.1 thirty-day months, so the last five days before a
    // year read as "12mo ago". Accurate, if unusual; not worth a special
    // case that would have to say "1y ago" about something 360 days old.
    expect(relativeTime(ago(86400 * 364))).toBe("12mo ago");
    expect(relativeTime(ago(86400 * 365))).toBe("1y ago");
    expect(relativeTime(ago(86400 * 365 * 3))).toBe("3y ago");
  });

  it("says 'just now' for a timestamp in the future", () => {
    // Clock skew is ordinary: a commit made on a machine whose clock runs
    // ahead, or a repo cloned across a timezone-confused CI box. Without
    // this the history renders "-42s ago", which reads as corruption.
    at("2026-06-15T12:00:00Z");
    expect(relativeTime("2026-06-15T12:00:42Z")).toBe("just now");
    expect(relativeTime("2027-01-01T00:00:00Z")).toBe("just now");
  });

  it("is empty for unparseable input, so callers need no guard", () => {
    expect(relativeTime("not a date")).toBe("");
    expect(relativeTime("")).toBe("");
  });
});

describe("formatAbsolute", () => {
  it("is zero-padded, 24-hour and ordered largest-first", () => {
    // Manual padding rather than toLocaleString on purpose: the ordering has
    // to be the same whatever locale the user runs in.
    const out = formatAbsolute("2026-01-05T09:07:03Z");
    expect(out).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  });

  it("renders in local time", () => {
    const d = new Date("2026-01-05T09:07:03Z");
    const pad = (n: number) => String(n).padStart(2, "0");
    expect(formatAbsolute("2026-01-05T09:07:03Z")).toBe(
      `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
        `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
    );
  });

  it("is null for unparseable input", () => {
    expect(formatAbsolute("not a date")).toBeNull();
    expect(formatAbsolute("")).toBeNull();
  });
});

describe("lastFetchedLine", () => {
  it("says nothing for a checkout that never fetched", () => {
    expect(lastFetchedLine(null)).toBe("");
    expect(lastFetchedLine(undefined)).toBe("");
  });

  it("says nothing for an unparseable time", () => {
    expect(lastFetchedLine("not a date")).toBe("");
  });

  it("reports the relative time", () => {
    at("2026-01-01T12:00:00Z");
    expect(lastFetchedLine("2026-01-01T11:55:00Z")).toBe("Last fetched 5m ago");
  });
});

describe("displayTime", () => {
  afterEach(() => setPreferAbsoluteDates(false));
  it("follows the preference", () => {
    const iso = new Date(Date.now() - 120_000).toISOString();
    expect(displayTime(iso)).toBe("2m ago");
    setPreferAbsoluteDates(true);
    expect(displayTime(iso)).toBe(formatAbsolute(iso));
    expect(lastFetchedLine(iso)).toBe(`Last fetched ${formatAbsolute(iso)}`);
  });
  it("stays empty for garbage", () => {
    setPreferAbsoluteDates(true);
    expect(displayTime("nope")).toBe("");
  });
});
