// Runs tokenising jobs one at a time on a single worker. A job over the budget
// costs the worker its life, because a parser in a tight loop can't be asked to
// stop; the next job starts a new one.
import type { FileTokens, SyntaxLanguage } from "./diffTokens";

export const TOKENIZE_TIMEOUT_MS = 1500;

interface Job {
  text: string;
  lang: SyntaxLanguage;
  isStale: () => boolean;
  resolve: (tokens: FileTokens | null) => void;
}

let worker: Worker | null = null;
let running = false;
let nextId = 0;
const queue: Job[] = [];

function discardWorker() {
  worker?.terminate();
  worker = null;
}

function ensureWorker(): Worker | null {
  if (worker) return worker;
  try {
    worker = new Worker(new URL("./syntaxHighlight.worker.ts", import.meta.url), {
      type: "module",
    });
  } catch {
    worker = null;
  }
  return worker;
}

function pump() {
  if (running) return;
  const job = queue.shift();
  if (!job) return;
  // Flicking through files must not spend time on ones no longer on screen.
  if (job.isStale()) {
    job.resolve(null);
    pump();
    return;
  }
  const w = ensureWorker();
  if (!w) {
    job.resolve(null);
    pump();
    return;
  }

  running = true;
  const id = ++nextId;
  const finish = (tokens: FileTokens | null) => {
    clearTimeout(timer);
    w.onmessage = null;
    w.onerror = null;
    running = false;
    job.resolve(tokens);
    pump();
  };
  const timer = setTimeout(() => {
    discardWorker();
    finish(null);
  }, TOKENIZE_TIMEOUT_MS);
  w.onmessage = ({ data }: MessageEvent) => {
    if (data.id !== id) return;
    finish(data.error ? null : { offsets: data.offsets, data: data.data });
  };
  // A failed chunk load or module error can leave the worker unusable.
  w.onerror = () => {
    discardWorker();
    finish(null);
  };
  w.postMessage({ id, text: job.text, lang: job.lang });
}

/** Resolves null on timeout, staleness or any failure: plain text, never an error. */
export function tokenizeInWorker(
  text: string,
  lang: SyntaxLanguage,
  isStale: () => boolean = () => false
): Promise<FileTokens | null> {
  return new Promise((resolve) => {
    queue.push({ text, lang, isStale, resolve });
    pump();
  });
}
