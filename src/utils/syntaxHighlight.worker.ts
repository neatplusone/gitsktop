import type { SyntaxLanguage } from "./diffTokens";
import { loadParser, tokenizeText } from "./syntaxTokenizer";

interface Request {
  id: number;
  text: string;
  lang: SyntaxLanguage;
}

// Typed by hand: the project's tsconfig has the DOM lib, not WebWorker, and
// pulling that in would retype every global in the app.
const scope = self as unknown as {
  onmessage: ((e: MessageEvent<Request>) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
};

scope.onmessage = async ({ data: { id, text, lang } }) => {
  try {
    const { offsets, data } = tokenizeText(await loadParser(lang), text);
    scope.postMessage({ id, offsets, data }, [offsets.buffer, data.buffer]);
  } catch (e) {
    // The client falls back to plain text; there's nothing to tell the user.
    scope.postMessage({ id, error: String(e) });
  }
};
