import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
} from "react";
import type { ReactNode } from "react";
import { api } from "../api";
import type { Preferences } from "../types";
import { setPreferAbsoluteDates } from "../utils/time";

const DEFAULT_PREFS: Preferences = {
  theme: "system",
  external_editor: null,
  shell: null,
  tools_seeded: false,
  diff_tool: null,
  hint_mode: false,
  hooks_use_login_shell_env: false,
  run_git_hooks: "off",
  confirm_undo_commit: true,
  confirm_discard_changes: true,
  confirm_force_push: true,
  confirm_checkout_commit: true,
  confirm_discard_stash: true,
  repos_base_dir: null,
  blur_emails: false,
  credential_backend: "system_keyring",
  onboarded: false,
  default_publish_identity_id: null,
  branch_switch_dirty_strategy: "ask",
  hide_whitespace_in_diffs: false,
  diff_split_view: false,
  diff_tab_size: 4,
  diff_wrap_lines: true,
  branch_sort: "last_modified",
  sidebar_repo_status: true,
  commit_graph: false,
  conventional_commit_badges: true,
  diff_syntax_highlighting: true,
  diff_font_family: null,
  diff_font_size: 12,
  default_branch_name: null,
  zoom_level: 1,
  notifications_enabled: false,
  update_check_automatically: true,
  underline_links: false,
  reduce_motion: false,
  hide_on_close: false,
  prefer_absolute_dates: false,
};

interface PreferencesContextValue {
  prefs: Preferences;
  setPrefs: (next: Preferences) => Promise<void>;
  updatePrefs: (patch: Partial<Preferences>) => Promise<void>;
  refresh: () => Promise<void>;
  loading: boolean;
  showPreferences: boolean;
  openPreferences: () => void;
  closePreferences: () => void;
}

const Ctx = createContext<PreferencesContextValue | null>(null);

export function PreferencesProvider({ children }: { children: ReactNode }) {
  const [prefs, setPrefsState] = useState<Preferences>(DEFAULT_PREFS);
  const [loading, setLoading] = useState(true);
  const [showPreferences, setShowPreferences] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api
      .getPreferences()
      .then((p) => {
        if (!cancelled) setPrefsState(p);
      })
      .catch((e) => console.error("[prefs] load failed", e))
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // During render, not in an effect: children format their dates in this same pass.
  setPreferAbsoluteDates(prefs.prefer_absolute_dates);

  const setPrefs = useCallback(async (next: Preferences) => {
    const saved = await api.setPreferences(next);
    setPrefsState(saved);
  }, []);

  // Re-pull prefs from Rust (the source of truth) without writing. Used when a
  // backend command mutates config out-of-band — e.g. a credential-backend
  // migration flips `credential_backend` server-side and we need the UI to
  // reflect it.
  const refresh = useCallback(async () => {
    const p = await api.getPreferences();
    setPrefsState(p);
  }, []);

  const updatePrefs = useCallback(
    async (patch: Partial<Preferences>) => {
      const next = { ...prefs, ...patch } as Preferences;
      await setPrefs(next);
    },
    [prefs, setPrefs]
  );

  // Mirror theme onto <html>; absent attribute = follow OS (see tokens.css).
  useEffect(() => {
    const root = document.documentElement;
    if (prefs.theme === "system") {
      root.removeAttribute("data-theme");
    } else {
      root.setAttribute("data-theme", prefs.theme);
    }
  }, [prefs.theme]);

  // Mirror blur-emails onto <html> so the global `.private-email` CSS in
  // tokens.css can drive the blur from one selector rather than every
  // email-rendering component having to subscribe to PreferencesContext.
  useEffect(() => {
    const root = document.documentElement;
    if (prefs.blur_emails) {
      root.setAttribute("data-blur-emails", "true");
    } else {
      root.removeAttribute("data-blur-emails");
    }
  }, [prefs.blur_emails]);

  // Accessibility, same mirror. The rules live in tokens.css.
  useEffect(() => {
    const root = document.documentElement;
    root.toggleAttribute("data-underline-links", prefs.underline_links);
    root.toggleAttribute("data-reduce-motion", prefs.reduce_motion);
  }, [prefs.underline_links, prefs.reduce_motion]);

  // Bind Ctrl+, to open Preferences globally.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.key === ",") {
        e.preventDefault();
        setShowPreferences(true);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const value: PreferencesContextValue = {
    prefs,
    setPrefs,
    updatePrefs,
    refresh,
    loading,
    showPreferences,
    openPreferences: () => setShowPreferences(true),
    closePreferences: () => setShowPreferences(false),
  };

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function usePreferences() {
  const v = useContext(Ctx);
  if (!v) throw new Error("usePreferences must be used inside PreferencesProvider");
  return v;
}
