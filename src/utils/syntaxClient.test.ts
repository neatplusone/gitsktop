import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TOKENIZE_TIMEOUT_MS, tokenizeInWorker } from "./syntaxClient";

class FakeWorker {
  static all: FakeWorker[] = [];
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  terminated = false;
  posted: { id: number; text: string }[] = [];
  constructor() {
    FakeWorker.all.push(this);
  }
  postMessage(m: { id: number; text: string }) {
    this.posted.push(m);
  }
  terminate() {
    this.terminated = true;
  }
  reply(extra: object = {}) {
    const id = this.posted[this.posted.length - 1].id;
    this.onmessage?.({
      data: { id, offsets: new Uint32Array(1), data: new Uint32Array(0), ...extra },
    });
  }
}

const last = () => FakeWorker.all[FakeWorker.all.length - 1];

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("Worker", FakeWorker);
});

afterEach(async () => {
  // The client's worker persists between tests; time out whatever it holds.
  await vi.advanceTimersByTimeAsync(TOKENIZE_TIMEOUT_MS * 4);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("tokenizeInWorker", () => {
  it("resolves with the worker's tokens", async () => {
    const result = tokenizeInWorker("a", "js");
    last().reply();
    expect((await result)?.offsets).toBeInstanceOf(Uint32Array);
  });

  it("terminates a job over budget, and the next job gets a new worker", async () => {
    const slow = tokenizeInWorker("slow", "js");
    const slowWorker = last();
    await vi.advanceTimersByTimeAsync(TOKENIZE_TIMEOUT_MS);
    expect(await slow).toBeNull();
    expect(slowWorker.terminated).toBe(true);

    const next = tokenizeInWorker("next", "js");
    expect(last()).not.toBe(slowWorker);
    last().reply();
    expect(await next).not.toBeNull();
  });

  it("times each job from when it starts, not when it was queued", async () => {
    const first = tokenizeInWorker("first", "js");
    const second = tokenizeInWorker("second", "js");
    await vi.advanceTimersByTimeAsync(TOKENIZE_TIMEOUT_MS - 1);
    last().reply();
    expect(await first).not.toBeNull();
    await vi.advanceTimersByTimeAsync(TOKENIZE_TIMEOUT_MS - 1);
    last().reply();
    expect(await second).not.toBeNull();
  });

  it("skips a job that went stale in the queue", async () => {
    const first = tokenizeInWorker("first", "js");
    const stale = tokenizeInWorker("stale", "js", () => true);
    const worker = last();
    worker.reply();
    await first;
    expect(await stale).toBeNull();
    expect(worker.posted.map((p) => p.text)).not.toContain("stale");
  });

  it("gives plain text when the worker reports an error", async () => {
    const result = tokenizeInWorker("a", "js");
    last().reply({ error: "boom" });
    expect(await result).toBeNull();
  });

  it("gives plain text when the worker dies", async () => {
    const result = tokenizeInWorker("a", "js");
    const worker = last();
    worker.onerror?.();
    expect(await result).toBeNull();
    expect(worker.terminated).toBe(true);
  });

  it("gives plain text when a worker can't be constructed", async () => {
    // Retire any worker a previous test left alive so the constructor runs.
    const pending = tokenizeInWorker("x", "js");
    await vi.advanceTimersByTimeAsync(TOKENIZE_TIMEOUT_MS);
    await pending;
    vi.stubGlobal("Worker", function () {
      throw new Error("no workers");
    });
    expect(await tokenizeInWorker("a", "js")).toBeNull();
  });
});
