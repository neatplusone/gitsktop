import { useState } from "react";
import { useUI } from "../../contexts/UIContext";
import type { AccountSignInMethod } from "../../contexts/UIContext";
import { normalizeHost } from "../../lib/host";
import type { ProviderKind } from "../../types";
import styles from "./AddAccountPane.module.css";

interface CloudTile {
  host: string;
  displayName: string;
  kind: ProviderKind;
  oauthSupported: boolean;
  userPassSupported: boolean;
}

interface SelfHostedTile {
  /** Kind the tile defaults to when prompting for a host. */
  kind: ProviderKind;
  displayName: string;
  description: string;
  oauthSupported: boolean;
  userPassSupported: boolean;
}

const CLOUD: CloudTile[] = [
  {
    host: "github.com",
    displayName: "GitHub",
    kind: "github",
    oauthSupported: true,
    userPassSupported: false,
  },
  {
    host: "gitlab.com",
    displayName: "GitLab",
    kind: "gitlab",
    oauthSupported: true,
    userPassSupported: false,
  },
  {
    host: "codeberg.org",
    displayName: "Codeberg",
    kind: "forgejo",
    oauthSupported: true,
    userPassSupported: false,
  },
];

const SELF_HOSTED: SelfHostedTile[] = [
  {
    kind: "github",
    displayName: "GitHub Enterprise",
    description: "Self-hosted GitHub (requires BYO OAuth)",
    oauthSupported: true,
    userPassSupported: false,
  },
  {
    kind: "gitlab",
    displayName: "GitLab (self-hosted)",
    description: "Your own GitLab instance",
    oauthSupported: true,
    userPassSupported: false,
  },
  {
    kind: "forgejo",
    displayName: "Forgejo / Gitea",
    description: "Self-hosted Forgejo or Gitea",
    oauthSupported: true,
    userPassSupported: true,
  },
];

interface ActivePopover {
  /** Either a baked-in cloud host or a freshly-typed self-hosted one. */
  host: string;
  kind: ProviderKind;
  /** Whether the host came pre-filled (Cloud tile) or the user just typed it
   *  (Self-hosted tile). Self-hosted shows the host input + Continue first. */
  needsHostInput: boolean;
  hostInput: string;
  /** Built-in OAuth client ID may be missing for the kind; the popover still
   *  shows the OAuth option but warns. */
  oauthSupported: boolean;
  userPassSupported: boolean;
}

interface Props {
  /** Called when the user opens the BYO override editor — the parent can
   *  flip to the Advanced sub-tab and scroll the override into view. */
  onOpenByoEditor?: (host: string, kind: ProviderKind) => void;
}

export function AddAccountPane({ onOpenByoEditor }: Props) {
  const { openAccountSignIn } = useUI();
  const [popover, setPopover] = useState<ActivePopover | null>(null);

  const openCloud = (t: CloudTile) => {
    setPopover({
      host: t.host,
      kind: t.kind,
      needsHostInput: false,
      hostInput: t.host,
      oauthSupported: t.oauthSupported,
      userPassSupported: t.userPassSupported,
    });
  };

  const openSelfHosted = (t: SelfHostedTile) => {
    setPopover({
      host: "",
      kind: t.kind,
      needsHostInput: true,
      hostInput: "",
      oauthSupported: t.oauthSupported,
      userPassSupported: t.userPassSupported,
    });
  };

  const closePopover = () => setPopover(null);

  const handleSignIn = (method: AccountSignInMethod) => {
    if (!popover) return;
    const host = popover.needsHostInput
      ? normalizeHost(popover.hostInput)
      : popover.host;
    if (!host) {
      // Leave the popover open — input will show its own validation hint.
      return;
    }
    openAccountSignIn({
      providerHost: host,
      providerKind: popover.kind,
      method,
    });
    closePopover();
  };

  const handleByo = () => {
    if (!popover) return;
    const host = popover.needsHostInput
      ? normalizeHost(popover.hostInput)
      : popover.host;
    if (!host) return;
    onOpenByoEditor?.(host, popover.kind);
    closePopover();
  };

  const renderPopoverActions = () => {
    if (!popover) return null;
    const canProceed = popover.needsHostInput
      ? !!normalizeHost(popover.hostInput)
      : true;
    return (
      <div className={styles.popoverActions}>
        {popover.needsHostInput && (
          <div className={styles.popoverHostRow}>
            <input
              type="text"
              className={styles.popoverInput}
              value={popover.hostInput}
              onChange={(e) =>
                setPopover({ ...popover, hostInput: e.target.value })
              }
              placeholder="git.example.com"
              spellCheck={false}
              autoFocus
            />
          </div>
        )}
        {popover.oauthSupported && (
          <button
            type="button"
            className={`${styles.popoverItem} ${styles.popoverItemPrimary}`}
            onClick={() => handleSignIn("oauth")}
            disabled={!canProceed}
          >
            Sign in with browser (OAuth)
          </button>
        )}
        <button
          type="button"
          className={styles.popoverItem}
          onClick={() => handleSignIn("pat")}
          disabled={!canProceed}
        >
          Sign in with a Personal Access Token
        </button>
        {popover.userPassSupported && (
          <button
            type="button"
            className={styles.popoverItem}
            onClick={() => handleSignIn("userpass")}
            disabled={!canProceed}
          >
            Sign in with email + password
          </button>
        )}
        <div className={styles.popoverDivider} />
        <button
          type="button"
          className={styles.popoverItem}
          onClick={handleByo}
          disabled={!canProceed}
          title="Paste your own OAuth app client ID + (optional) secret"
        >
          Use my own OAuth app credentials…
        </button>
      </div>
    );
  };

  return (
    <div className={styles.wrap}>
      <section className={styles.section}>
        <div className={styles.sectionHead}>
          <div className={styles.sectionTitle}>Cloud</div>
          <div className={styles.sectionHint}>
            Built-in OAuth apps; just click a tile.
          </div>
        </div>
        <div className={styles.tiles}>
          {CLOUD.map((t) => (
            <button
              key={t.host}
              type="button"
              className={`${styles.tile} ${
                popover?.host === t.host && !popover.needsHostInput
                  ? styles.tileActive
                  : ""
              }`}
              onClick={() => openCloud(t)}
            >
              <div className={styles.tileName}>{t.displayName}</div>
              <div className={styles.tileSub}>{t.host}</div>
            </button>
          ))}
        </div>
      </section>

      <section className={styles.section}>
        <div className={styles.sectionHead}>
          <div className={styles.sectionTitle}>Self-hosted</div>
          <div className={styles.sectionHint}>
            Your own GitHub Enterprise / GitLab / Forgejo instance.
          </div>
        </div>
        <div className={styles.tiles}>
          {SELF_HOSTED.map((t) => (
            <button
              key={t.kind + t.displayName}
              type="button"
              className={`${styles.tile} ${
                popover?.kind === t.kind && popover?.needsHostInput
                  ? styles.tileActive
                  : ""
              }`}
              onClick={() => openSelfHosted(t)}
            >
              <div className={styles.tileName}>{t.displayName}</div>
              <div className={styles.tileSub}>{t.description}</div>
            </button>
          ))}
        </div>
      </section>

      {popover && (
        <div className={styles.popoverWrap}>
          <div className={styles.popoverHead}>
            {popover.needsHostInput
              ? `Enter your ${popover.kind === "github" ? "GitHub Enterprise" : popover.kind === "gitlab" ? "GitLab" : "Forgejo / Gitea"} host`
              : `Sign in to ${popover.host}`}
            <button
              type="button"
              className={styles.popoverClose}
              onClick={closePopover}
              aria-label="Close"
            >
              ✕
            </button>
          </div>
          {renderPopoverActions()}
        </div>
      )}
    </div>
  );
}
