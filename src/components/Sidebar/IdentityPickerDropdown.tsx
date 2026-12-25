import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Check } from "lucide-react";
import { api } from "../../api";
import type { Identity } from "../../types";
import { Avatar } from "../Avatar/Avatar";
import { PrivateEmail } from "../PrivateEmail/PrivateEmail";
import styles from "./IdentityPickerDropdown.module.css";
import { useEscapeKey } from "../../hooks/useEscapeKey";

interface Props {
  anchor: DOMRect;
  /** Identity that's currently the default — get the ✓. */
  defaultId: string | null;
  /** The repo's resolved baseline identity (repo override → workspace default).
   *  What "clear the one-time override" actually falls back to. */
  baselineIdentity?: Identity | null;
  /** True when the baseline is a persistent per-repo (or per-remote) override
   *  rather than the plain workspace default — relabels the first row. */
  baselineIsOverride?: boolean;
  /** Currently-selected one-time override (null = use default). */
  selectedOverrideId: string | null;
  /** Workspace branding for the "Workspace default" row. */
  workspaceName: string;
  workspaceColor: string;
  workspaceLogo: string | null;
  onSelectOverride: (id: string | null) => void;
  onManage: () => void;
  onClose: () => void;
}

export function IdentityPickerDropdown({
  anchor,
  defaultId,
  baselineIdentity,
  baselineIsOverride,
  selectedOverrideId,
  workspaceName,
  workspaceColor,
  workspaceLogo,
  onSelectOverride,
  onManage,
  onClose,
}: Props) {
  const [identities, setIdentities] = useState<Identity[]>([]);
  const [loading, setLoading] = useState(true);
  const ref = useRef<HTMLDivElement | null>(null);

  // `claim`: this opens on top of a dialog that also closes on Escape, and
  // two document listeners both fire on one keypress — without it, Escape
  // dismisses the dropdown and the dialog behind it in the same breath.
  useEscapeKey(true, onClose, { claim: true });

  useEffect(() => {
    let cancelled = false;
    api
      .listIdentities()
      .then((list) => {
        if (!cancelled) setIdentities(list);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null;
      if (!t) return;
      if (ref.current && ref.current.contains(t)) return;
      if (t.closest("[data-identity-picker-trigger]")) return;
      onClose();
    };
    document.addEventListener("mousedown", onDown);
    return () => {
      document.removeEventListener("mousedown", onDown);
    };
  }, [onClose]);

  // Anchor from the bottom of the viewport so the popup stays flush with the
  // avatar regardless of how tall it actually renders. The CSS max-height still
  // caps growth; before this, a small list left a tall empty gap because we
  // assumed the full 240px height when positioning from the top.
  const bottom = Math.max(8, window.innerHeight - anchor.top + 8);
  const left = Math.max(8, anchor.left);

  const defaultIdentity = useMemo(
    () => (defaultId ? identities.find((i) => i.id === defaultId) ?? null : null),
    [identities, defaultId]
  );
  const wsInitial =
    (workspaceName || "?").trim().charAt(0).toUpperCase() || "?";

  // The first row clears the one-time pick and falls back to the repo's
  // resolved baseline — which is the per-repo override when one is set, NOT
  // necessarily the workspace default. Label it accordingly so it isn't
  // misleading.
  const firstRowName = baselineIsOverride
    ? "Repo default"
    : `Workspace default${workspaceName ? ` · ${workspaceName}` : ""}`;

  let defaultSubtitle: ReactNode =
    "Uses the workspace's default identity at commit time";
  if (baselineIsOverride && baselineIdentity) {
    defaultSubtitle = (
      <>
        as {baselineIdentity.display_name} &lt;
        <PrivateEmail>{baselineIdentity.email}</PrivateEmail>&gt; · this repo's
        override
      </>
    );
  } else if (!loading) {
    if (!defaultId) {
      defaultSubtitle = "(no default set) · pick one to set a default";
    } else if (!defaultIdentity) {
      defaultSubtitle = "(default identity missing) · pick one";
    } else {
      const auth = defaultIdentity.auth;
      if (auth.kind === "token" && auth.username_hint && auth.host) {
        defaultSubtitle = `as ${defaultIdentity.display_name} · @${auth.username_hint} on ${auth.host}`;
      } else {
        defaultSubtitle = (
          <>
            as {defaultIdentity.display_name} &lt;
            <PrivateEmail>{defaultIdentity.email}</PrivateEmail>&gt;
          </>
        );
      }
    }
  }

  return (
    <div ref={ref} className={styles.dropdown} style={{ bottom, left }} role="menu">
      <div className={styles.header}>Commit as…</div>
      <div className={styles.list}>
        {loading && <div className={styles.empty}>Loading…</div>}
        {!loading && identities.length === 0 && (
          <div className={styles.empty}>No identities yet.</div>
        )}
        {!loading && identities.length > 0 && (
          <>
            <button
              type="button"
              className={styles.item}
              onClick={() => {
                onSelectOverride(null);
                onClose();
              }}
            >
              <span className={styles.check}>
                {selectedOverrideId === null && (
                  <Check size={12} strokeWidth={1.8} aria-hidden="true" />
                )}
              </span>
              {workspaceLogo ? (
                <img
                  className={styles.wsLogo}
                  src={workspaceLogo}
                  alt=""
                  draggable={false}
                />
              ) : (
                <span
                  className={styles.wsLetter}
                  style={{ background: workspaceColor || "var(--accent)" }}
                  aria-hidden="true"
                >
                  {wsInitial}
                </span>
              )}
              <span className={styles.text}>
                <span className={styles.name}>{firstRowName}</span>
                <span className={styles.email}>{defaultSubtitle}</span>
              </span>
            </button>
            {identities.map((id) => (
              <button
                key={id.id}
                type="button"
                className={styles.item}
                onClick={() => {
                  onSelectOverride(id.id);
                  onClose();
                }}
              >
                <span className={styles.check}>
                  {selectedOverrideId === id.id && (
                    <Check size={12} strokeWidth={1.8} aria-hidden="true" />
                  )}
                </span>
                <Avatar
                  name={id.display_name}
                  email={id.email}
                  url={id.display_avatar_url}
                  size={24}
                />
                <span className={styles.text}>
                  <span className={styles.name}>{id.display_name}</span>
                  <span className={styles.email}>
                    <PrivateEmail>{id.email}</PrivateEmail>
                  </span>
                </span>
              </button>
            ))}
          </>
        )}
      </div>
      <div className={styles.footer}>
        <button
          type="button"
          className={styles.footerBtn}
          onClick={() => {
            onManage();
            onClose();
          }}
        >
          Manage identities…
        </button>
      </div>
    </div>
  );
}
