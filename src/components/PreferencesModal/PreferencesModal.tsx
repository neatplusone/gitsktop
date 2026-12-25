import { useEffect, useState } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { api } from "../../api";
import { usePreferences } from "../../contexts/PreferencesContext";
import { useUI } from "../../contexts/UIContext";
import type {
  HookMode,
  DetectedDiffTool,
  DetectedEditor,
  DetectedShell,
  EditorSource,
} from "../../types";
import { AccountsPane } from "../AccountsPane/AccountsPane";
import { IdentitiesManager } from "../IdentitiesModal/IdentitiesManager";
import { buildAccountTabs, type AccountTab } from "../../accountTabs";
import { AccessibilityPane, WindowAndUpdatesSections } from "../AppShell/ShellPreferences";
import styles from "./PreferencesModal.module.css";
import { clampNumeric } from "../../utils/textBox";
import { TextBox } from "../TextBox/TextBox";
import { useEscapeKey } from "../../hooks/useEscapeKey";

const CUSTOM_OPTION = "__custom__";

type PickerEntry = {
  kind: string;
  display_name: string;
  command: string;
  source?: EditorSource;
};

type ToolPickerProps = {
  entries: PickerEntry[];
  value: string | null;
  noneLabel: string;
  customValue: string;
  setCustomValue: (v: string) => void;
  customPlaceholder: string;
  onChange: (next: string | null) => void;
  emptyHint: string;
};

export function ToolPicker({
  entries,
  value,
  noneLabel,
  customValue,
  setCustomValue,
  customPlaceholder,
  onChange,
  emptyHint,
}: ToolPickerProps) {
  const matchedEntry = entries.find((e) => e.command === value);
  // Choosing Custom with nothing typed yet has no value to report, and without
  // this the select snapped back and the field never appeared.
  const [customPending, setCustomPending] = useState(false);
  const selectValue =
    value == null
      ? customPending
        ? CUSTOM_OPTION
        : ""
      : matchedEntry
        ? matchedEntry.command
        : CUSTOM_OPTION;
  const isCustomActive = selectValue === CUSTOM_OPTION;

  const handleSelect = (next: string) => {
    setCustomPending(next === CUSTOM_OPTION);
    if (next === "") {
      onChange(null);
    } else if (next === CUSTOM_OPTION) {
      // Activate Custom: commit whatever's in the field (or nothing yet).
      const trimmed = customValue.trim();
      if (trimmed) onChange(trimmed);
    } else {
      onChange(next);
    }
  };

  return (
    <div className={styles.pickerBox}>
      <select
        className={styles.pickerSelect}
        value={selectValue}
        onChange={(e) => handleSelect(e.target.value)}
      >
        <option value="">{noneLabel}</option>
        {entries.map((e) => (
          <option key={e.kind} value={e.command}>
            {e.display_name}
            {e.source && e.source !== "path" ? ` (${e.source})` : ""}
          </option>
        ))}
        <option value={CUSTOM_OPTION}>Custom command…</option>
      </select>
      {entries.length === 0 && (
        <div className={styles.toggleHint}>{emptyHint}</div>
      )}
      {matchedEntry && (
        <code className={styles.pickerResolvedPath}>{matchedEntry.command}</code>
      )}
      {isCustomActive && (
        <div className={styles.customEditorBox}>
          <TextBox
            className={styles.customEditorInput}
            value={customValue}
            onValueChange={setCustomValue}
            // Enter applies it, which the button-only version never did — a
            // command you have just finished typing is the one case where
            // reaching for the mouse is pure friction.
            onEnter={(v) => {
              if (v.trim()) onChange(v.trim());
            }}
            placeholder={customPlaceholder}
            spellCheck={false}
          />
          <button
            type="button"
            className={styles.customEditorBtn}
            disabled={!customValue.trim()}
            onClick={() => onChange(customValue.trim())}
          >
            Use this
          </button>
        </div>
      )}
    </div>
  );
}

type PrefsTab =
  | "accounts"
  | "identities"
  | "git"
  | "appearance"
  | "accessibility"
  | "prompts"
  | "advanced";

const TABS: { id: PrefsTab; label: string }[] = [
  { id: "accounts", label: "Accounts" },
  { id: "identities", label: "Identities" },
  { id: "git", label: "Git" },
  { id: "appearance", label: "Appearance" },
  { id: "accessibility", label: "Accessibility" },
  { id: "prompts", label: "Prompts" },
  { id: "advanced", label: "Advanced" },
];

export function PreferencesModal() {
  const { showPreferences, closePreferences, prefs, updatePrefs } =
    usePreferences();
  const { openIdentities } = useUI();
  const [tab, setTab] = useState<PrefsTab>("accounts");
  // Suggestion list for the diff-font field. Empty means we couldn't
  // enumerate (no fontconfig, or not Linux), not that there are no fonts —
  // the field stays usable as free text either way.
  const [monoFonts, setMonoFonts] = useState<string[]>([]);
  const [editors, setEditors] = useState<DetectedEditor[]>([]);
  const [loadingEditors, setLoadingEditors] = useState(false);
  // Both diff-font fields normalize what is typed — one trims, the other
  // clamps — so both use `commitOn="blur"` and neither keeps draft state of
  // its own. A rejected value needs no reset call: TextBox falls back to the
  // `value` prop, which is still the stored preference.
  const commitFontFamily = (raw: string) => {
    const next = raw.trim() || null;
    if (next === (prefs.diff_font_family ?? null)) return;
    updatePrefs({ diff_font_family: next }).catch((err) =>
      console.error("[prefs] update failed", err)
    );
  };

  const commitFontSize = (raw: string) => {
    // null means "not a number yet" rather than "use the minimum" — the
    // distinction that made every size below 10 typable.
    const clamped = clampNumeric(raw, 8, 32);
    if (clamped === null || clamped === prefs.diff_font_size) return;
    updatePrefs({ diff_font_size: clamped }).catch((err) =>
      console.error("[prefs] update failed", err)
    );
  };

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    api
      .listMonospaceFonts()
      .then((f) => {
        if (!cancelled) setMonoFonts(f);
      })
      .catch(() => {
        if (!cancelled) setMonoFonts([]);
      });
    return () => {
      cancelled = true;
    };
  }, [open]);
  const [customEditor, setCustomEditor] = useState("");
  const [shells, setShells] = useState<DetectedShell[]>([]);
  const [loadingShells, setLoadingShells] = useState(false);
  const [customShell, setCustomShell] = useState("");
  const [diffTools, setDiffTools] = useState<DetectedDiffTool[]>([]);
  const [loadingDiffTools, setLoadingDiffTools] = useState(false);
  const [customDiffTool, setCustomDiffTool] = useState("");
  // The two path/name fields below normalize on commit and so use
  // `TextBox commitOn="blur"` rather than draft state of their own — see the
  // component's doc comment for why per-keystroke normalization fights the
  // typist. Enter now commits them too, which hand-rolled drafts never did.
  const [reposBaseDirPlaceholder, setReposBaseDirPlaceholder] = useState("");
  // Signed-in accounts for the "Default publish account" picker (same
  // filter + order PublishDialog's tabs use).
  const [publishAccounts, setPublishAccounts] = useState<AccountTab[]>([]);

  useEffect(() => {
    if (showPreferences) setTab("accounts");
  }, [showPreferences]);

  useEscapeKey(showPreferences, closePreferences);

  useEffect(() => {
    if (!showPreferences) return;
    setLoadingEditors(true);
    api
      .detectEditors()
      .then((list) => setEditors(list))
      .catch(() => setEditors([]))
      .finally(() => setLoadingEditors(false));
    setCustomEditor(prefs.external_editor ?? "");
  }, [showPreferences, prefs.external_editor]);

  useEffect(() => {
    if (!showPreferences) return;
    setLoadingShells(true);
    api
      .detectShells()
      .then((list) => setShells(list))
      .catch(() => setShells([]))
      .finally(() => setLoadingShells(false));
    setCustomShell(prefs.shell ?? "");
  }, [showPreferences, prefs.shell]);

  useEffect(() => {
    if (!showPreferences) return;
    setLoadingDiffTools(true);
    api
      .detectDiffTools()
      .then((list) => setDiffTools(list))
      .catch(() => setDiffTools([]))
      .finally(() => setLoadingDiffTools(false));
    setCustomDiffTool(prefs.diff_tool ?? "");
  }, [showPreferences, prefs.diff_tool]);

  useEffect(() => {
    if (!showPreferences) return;
    api
      .defaultReposDir()
      .then((p) => setReposBaseDirPlaceholder(p ?? ""))
      .catch(() => setReposBaseDirPlaceholder(""));
  }, [showPreferences, prefs.repos_base_dir]);

  useEffect(() => {
    if (!showPreferences) return;
    api
      .listIdentities()
      .then((ids) => setPublishAccounts(buildAccountTabs(ids)))
      .catch(() => setPublishAccounts([]));
  }, [showPreferences]);

  const commitDefaultBranch = (raw: string) => {
    const trimmed = raw.trim();
    const next = trimmed === "" || trimmed === "main" ? null : trimmed;
    if (next === (prefs.default_branch_name ?? null)) return;
    updatePrefs({ default_branch_name: next }).catch((e) =>
      console.error("[prefs] update failed", e)
    );
  };

  const commitReposBaseDir = (raw: string) => {
    const trimmed = raw.trim();
    const next = trimmed === "" ? null : trimmed;
    if (next === (prefs.repos_base_dir ?? null)) return;
    updatePrefs({ repos_base_dir: next }).catch((e) =>
      console.error("[prefs] update failed", e)
    );
  };

  const handleBrowseReposBaseDir = async () => {
    const sel = await openDialog({
      directory: true,
      multiple: false,
      defaultPath:
        prefs.repos_base_dir || reposBaseDirPlaceholder || undefined,
    });
    if (typeof sel !== "string") return;
    commitReposBaseDir(sel);
  };

  if (!showPreferences) return null;

  const installed = editors.filter((e) => e.installed);
  const installedShells = shells.filter((s) => s.installed);
  const installedDiffTools = diffTools.filter((d) => d.installed);

  return (
    <div className={styles.backdrop} onClick={closePreferences}>
      <div
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-labelledby="preferences-title"
        onClick={(e) => e.stopPropagation()}
      >
        <header className={styles.header}>
          <h2 id="preferences-title" className={styles.title}>
            Options
          </h2>
        </header>
        <div className={styles.tabs} role="tablist" aria-label="Options sections">
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={tab === t.id}
              className={`${styles.tab} ${tab === t.id ? styles.tabActive : ""}`}
              onClick={() => setTab(t.id)}
            >
              {t.label}
            </button>
          ))}
        </div>
        <div className={styles.body}>
          {tab === "accounts" && (
            <section className={styles.section}>
              <div className={styles.paneFrame}>
                <AccountsPane />
              </div>
              <div className={styles.stubCopyMuted}>
                Access tokens are saved in your chosen credential store
                (your system keyring by default), never in plain config
                files. Browser sign-in uses OAuth with PKCE, so no client
                secret is kept on your machine.
              </div>
            </section>
          )}

          {tab === "identities" && (
            <section className={styles.section}>
              <div className={styles.paneFrame}>
                <IdentitiesManager />
              </div>
              <div className={styles.stubCopyMuted}>
                Identities apply per workspace and per repo — resolution order
                is repo override → workspace default → git config. Editing a
                name or email keeps every assignment intact.
              </div>
            </section>
          )}

          {tab === "git" && (
            <>
              <section className={styles.section}>
                <div className={styles.sectionTitle}>
                  Default branch for new repositories
                </div>
                <div className={styles.toggleHint}>
                  Pre-fills the initial-branch field in the New-repository
                  dialog (you can still change it per repo). Leave blank
                  for <code>main</code>. Gitsktop never writes git's global{" "}
                  <code>init.defaultBranch</code>.
                </div>
                <div className={styles.customEditorBox}>
                  <TextBox
                    className={styles.customEditorInput}
                    commitOn="blur"
                    value={prefs.default_branch_name ?? ""}
                    onValueChange={commitDefaultBranch}
                    placeholder="main"
                    spellCheck={false}
                  />
                </div>
              </section>

              <section className={styles.section}>
                <div className={styles.sectionTitle}>Default git identity</div>
                <div className={styles.stubCopy}>
                  <p>
                    Gitsktop resolves identity from workspace defaults and
                    per-repo overrides instead of a single global setting —
                    open the identities manager to add identities and assign
                    them to workspaces and repos.
                  </p>
                </div>
                <div className={styles.actionRow}>
                  <button
                    type="button"
                    className={styles.btn}
                    onClick={() => {
                      closePreferences();
                      openIdentities();
                    }}
                  >
                    Manage identities…
                  </button>
                </div>
              </section>
            </>
          )}

          {tab === "appearance" && (
            <>
              <section className={styles.section}>
                <div className={styles.sectionTitle}>Learning</div>
                <div className={styles.toggleRow}>
                  <div>
                    <div className={styles.toggleLabel}>Hint mode</div>
                    <div className={styles.toggleHint}>
                      Show the underlying <code>git</code> command for each UI
                      action. Useful for learning git or for double-checking
                      what Gitsktop is about to run.
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={prefs.hint_mode}
                    className={`${styles.toggleSwitch} ${prefs.hint_mode ? styles.toggleSwitchOn : ""}`}
                    onClick={() =>
                      updatePrefs({ hint_mode: !prefs.hint_mode }).catch((e) =>
                        console.error("[prefs] update failed", e)
                      )
                    }
                  />
                </div>
              </section>

              <section className={styles.section}>
                <div className={styles.sectionTitle}>Git hooks</div>
                <div className={styles.toggleRow}>
                  <div>
                    <div className={styles.toggleLabel}>Run repositories' git hooks</div>
                    <div className={styles.toggleHint}>
                      Hooks are scripts a repository can carry that git runs by itself on commit,
                      checkout, pull and push. A cloned or copied repository can bring its own.
                      <b> Off</b> never runs them unless you ask for one commit or push.
                      <b> Ask</b> runs them in repositories you allow, and stops if they change. A repository's <code>core.fsmonitor</code>, which git runs on every
                      status, always needs allowing. Hooks from your own global git config run
                      either way.
                    </div>
                  </div>
                  <select
                    className={styles.pickerSelect}
                    value={prefs.run_git_hooks ?? "off"}
                    onChange={(e) =>
                      updatePrefs({ run_git_hooks: e.target.value as HookMode }).catch((err) =>
                        console.error("[prefs] update failed", err)
                      )
                    }
                  >
                    <option value="off">Off (default)</option>
                    <option value="ask">Ask</option>
                    <option value="on">On (git's default)</option>
                  </select>
                </div>
              </section>

              {!/win/i.test(navigator.platform) && (
                <section className={styles.section}>
                  <div className={styles.sectionTitle}>Commit hooks</div>
                  <div className={styles.toggleRow}>
                    <div>
                      <div className={styles.toggleLabel}>Use my login shell's environment</div>
                      <div className={styles.toggleHint}>
                        Hooks normally see this app's environment, which may not have tools
                        like <code>nvm</code> or <code>pyenv</code> on its <code>PATH</code>.
                        This runs your login shell before commits in repositories with hooks,
                        which runs your shell profile, and hands its variables to the hooks.
                      </div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={!!prefs.hooks_use_login_shell_env}
                      className={`${styles.toggleSwitch} ${prefs.hooks_use_login_shell_env ? styles.toggleSwitchOn : ""}`}
                      onClick={() =>
                        updatePrefs({
                          hooks_use_login_shell_env: !prefs.hooks_use_login_shell_env,
                        }).catch((e) => console.error("[prefs] update failed", e))
                      }
                    />
                  </div>
                </section>
              )}

              <section className={styles.section}>
                <div className={styles.sectionTitle}>Privacy</div>
                <div className={styles.toggleRow}>
                  <div>
                    <div className={styles.toggleLabel}>Blur emails</div>
                    <div className={styles.toggleHint}>
                      Apply a CSS blur to every visible email address —
                      commit authors, signed-in accounts, identity rows.
                      Hover an address to reveal it. Great for
                      screenshots, screen-shares, and pair-programming
                      sessions. The blur is visual only; nothing about
                      how identities resolve changes.
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={prefs.blur_emails}
                    className={`${styles.toggleSwitch} ${prefs.blur_emails ? styles.toggleSwitchOn : ""}`}
                    onClick={() =>
                      updatePrefs({ blur_emails: !prefs.blur_emails }).catch(
                        (e) => console.error("[prefs] update failed", e)
                      )
                    }
                  />
                </div>
              </section>

              <section className={styles.section}>
                <div className={styles.sectionTitle}>Diffs</div>
                <div className={styles.toggleRow}>
                  <div>
                    <div className={styles.toggleLabel}>
                      Hide whitespace changes
                    </div>
                    <div className={styles.toggleHint}>
                      Render diffs with <code>git diff -w</code> so
                      indentation-only and trailing-whitespace edits don't
                      drown out the real changes. While on, per-hunk
                      staging is unavailable — the visible hunks no longer
                      line up with the actual patch.
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={prefs.hide_whitespace_in_diffs}
                    className={`${styles.toggleSwitch} ${prefs.hide_whitespace_in_diffs ? styles.toggleSwitchOn : ""}`}
                    onClick={() =>
                      updatePrefs({
                        hide_whitespace_in_diffs:
                          !prefs.hide_whitespace_in_diffs,
                      }).catch((e) =>
                        console.error("[prefs] update failed", e)
                      )
                    }
                  />
                </div>
                <div className={styles.toggleRow}>
                  <div>
                    <div className={styles.toggleLabel}>
                      Split diff view
                    </div>
                    <div className={styles.toggleHint}>
                      Show removed and added lines side by side instead of
                      one above the other. Selecting lines works the same in
                      both.
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={prefs.diff_split_view}
                    className={`${styles.toggleSwitch} ${prefs.diff_split_view ? styles.toggleSwitchOn : ""}`}
                    onClick={() =>
                      updatePrefs({
                        diff_split_view: !prefs.diff_split_view,
                      }).catch((e) =>
                        console.error("[prefs] update failed", e)
                      )
                    }
                  />
                </div>
                <div className={styles.toggleRow}>
                  <div>
                    <div className={styles.toggleLabel}>
                      Wrap long diff lines
                    </div>
                    <div className={styles.toggleHint}>
                      On, long lines wrap. Off, they run off to the side in a
                      horizontal scroller and columns stay aligned across
                      rows, which makes a one-character change easier to
                      spot.
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={prefs.diff_wrap_lines}
                    className={`${styles.toggleSwitch} ${prefs.diff_wrap_lines ? styles.toggleSwitchOn : ""}`}
                    onClick={() =>
                      updatePrefs({
                        diff_wrap_lines: !prefs.diff_wrap_lines,
                      }).catch((e) =>
                        console.error("[prefs] update failed", e)
                      )
                    }
                  />
                </div>
                <div className={styles.toggleRow}>
                  <div>
                    <div className={styles.toggleLabel}>
                      Syntax highlighting in diffs
                    </div>
                    <div className={styles.toggleHint}>
                      Colour code by language in every diff. Plain text always
                      appears first. Very large files and very long lines stay
                      plain either way.
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-label="Syntax highlighting in diffs"
                    aria-checked={prefs.diff_syntax_highlighting}
                    className={`${styles.toggleSwitch} ${prefs.diff_syntax_highlighting ? styles.toggleSwitchOn : ""}`}
                    onClick={() =>
                      updatePrefs({
                        diff_syntax_highlighting: !prefs.diff_syntax_highlighting,
                      }).catch((e) => console.error("[prefs] update failed", e))
                    }
                  />
                </div>
                <div className={styles.toggleRow}>
                  <div>
                    <div className={styles.toggleLabel}>Tab width</div>
                    <div className={styles.toggleHint}>
                      How many columns a tab character spans in diff text.
                    </div>
                    <div
                      className={styles.themeRow}
                      role="radiogroup"
                      aria-label="Diff tab width"
                    >
                      {([2, 3, 4, 6, 8] as const).map((n) => (
                        <button
                          key={n}
                          type="button"
                          role="radio"
                          aria-checked={prefs.diff_tab_size === n}
                          className={`${styles.themeBtn} ${prefs.diff_tab_size === n ? styles.themeBtnActive : ""}`}
                          onClick={() =>
                            updatePrefs({ diff_tab_size: n }).catch((e) =>
                              console.error("[prefs] update failed", e)
                            )
                          }
                        >
                          {n}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
                <div className={styles.toggleRow}>
                  <div>
                    <div className={styles.toggleLabel}>Diff font</div>
                    <div className={styles.toggleHint}>
                      Leave the family blank to use the app's monospace
                      stack. The suggestion list comes from fontconfig, so
                      it is Linux-only — on other platforms type the family
                      name.
                    </div>
                    <div className={styles.fontRow}>
                      {/* Trimming and persisting on every keystroke made a
                          multi-word family unreachable — the trimmed value
                          round-tripped through the config and snapped the
                          controlled input back, eating the space in
                          "JetBrains Mono" every time. It also wrote
                          config.json and an audit line per character. */}
                      <TextBox
                        className={styles.fontInput}
                        commitOn="blur"
                        list="gitsktop-mono-fonts"
                        placeholder="e.g. JetBrains Mono"
                        value={prefs.diff_font_family ?? ""}
                        spellCheck={false}
                        onValueChange={commitFontFamily}
                      />
                      <datalist id="gitsktop-mono-fonts">
                        {monoFonts.map((f) => (
                          <option key={f} value={f} />
                        ))}
                      </datalist>
                      {/* Same reason as the family field: clamping each
                          keystroke meant typing "14" persisted 8 and snapped
                          the box, so any size whose first digit is below 8
                          was untypable. DiffView re-clamps at render, so
                          that is still the guard against a hand-edited
                          config. */}
                      <TextBox
                        className={styles.fontSizeInput}
                        commitOn="blur"
                        type="number"
                        min={8}
                        max={32}
                        aria-label="Diff font size"
                        value={String(prefs.diff_font_size)}
                        onValueChange={commitFontSize}
                      />
                    </div>
                  </div>
                </div>
                <div className={styles.toggleRow}>
                  <div>
                    <div className={styles.toggleLabel}>
                      Repository status in the sidebar
                    </div>
                    <div className={styles.toggleHint}>
                      Show each repository's branch, how far it has drifted
                      from its upstream, and whether anything is uncommitted.
                      Costs one <code>git status</code> per repository in the
                      workspace, re-read when the window regains focus — turn
                      it off if you keep many large repositories, or any on a
                      network drive.
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={prefs.sidebar_repo_status}
                    className={`${styles.toggleSwitch} ${prefs.sidebar_repo_status ? styles.toggleSwitchOn : ""}`}
                    onClick={() =>
                      updatePrefs({
                        sidebar_repo_status: !prefs.sidebar_repo_status,
                      }).catch((e) => console.error("[prefs] update failed", e))
                    }
                  />
                </div>
                <div className={styles.toggleRow}>
                  <div>
                    <div className={styles.toggleLabel}>Commit graph</div>
                    <div className={styles.toggleHint}>
                      Draw branch and merge structure beside the history.
                      Off by default: on a linear history it is a column of
                      dots, and the space is worth more to the commit
                      message. Merges are drawn hollow.
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={prefs.commit_graph}
                    className={`${styles.toggleSwitch} ${prefs.commit_graph ? styles.toggleSwitchOn : ""}`}
                    onClick={() =>
                      updatePrefs({ commit_graph: !prefs.commit_graph }).catch(
                        (e) => console.error("[prefs] update failed", e)
                      )
                    }
                  />
                </div>
                <div className={styles.toggleRow}>
                  <div>
                    <div className={styles.toggleLabel}>
                      Conventional Commit badges
                    </div>
                    <div className={styles.toggleHint}>
                      Show a <code>feat(scope):</code> prefix in the history
                      as a coloured badge instead of leaving it inline. A
                      message that doesn't follow the convention is shown
                      unchanged either way.
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={prefs.conventional_commit_badges}
                    className={`${styles.toggleSwitch} ${prefs.conventional_commit_badges ? styles.toggleSwitchOn : ""}`}
                    onClick={() =>
                      updatePrefs({
                        conventional_commit_badges:
                          !prefs.conventional_commit_badges,
                      }).catch((e) =>
                        console.error("[prefs] update failed", e)
                      )
                    }
                  />
                </div>
                <div className={styles.toggleRow}>
                  <div>
                    <div className={styles.toggleLabel}>Branch list order</div>
                    <div className={styles.toggleHint}>
                      How the branch picker sorts when you haven't typed a
                      filter. Recently active first suits mid-task switching;
                      alphabetical is easier to scan in a repo with many
                      branches.
                    </div>
                    <div
                      className={styles.themeRow}
                      role="radiogroup"
                      aria-label="Branch list order"
                    >
                      {(
                        [
                          ["last_modified", "Recently active"],
                          ["name", "Alphabetical"],
                        ] as const
                      ).map(([value, label]) => (
                        <button
                          key={value}
                          type="button"
                          role="radio"
                          aria-checked={prefs.branch_sort === value}
                          className={`${styles.themeBtn} ${prefs.branch_sort === value ? styles.themeBtnActive : ""}`}
                          onClick={() =>
                            updatePrefs({ branch_sort: value }).catch((e) =>
                              console.error("[prefs] update failed", e)
                            )
                          }
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              </section>

              <section className={styles.section}>
                <div className={styles.sectionTitle}>Theme</div>
                <div className={styles.toggleHint}>
                  "System" follows your OS preference and switches live when
                  the OS theme changes.
                </div>
                <div
                  className={styles.themeRow}
                  role="radiogroup"
                  aria-label="Theme"
                >
                  {(["system", "light", "dark"] as const).map((t) => (
                    <button
                      key={t}
                      type="button"
                      role="radio"
                      aria-checked={prefs.theme === t}
                      className={`${styles.themeBtn} ${prefs.theme === t ? styles.themeBtnActive : ""}`}
                      onClick={() =>
                        updatePrefs({ theme: t }).catch((e) =>
                          console.error("[prefs] update failed", e)
                        )
                      }
                    >
                      {t === "system" ? "System" : t === "light" ? "Light" : "Dark"}
                    </button>
                  ))}
                </div>
              </section>
            </>
          )}

          {tab === "prompts" && (
            <section className={styles.section}>
              <div className={styles.sectionTitle}>Confirmation prompts</div>
              <div className={styles.toggleRow}>
                <div>
                  <div className={styles.toggleLabel}>
                    Warn before undoing a commit with working-tree changes
                  </div>
                  <div className={styles.toggleHint}>
                    When on, the "Undo" button shows a confirmation dialog if
                    you have uncommitted edits — the undone commit's changes
                    will come back unstaged and may be hard to separate from
                    your in-progress work. Off-by-default once you click
                    "Do not show this message again".
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={prefs.confirm_undo_commit}
                  className={`${styles.toggleSwitch} ${prefs.confirm_undo_commit ? styles.toggleSwitchOn : ""}`}
                  onClick={() =>
                    updatePrefs({
                      confirm_undo_commit: !prefs.confirm_undo_commit,
                    }).catch((e) =>
                      console.error("[prefs] update failed", e)
                    )
                  }
                />
              </div>
              <div className={styles.toggleRow}>
                <div>
                  <div className={styles.toggleLabel}>
                    Warn before discarding changes
                  </div>
                  <div className={styles.toggleHint}>
                    When on, discarding a file from the changes list asks for
                    confirmation first. Discarded files move to the Trash
                    (Recycle Bin on Windows) so they can be restored.
                    Off-by-default once you click "Do not show this message
                    again".
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={prefs.confirm_discard_changes}
                  className={`${styles.toggleSwitch} ${prefs.confirm_discard_changes ? styles.toggleSwitchOn : ""}`}
                  onClick={() =>
                    updatePrefs({
                      confirm_discard_changes: !prefs.confirm_discard_changes,
                    }).catch((e) =>
                      console.error("[prefs] update failed", e)
                    )
                  }
                />
              </div>
              <div className={styles.toggleRow}>
                <div>
                  <div className={styles.toggleLabel}>
                    Warn before force-pushing
                  </div>
                  <div className={styles.toggleHint}>
                    When on, force-pushing asks first — it rewrites the remote
                    branch, so anyone who pulled it will need to reset. Uses
                    <code> --force-with-lease</code> either way. Turn off if you
                    force-push your own branches routinely.
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={prefs.confirm_force_push}
                  className={`${styles.toggleSwitch} ${prefs.confirm_force_push ? styles.toggleSwitchOn : ""}`}
                  onClick={() =>
                    updatePrefs({
                      confirm_force_push: !prefs.confirm_force_push,
                    }).catch((e) =>
                      console.error("[prefs] update failed", e)
                    )
                  }
                />
              </div>
              <div className={styles.toggleRow}>
                <div>
                  <div className={styles.toggleLabel}>
                    Warn before checking out a commit
                  </div>
                  <div className={styles.toggleHint}>
                    When on, checking out a commit from history asks first — it
                    puts you in a detached HEAD, off any branch.
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={prefs.confirm_checkout_commit}
                  className={`${styles.toggleSwitch} ${prefs.confirm_checkout_commit ? styles.toggleSwitchOn : ""}`}
                  onClick={() =>
                    updatePrefs({
                      confirm_checkout_commit: !prefs.confirm_checkout_commit,
                    }).catch((e) =>
                      console.error("[prefs] update failed", e)
                    )
                  }
                />
              </div>
              <div className={styles.toggleRow}>
                <div>
                  <div className={styles.toggleLabel}>
                    Warn before dropping a stash
                  </div>
                  <div className={styles.toggleHint}>
                    When on, dropping a stash entry asks first. Unlike
                    discarded files, a dropped stash doesn't go to the Trash —
                    git deletes it, so it can't be recovered.
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={prefs.confirm_discard_stash}
                  className={`${styles.toggleSwitch} ${prefs.confirm_discard_stash ? styles.toggleSwitchOn : ""}`}
                  onClick={() =>
                    updatePrefs({
                      confirm_discard_stash: !prefs.confirm_discard_stash,
                    }).catch((e) =>
                      console.error("[prefs] update failed", e)
                    )
                  }
                />
              </div>
              <div className={styles.toggleRow}>
                <div>
                  <div className={styles.toggleLabel}>
                    If I have changes and I switch branches…
                  </div>
                  <div className={styles.toggleHint}>
                    "Ask" shows a dialog each time. "Bring" carries the
                    changes to the branch you're switching to (kept safe in
                    a stash if they conflict). "Leave" stashes them on the
                    branch you're leaving — they come back from the stash
                    popover.
                  </div>
                  <div
                    className={styles.themeRow}
                    role="radiogroup"
                    aria-label="Uncommitted changes on branch switch"
                  >
                    {(
                      [
                        ["ask", "Ask each time"],
                        ["always_bring", "Bring them along"],
                        ["always_leave", "Leave them stashed"],
                      ] as const
                    ).map(([value, label]) => (
                      <button
                        key={value}
                        type="button"
                        role="radio"
                        aria-checked={prefs.branch_switch_dirty_strategy === value}
                        className={`${styles.themeBtn} ${prefs.branch_switch_dirty_strategy === value ? styles.themeBtnActive : ""}`}
                        onClick={() =>
                          updatePrefs({
                            branch_switch_dirty_strategy: value,
                          }).catch((e) =>
                            console.error("[prefs] update failed", e)
                          )
                        }
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
              <div className={styles.stubCopy}>
                <p className={styles.stubCopyMuted}>
                  More toggles (before force push, before checking out a commit
                  by SHA) will land here as the flows pick them up. Today,
                  force-revert with rewrite has its own typed-SHA confirm.
                </p>
              </div>
            </section>
          )}

          {tab === "accessibility" && <AccessibilityPane />}
          {tab === "advanced" && (
            <>
              <WindowAndUpdatesSections />
              <section className={styles.section}>
                <div className={styles.sectionTitle}>External editor</div>
                {loadingEditors && (
                  <div className={styles.toggleHint}>
                    Detecting installed editors…
                  </div>
                )}
                {!loadingEditors && (
                  <>
                    <div className={styles.toggleHint}>
                      Used by "Open in editor" actions. Auto-detected from
                      common install locations (PATH, /snap/bin, flatpak,
                      JetBrains Toolbox on Linux; Spotlight on macOS;
                      registry on Windows). Pick another or use a custom
                      command if Gitsktop missed yours.
                    </div>
                    <ToolPicker
                      entries={installed}
                      value={prefs.external_editor ?? null}
                      noneLabel={`None — disables "Open in editor"`}
                      customValue={customEditor}
                      setCustomValue={setCustomEditor}
                      customPlaceholder="e.g. /opt/myeditor/bin/me --open <PATH> — <PATH> optional, appended last if omitted"
                      emptyHint="No editors detected. Pick Custom command to set one manually."
                      onChange={(next) =>
                        updatePrefs({ external_editor: next }).catch(
                          console.error
                        )
                      }
                    />
                  </>
                )}
              </section>

              <section className={styles.section}>
                <div className={styles.sectionTitle}>Shell / terminal</div>
                {loadingShells && (
                  <div className={styles.toggleHint}>
                    Detecting installed terminals…
                  </div>
                )}
                {!loadingShells && (
                  <>
                    <div className={styles.toggleHint}>
                      Used by the "Open in shell" repo right-click. Linux:
                      common terminals from PATH. macOS: Spotlight bundle
                      lookups. Windows: cmd / PowerShell / PowerShell Core /
                      Git Bash / Windows Terminal / Hyper / WSL / Alacritty
                      / Fluent Terminal / Cygwin. The terminal opens with
                      the repository as its working directory.
                    </div>
                    <ToolPicker
                      entries={installedShells}
                      value={prefs.shell ?? null}
                      noneLabel="None"
                      customValue={customShell}
                      setCustomValue={setCustomShell}
                      customPlaceholder="e.g. /usr/bin/alacritty"
                      emptyHint="No terminals detected. Pick Custom command to set one manually."
                      onChange={(next) =>
                        updatePrefs({ shell: next }).catch(console.error)
                      }
                    />
                  </>
                )}
              </section>

              <section className={styles.section}>
                <div className={styles.sectionTitle}>
                  Default location for new repositories
                </div>
                <div className={styles.toggleHint}>
                  Parent folder pre-filled in the Clone and New-repository
                  dialogs. Leave blank to use{" "}
                  <code>{reposBaseDirPlaceholder || "your home folder"}</code>
                  . Existing repos are never moved.
                </div>
                <div className={styles.customEditorBox}>
                  <TextBox
                    className={styles.customEditorInput}
                    commitOn="blur"
                    value={prefs.repos_base_dir ?? ""}
                    onValueChange={commitReposBaseDir}
                    placeholder={reposBaseDirPlaceholder || "~/"}
                    spellCheck={false}
                  />
                  <button
                    type="button"
                    className={styles.customEditorBtn}
                    onClick={handleBrowseReposBaseDir}
                  >
                    Browse…
                  </button>
                </div>
              </section>

              <section className={styles.section}>
                <div className={styles.sectionTitle}>
                  Default publish account
                </div>
                <div className={styles.toggleHint}>
                  Pre-selected account when publishing a repository. "First
                  available" keeps the default order (GitHub first).
                </div>
                <select
                  className={styles.customEditorInput}
                  value={prefs.default_publish_identity_id ?? ""}
                  onChange={(e) =>
                    updatePrefs({
                      default_publish_identity_id: e.target.value || null,
                    }).catch(console.error)
                  }
                >
                  <option value="">First available (GitHub first)</option>
                  {publishAccounts.map((t) => (
                    <option key={t.identityId} value={t.identityId}>
                      {t.identity.display_name} — {t.label}
                    </option>
                  ))}
                </select>
              </section>

              <section className={styles.section}>
                <div className={styles.sectionTitle}>Diff / merge tool</div>
                {loadingDiffTools && (
                  <div className={styles.toggleHint}>
                    Detecting installed merge tools…
                  </div>
                )}
                {!loadingDiffTools && (
                  <>
                    <div className={styles.toggleHint}>
                      Used by "Resolve in merge tool" on conflicted files
                      (launches <code>git mergetool</code>). Auto-detected from
                      your PATH. Pick another or set a custom command.
                    </div>
                    <ToolPicker
                      entries={installedDiffTools}
                      value={prefs.diff_tool ?? null}
                      noneLabel="None — use git config merge.tool"
                      customValue={customDiffTool}
                      setCustomValue={setCustomDiffTool}
                      customPlaceholder='e.g. meld "$LOCAL" "$MERGED" "$REMOTE"'
                      emptyHint="No merge tools detected on PATH. Pick Custom command to set one."
                      onChange={(next) =>
                        updatePrefs({ diff_tool: next }).catch(console.error)
                      }
                    />
                  </>
                )}
              </section>
            </>
          )}
        </div>
        <footer className={styles.footer}>
          <span className={styles.shortcut}>Ctrl+, opens this anywhere</span>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnPrimary}`}
            onClick={closePreferences}
          >
            Done
          </button>
        </footer>
      </div>
    </div>
  );
}
