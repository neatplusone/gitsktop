// Mirrors src-tauri/src/commands/shells/{linux,macos,windows}.rs — keep
// in sync when adding a new shell probe on the backend. Maps the
// executable basename (or known launcher name) to a friendly label so
// menu items like "Open in <shell>" display nicely.
const COMMAND_TO_LABEL: Record<string, string> = {
  // Linux
  "gnome-terminal": "GNOME Terminal",
  konsole: "Konsole",
  alacritty: "Alacritty",
  kitty: "Kitty",
  wezterm: "WezTerm",
  tilix: "Tilix",
  foot: "foot",
  "xfce4-terminal": "Xfce Terminal",
  "mate-terminal": "MATE Terminal",
  tilda: "Tilda",
  terminator: "Terminator",
  xterm: "xterm",
  // macOS app bundles end up reaching us via `open -b <bundle_id> <PATH>`.
  // The "binary" we end up displaying is just `open` — fall back to a
  // bundle-id map below if we want better labels. For now the picker
  // shows the friendly display_name from the backend anyway; this map
  // is the fallback for stored prefs values.
  open: "macOS Terminal",
  // Windows
  "cmd.exe": "Command Prompt",
  "powershell.exe": "PowerShell",
  "pwsh.exe": "PowerShell Core",
  "git-bash.exe": "Git Bash",
  "mintty.exe": "Cygwin",
  "wsl.exe": "WSL",
  "wt.exe": "Windows Terminal",
  "flute.exe": "Fluent Terminal",
  "Hyper.exe": "Hyper",
  "Tabby.exe": "Tabby",
  "alacritty.exe": "Alacritty",
};

const LOWER_LABELS: Record<string, string> = Object.fromEntries(
  Object.entries(COMMAND_TO_LABEL).map(([k, v]) => [k.toLowerCase(), v])
);

export function shellDisplayName(command: string | null | undefined): string | null {
  if (!command) return null;
  const trimmed = command.trim();
  if (!trimmed) return null;
  // Strip a leading quoted segment if present (Windows paths with spaces
  // are stored as `"C:\Program Files\..." --arg`).
  const firstToken = trimmed.startsWith('"')
    ? trimmed.slice(1).split('"', 1)[0] ?? trimmed
    : trimmed.split(/\s+/, 1)[0] ?? trimmed;
  const base = firstToken.split(/[\\/]/).pop() ?? firstToken;
  // Windows basenames carry registry casing (`Hyper.exe`), so fall back to a
  // case-insensitive lookup before showing the raw filename.
  return COMMAND_TO_LABEL[base] ?? LOWER_LABELS[base.toLowerCase()] ?? base;
}
