/**
 * Window-level shortcuts that work from inside a text field too, because that's
 * where you are when you decide to go somewhere else. None of these keys does
 * anything in an input. Pure, so what each combination means is tested without a
 * DOM. Everything else stays in Titlebar's listener, behind its editable bail-out.
 */
export type ShellShortcut =
  | "zoom-in"
  | "zoom-out"
  | "zoom-reset"
  | "repo-list"
  | "branches"
  | "summary"
  | "pane-grow"
  | "pane-shrink";

export interface KeyLike {
  key: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}

export function shellShortcut(e: KeyLike): ShellShortcut | null {
  if (!e.ctrlKey || e.altKey || e.metaKey) return null;
  // Ctrl+Plus needs Shift on most layouts, so Shift is allowed for that key alone.
  if (e.key === "+") return "zoom-in";
  if (e.shiftKey) return null;
  switch (e.key.toLowerCase()) {
    case "=":
      return "zoom-in";
    case "-":
      return "zoom-out";
    case "0":
      return "zoom-reset";
    case "t":
      return "repo-list";
    case "b":
      return "branches";
    case "g":
      return "summary";
    case "9":
      return "pane-grow";
    case "8":
      return "pane-shrink";
    default:
      return null;
  }
}
