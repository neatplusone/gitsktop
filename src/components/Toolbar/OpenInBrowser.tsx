import { useEffect, useRef, useState } from "react";
import { ChevronDown, ExternalLink } from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api } from "../../api";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import { useToast } from "../../contexts/ToastContext";
import type { RemoteInfo } from "../../types";
import styles from "./Toolbar.module.css";

const ICON_SIZE = 14;
const ICON_STROKE = 1.6;

export function OpenInBrowser() {
  const { activeRepoPath } = useWorkspaces();
  const { showError } = useToast();
  const [remotes, setRemotes] = useState<RemoteInfo[]>([]);
  const [menuOpen, setMenuOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!activeRepoPath) {
      setRemotes([]);
      return;
    }
    let cancelled = false;
    api
      .listRemotes(activeRepoPath)
      .then((list) => {
        if (!cancelled) setRemotes(list);
      })
      .catch(() => {
        if (!cancelled) setRemotes([]);
      });
    return () => {
      cancelled = true;
    };
  }, [activeRepoPath]);

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null;
      if (!t) return;
      if (t.closest("[data-open-browser-trigger]")) return;
      if (t.closest("[data-open-browser-menu]")) return;
      setMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  const browsable = remotes.filter((r) => r.web_url);

  if (!activeRepoPath || browsable.length === 0) {
    return null;
  }

  const handleOpenOne = async (url: string) => {
    try {
      await openUrl(url);
    } catch (e) {
      showError(`Couldn't open URL: ${e}`);
    }
    setMenuOpen(false);
  };

  if (browsable.length === 1) {
    const r = browsable[0]!;
    return (
      <button
        type="button"
        className={styles.action}
        title={`Open ${r.web_url} in your default browser`}
        onClick={() => handleOpenOne(r.web_url!)}
      >
        <ExternalLink size={ICON_SIZE} strokeWidth={ICON_STROKE} aria-hidden="true" />
        <span style={{ marginLeft: 4 }}>Open in browser</span>
      </button>
    );
  }

  // Multiple browsable remotes — open a small dropdown.
  const anchor = btnRef.current?.getBoundingClientRect();
  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={styles.action}
        data-open-browser-trigger
        title="Open this repo's remote in your default browser"
        onClick={() => setMenuOpen((v) => !v)}
      >
        <ExternalLink size={ICON_SIZE} strokeWidth={ICON_STROKE} aria-hidden="true" />
        <span style={{ marginLeft: 4 }}>Open in browser</span>
        <ChevronDown size={12} strokeWidth={ICON_STROKE} aria-hidden="true" />
      </button>
      {menuOpen && anchor && (
        <div
          data-open-browser-menu
          style={{
            position: "fixed",
            top: anchor.bottom + 4,
            left: anchor.left,
            background: "var(--bg-elev)",
            border: "1px solid var(--border)",
            borderRadius: "var(--radius-md)",
            boxShadow: "var(--shadow-md)",
            minWidth: 280,
            padding: 4,
            zIndex: 2000,
          }}
        >
          {browsable.map((r) => (
            <button
              key={r.name}
              type="button"
              style={{
                display: "flex",
                flexDirection: "column",
                alignItems: "flex-start",
                width: "100%",
                padding: "6px 10px",
                fontSize: 12,
                background: "transparent",
                border: "none",
                color: "var(--text)",
                cursor: "pointer",
                borderRadius: "var(--radius-sm)",
                textAlign: "left",
              }}
              onClick={() => handleOpenOne(r.web_url!)}
            >
              <span style={{ fontWeight: 600 }}>{r.name}</span>
              <span
                style={{
                  fontSize: 10,
                  color: "var(--text-muted)",
                  fontFamily: "var(--font-mono)",
                }}
              >
                {r.web_url}
              </span>
            </button>
          ))}
        </div>
      )}
    </>
  );
}
