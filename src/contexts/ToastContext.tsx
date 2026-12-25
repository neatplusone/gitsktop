import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import type { ReactNode } from "react";
import { appErrorMessage } from "../api";
import { describeGitError, type GitErrorContext } from "../utils/gitError";

export interface ToastItem {
  id: number;
  message: string;
  /** `info` is for a state the user has to act on that is not a failure —
   *  a rewrite paused on a conflict, say. Red would be a lie about it. */
  kind: "error" | "info";
  action?: ToastAction;
  /** Git's own text, behind a disclosure, when `message` is our rewording. */
  details?: string;
}

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface GitErrorToastContext extends GitErrorContext {
  /** What was being attempted, shown ahead of the message: "Couldn't rebase". */
  prefix?: string;
}

interface ToastContextValue {
  toasts: ToastItem[];
  /** Queue a styled error toast (replaces window.alert for op failures). */
  showError: (message: string) => void;
  /** For a failed git operation: a plain sentence when the failure is a known
   *  one, with git's text one click away, and git's text otherwise. */
  showGitError: (e: unknown, ctx?: GitErrorToastContext) => void;
  /** Same surface, neutral tone. For "this paused and needs you", not
   *  "this went wrong". */
  showInfo: (message: string, action?: ToastAction) => void;
  dismissToast: (id: number) => void;
  /** Stop a toast timing out. Someone reading the details must not lose them. */
  holdToast: (id: number) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

/** Oldest toasts are dropped past this — a burst of failures shouldn't
 *  wallpaper the window. */
const MAX_VISIBLE = 3;
const TTL_MS = 8000;

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const nextId = useRef(1);
  // Pending auto-dismiss timers by toast, so unmount cancels them instead of
  // letting them fire setState on a dead provider, and a held toast can cancel
  // its own.
  const timersRef = useRef<Map<number, number>>(new Map());

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      timers.forEach((t) => window.clearTimeout(t));
      timers.clear();
    };
  }, []);

  const holdToast = useCallback((id: number) => {
    const timer = timersRef.current.get(id);
    if (timer !== undefined) window.clearTimeout(timer);
    timersRef.current.delete(id);
  }, []);

  const dismissToast = useCallback(
    (id: number) => {
      holdToast(id);
      setToasts((ts) => ts.filter((t) => t.id !== id));
    },
    [holdToast]
  );

  const show = useCallback(
    (
      message: string,
      kind: ToastItem["kind"],
      action?: ToastAction,
      details?: string
    ) => {
      const id = nextId.current++;
      setToasts((ts) => [
        ...ts.slice(-(MAX_VISIBLE - 1)),
        { id, message, kind, action, details },
      ]);
      const timer = window.setTimeout(() => dismissToast(id), TTL_MS);
      timersRef.current.set(id, timer);
    },
    [dismissToast]
  );

  const showError = useCallback((m: string) => show(m, "error"), [show]);
  const showInfo = useCallback(
    (m: string, action?: ToastAction) => show(m, "info", action),
    [show]
  );
  const showGitError = useCallback(
    (e: unknown, ctx?: GitErrorToastContext) => {
      const raw = appErrorMessage(e);
      const lead = ctx?.prefix ? `${ctx.prefix}: ` : "";
      const known = describeGitError(raw, ctx);
      if (known) {
        show(`${lead}${known.title}\n${known.hint}`, "error", undefined, raw);
      } else {
        show(`${lead}${raw}`, "error");
      }
    },
    [show]
  );

  return (
    <ToastContext.Provider
      value={{
        toasts,
        showError,
        showGitError,
        showInfo,
        dismissToast,
        holdToast,
      }}
    >
      {children}
    </ToastContext.Provider>
  );
}

export function useToast(): ToastContextValue {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error("useToast must be used inside ToastProvider");
  return ctx;
}
