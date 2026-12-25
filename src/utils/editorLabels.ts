// Mirrors the editor tables in src-tauri/src/commands/editors/{linux,macos,windows}.rs
// — keep in sync when adding new editor probes. Maps the binary basename
// (or app-bundle basename on macOS) to a friendly label so context-menu
// items like "Open in <editor>" show something sensible even when the
// stored preference is just a path.
const COMMAND_TO_LABEL: Record<string, string> = {
  // VS Code family
  code: "Visual Studio Code",
  "code-insiders": "Visual Studio Code (Insiders)",
  "com.visualstudio.code": "Visual Studio Code",
  "com.visualstudio.code.insiders": "Visual Studio Code (Insiders)",
  codium: "VSCodium",
  "codium-insiders": "VSCodium (Insiders)",
  "com.vscodium.codium": "VSCodium",
  // Sublime
  subl: "Sublime Text",
  sublime_text: "Sublime Text",
  "subl.exe": "Sublime Text",
  // Vim family
  hx: "Helix",
  nvim: "Neovim",
  "nvim-qt": "Neovim-Qt",
  neovide: "Neovide",
  gvim: "gVim",
  vim: "Vim",
  // Zed family
  zed: "Zed",
  zeditor: "Zed",
  "zed-editor": "Zed",
  zedit: "Zed",
  // GNOME / KDE / XFCE
  emacs: "Emacs",
  kate: "Kate",
  gedit: "gedit",
  "gnome-text-editor": "GNOME Text Editor",
  "gnome-builder": "GNOME Builder",
  mousepad: "Mousepad",
  pluma: "Pluma",
  xed: "xed",
  notepadqq: "Notepadqq",
  // Atom family
  atom: "Atom",
  "atom-beta": "Atom Beta",
  "atom-nightly": "Atom Nightly",
  // JetBrains
  idea: "IntelliJ IDEA",
  "intellij-idea-ultimate": "IntelliJ IDEA Ultimate",
  phpstorm: "JetBrains PhpStorm",
  webstorm: "JetBrains WebStorm",
  pycharm: "JetBrains PyCharm",
  "pycharm-professional": "JetBrains PyCharm",
  clion: "JetBrains CLion",
  goland: "JetBrains GoLand",
  rubymine: "JetBrains RubyMine",
  rider: "JetBrains Rider",
  rustrover: "JetBrains RustRover",
  dataspell: "JetBrains DataSpell",
  studio: "Android Studio",
  // Niche / other
  "io.elementary.code": "Code (elementary OS)",
  "lite-xl": "Lite XL",
  pulsar: "Pulsar",
  typora: "Typora",
  fleet: "Fleet",
  cursor: "Cursor",
};

// Case-insensitive index. Windows resolves editors to paths whose casing
// comes from the registry (`Code.exe`, `Hyper.exe`), which would miss the
// lower-case keys above on an exact lookup.
const LOWER_LABELS: Record<string, string> = Object.fromEntries(
  Object.entries(COMMAND_TO_LABEL).map(([k, v]) => [k.toLowerCase(), v])
);

/// Windows detection stores the launcher itself — a JetBrains Toolbox /
/// VS Code `.cmd` shim, or the registry's `.exe` — so the basename arrives
/// as `code.cmd` / `Code.exe` rather than the bare `code` these tables are
/// keyed on. Without stripping, menus read "Open in code.cmd".
function stripExecutableSuffix(base: string): string {
  const m = /\.(cmd|bat|exe)$/i.exec(base);
  return m ? base.slice(0, -m[0].length) : base;
}

/// Best-effort friendly name for an editor configured as a shell command
/// (e.g. `"code"`, `"/usr/bin/subl"`, `"code --new-window"`,
/// `"C:\...\bin\code.cmd"`, `"/Applications/Visual Studio Code.app"`).
/// Falls back to the first token's basename so unknown editors still show
/// *something* sensible.
export function editorDisplayName(command: string | null | undefined): string | null {
  if (!command) return null;
  const trimmed = command.trim();
  if (!trimmed) return null;
  // Strip a leading quoted segment if present (Windows paths with spaces
  // are stored as `"C:\Program Files\..." --arg`).
  const first = trimmed.startsWith('"')
    ? trimmed.slice(1).split('"', 1)[0] ?? trimmed
    : trimmed.split(/\s+/, 1)[0] ?? trimmed;
  let base = first.split(/[\\/]/).pop() ?? first;
  // Strip ".app" suffix from macOS bundle paths before looking up.
  if (base.toLowerCase().endsWith(".app")) {
    base = base.slice(0, -4);
  }
  const exact = COMMAND_TO_LABEL[base];
  if (exact) return exact;
  const stripped = stripExecutableSuffix(base);
  return (
    COMMAND_TO_LABEL[stripped] ??
    LOWER_LABELS[stripped.toLowerCase()] ??
    stripped
  );
}
