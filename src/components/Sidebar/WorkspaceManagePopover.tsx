import { useEffect, useRef, useState } from "react";
import { ImagePlus, Trash2 } from "lucide-react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { api } from "../../api";
import type { Identity, Workspace } from "../../types";
import { downsizeImageDataUrl } from "../../utils/downsizeImage";
import {
  expandBranchTemplate,
  todayStamp,
  userHandle,
  validateBranchTemplate,
} from "../../utils/branchTemplate";
import { ColorPickerPopover } from "../ColorPicker/ColorPickerPopover";
import styles from "./WorkspaceManagePopover.module.css";
import { TextBox } from "../TextBox/TextBox";
import { useEscapeKey } from "../../hooks/useEscapeKey";
import { usePreferences } from "../../contexts/PreferencesContext";
import {
  normalizeWorkspaceFolder,
  validateWorkspaceFolder,
  workspaceFolderPath,
} from "../../utils/workspaceFolder";

const WORKSPACE_COLORS = [
  "#1d9e75",
  "#2c7dc7",
  "#7e57c2",
  "#ba7517",
  "#a32d2d",
  "#5e6b73",
];

function initials(name: string) {
  return (
    name
      .split(/\s+/)
      .filter(Boolean)
      .map((p) => p[0]!.toUpperCase())
      .slice(0, 2)
      .join("") || "?"
  );
}

interface Props {
  workspace: Workspace;
  anchor: DOMRect;
  onClose: () => void;
  onChanged: () => void | Promise<void>;
}

export function WorkspaceManagePopover({ workspace, anchor, onClose, onChanged }: Props) {
  const [name, setName] = useState(workspace.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pickerAnchor, setPickerAnchor] = useState<DOMRect | null>(null);
  // Live preview hex while the user drags the SV box / hue slider. We push
  // the value to the backend through a small debounce so dragging doesn't
  // produce hundreds of audit-log entries / config rewrites.
  const [pickerHex, setPickerHex] = useState<string | null>(null);
  // Local rather than `commitOn="blur"`, because the preview below has to
  // follow every keystroke and because an invalid template must stay on
  // screen next to the error explaining it — a field that reverts the moment
  // it loses focus gives the user nothing to correct.
  const [commitTemplate, setCommitTemplate] = useState(
    workspace.settings.default_commit_template ?? ""
  );
  const [template, setTemplate] = useState(
    workspace.settings.branch_name_template ?? ""
  );
  // Only for resolving {user} in the preview. Showing the literal handle is
  // the point: "will this give me feature/alice/… or feature/alice-w/…" is
  // exactly the question a preview is there to answer.
  const [identities, setIdentities] = useState<Identity[]>([]);
  // Local for the same reason as `template`: an invalid folder stays on
  // screen beside the reason, and the resolved path follows each keystroke.
  const [folder, setFolder] = useState(workspace.folder ?? "");
  const [reposBaseDir, setReposBaseDir] = useState<string | null>(null);
  const { prefs } = usePreferences();
  const ref = useRef<HTMLDivElement | null>(null);
  const customBtnRef = useRef<HTMLButtonElement | null>(null);
  const debounceTimer = useRef<number | null>(null);

  // Escape and outside-click used to share one effect. Escape moved to the
  // hook for its IME guard; the effect below keeps the click half.
  // Not `true`: while the colour picker is open, Escape is its to consume.
  // Two document-level listeners both fire on the same keypress, so an
  // unconditional one here closed the picker *and* the popover behind it —
  // the outside-click handler had always guarded this case (it early-returns
  // on `[data-color-picker-popover]`); Escape never did.
  useEscapeKey(pickerAnchor === null, onClose);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const t = e.target as HTMLElement;
      if (ref.current && ref.current.contains(t)) return;
      if (t.closest("[data-workspace-manage-trigger]")) return;
      // Don't close when the click lands inside the sub-popover.
      if (t.closest("[data-color-picker-popover]")) return;
      onClose();
    };
    document.addEventListener("mousedown", onDown);
    return () => {
      document.removeEventListener("mousedown", onDown);
    };
  }, [onClose]);

  useEffect(() => {
    return () => {
      if (debounceTimer.current !== null) {
        window.clearTimeout(debounceTimer.current);
      }
    };
  }, []);

  const commitName = async () => {
    const trimmed = name.trim();
    if (!trimmed || trimmed === workspace.name) {
      setName(workspace.name);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.renameWorkspace(workspace.id, trimmed);
      await onChanged();
    } catch (e) {
      setError(String(e));
      setName(workspace.name);
    } finally {
      setBusy(false);
    }
  };

  const templateError = validateBranchTemplate(template);
  const defaultIdentity =
    identities.find((i) => i.id === workspace.default_identity_id) ?? null;
  // "my thing" rather than "name": a sample with a space in it is what shows
  // that typed text gets slugified, which is the surprising half.
  const templatePreview =
    template.trim() && !templateError
      ? expandBranchTemplate(template, {
          name: "my thing",
          user: userHandle(defaultIdentity),
          date: todayStamp(),
        })
      : null;

  useEffect(() => {
    api.listIdentities().then(setIdentities).catch(() => setIdentities([]));
  }, []);

  useEffect(() => {
    void api.resolveReposBaseDir(prefs.repos_base_dir).then(setReposBaseDir);
  }, [prefs.repos_base_dir]);

  const folderError = validateWorkspaceFolder(folder);
  const folderPath = workspaceFolderPath(reposBaseDir, folder);

  const commitFolder = async (raw: string) => {
    if (validateWorkspaceFolder(raw)) return; // The error is already on screen.
    const next = normalizeWorkspaceFolder(raw);
    if (next === (workspace.folder ?? "")) return;
    setBusy(true);
    setError(null);
    try {
      await api.setWorkspaceFolder(workspace.id, next || null);
      setFolder(next);
      await onChanged();
    } catch (e) {
      setError(String(e));
      setFolder(workspace.folder ?? "");
    } finally {
      setBusy(false);
    }
  };

  const saveCommitSettings = async (nextTemplate: string, signOff: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await api.setWorkspaceCommitSettings(workspace.id, nextTemplate || null, signOff);
      await onChanged();
    } catch (e) {
      setError(String(e));
      setCommitTemplate(workspace.settings.default_commit_template ?? "");
    } finally {
      setBusy(false);
    }
  };

  const commitBranchTemplate = async (raw: string) => {
    const next = raw.trim();
    if (validateBranchTemplate(next)) return; // The error is already on screen.
    if (next === (workspace.settings.branch_name_template ?? "")) return;
    setBusy(true);
    setError(null);
    try {
      await api.setWorkspaceBranchTemplate(workspace.id, next || null);
      await onChanged();
    } catch (e) {
      setError(String(e));
      setTemplate(workspace.settings.branch_name_template ?? "");
    } finally {
      setBusy(false);
    }
  };

  const handleColor = async (color: string) => {
    if (color === workspace.color) return;
    setBusy(true);
    setError(null);
    try {
      await api.recolorWorkspace(workspace.id, color);
      await onChanged();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  // Live (per-pointermove) updates from the custom picker. Local state
  // updates instantly so the preview avatar tracks the drag; the backend
  // write is debounced so we don't thrash config.json mid-drag.
  const handlePickerChange = (color: string) => {
    setPickerHex(color);
    if (debounceTimer.current !== null) {
      window.clearTimeout(debounceTimer.current);
    }
    debounceTimer.current = window.setTimeout(() => {
      debounceTimer.current = null;
      void handleColor(color);
    }, 180);
  };

  const closePicker = () => {
    if (debounceTimer.current !== null) {
      window.clearTimeout(debounceTimer.current);
      debounceTimer.current = null;
    }
    // Commit any pending hex one more time on close, in case the timer was
    // still pending when the user clicked away.
    if (pickerHex && pickerHex !== workspace.color) {
      void handleColor(pickerHex);
    }
    setPickerHex(null);
    setPickerAnchor(null);
  };

  const handlePickLogo = async () => {
    try {
      const sel = await openDialog({
        multiple: false,
        directory: false,
        title: "Pick a logo image",
        filters: [
          {
            name: "Image",
            extensions: ["png", "jpg", "jpeg", "gif", "webp", "svg", "ico", "bmp"],
          },
        ],
      });
      if (!sel || typeof sel !== "string") return;
      setBusy(true);
      setError(null);
      const dataUrl = await api.readImageAsDataUrl(sel);
      const scaled = await downsizeImageDataUrl(dataUrl);
      await api.setWorkspaceLogo(workspace.id, scaled);
      await onChanged();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleClearLogo = async () => {
    if (!workspace.logo) return;
    setBusy(true);
    setError(null);
    try {
      await api.setWorkspaceLogo(workspace.id, null);
      await onChanged();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  // Position popover under the anchor, clamped on-screen.
  const top = anchor.bottom + 4;
  const left = Math.min(anchor.left, window.innerWidth - 340);
  const displayColor = pickerHex ?? workspace.color;
  const isCustom = !WORKSPACE_COLORS.includes(displayColor);

  return (
    <>
    <div
      ref={ref}
      className={styles.popover}
      style={{ top, left: Math.max(8, left), maxHeight: window.innerHeight - top - 8 }}
      role="dialog"
      aria-label="Workspace settings"
    >
      <div className={styles.preview}>
        <div
          className={styles.previewAvatar}
          style={{ background: displayColor }}
        >
          {workspace.logo ? (
            <img
              src={workspace.logo}
              alt=""
              className={styles.previewLogo}
              draggable={false}
            />
          ) : (
            <span>{initials(name || workspace.name)}</span>
          )}
        </div>
        <div className={styles.previewMeta}>
          <span className={styles.previewName}>{name || workspace.name}</span>
          <span className={styles.previewHint}>Workspace</span>
        </div>
      </div>

      <label className={styles.field}>
        <span className={styles.fieldLabel}>Name</span>
        <TextBox
          className={styles.input}
          value={name}
          onValueChange={setName}
          onBlur={commitName}
          // Not `commitOn="blur"`: the value has a second consumer, the live
          // preview above, which has to follow every keystroke. Enter is
          // taken through the passthrough rather than `onEnter` so it still
          // blurs — the rename commits and the field visibly gives up focus.
          // TextBox has already dropped anything belonging to an IME.
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              (e.target as HTMLInputElement).blur();
            }
          }}
          disabled={busy}
          spellCheck={false}
        />
      </label>

      <div className={styles.field}>
        <span className={styles.fieldLabel}>Colour</span>
        <div className={styles.swatchRow}>
          {WORKSPACE_COLORS.map((c) => (
            <button
              key={c}
              type="button"
              aria-label={`Set color ${c}`}
              onClick={() => handleColor(c)}
              disabled={busy}
              className={`${styles.swatch} ${
                displayColor === c ? styles.swatchActive : ""
              }`}
              style={{ background: c }}
            />
          ))}
          <button
            ref={customBtnRef}
            type="button"
            className={`${styles.customSwatch} ${
              isCustom ? styles.swatchActive : ""
            }`}
            title="Pick a custom colour"
            aria-label="Custom colour"
            aria-haspopup="dialog"
            aria-expanded={pickerAnchor !== null}
            style={{ background: isCustom ? displayColor : undefined }}
            disabled={busy}
            onClick={() => {
              if (pickerAnchor) {
                closePicker();
              } else if (customBtnRef.current) {
                setPickerAnchor(customBtnRef.current.getBoundingClientRect());
              }
            }}
          >
            {!isCustom && <span aria-hidden="true">+</span>}
          </button>
        </div>
      </div>

      <div className={styles.field}>
        <span className={styles.fieldLabel}>Logo</span>
        <div className={styles.logoRow}>
          <button
            type="button"
            className={styles.logoBtn}
            onClick={handlePickLogo}
            disabled={busy}
          >
            <ImagePlus size={12} strokeWidth={1.8} aria-hidden="true" />
            <span>{workspace.logo ? "Replace…" : "Choose image…"}</span>
          </button>
          {workspace.logo && (
            <button
              type="button"
              className={`${styles.logoBtn} ${styles.logoBtnDanger}`}
              onClick={handleClearLogo}
              disabled={busy}
            >
              <Trash2 size={12} strokeWidth={1.8} aria-hidden="true" />
              <span>Clear</span>
            </button>
          )}
        </div>
        <p className={styles.hint}>
          Transparent pixels keep the workspace colour as the background.
          PNG / SVG up to ~1&nbsp;MB.
        </p>
      </div>

      <div className={styles.field}>
        <span className={styles.fieldLabel}>Branch names</span>
        <TextBox
          className={styles.input}
          value={template}
          onValueChange={setTemplate}
          onBlur={() => void commitBranchTemplate(template)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              (e.target as HTMLInputElement).blur();
            }
          }}
          placeholder="e.g. feature/{user}/{name}  ·  blank = as typed"
          spellCheck={false}
          disabled={busy}
        />
        {templateError ? (
          <p className={styles.fieldError}>{templateError}</p>
        ) : (
          <p className={styles.hint}>
            {templatePreview ? (
              <>
                New branches here become <code>{templatePreview}</code>.
              </>
            ) : (
              <>
                Shapes every branch created in this workspace.{" "}
                <code>{"{name}"}</code> is what you type;{" "}
                <code>{"{user}"}</code> and <code>{"{date}"}</code> fill
                themselves in.
              </>
            )}
          </p>
        )}
      </div>

      <div className={styles.field}>
        <span className={styles.fieldLabel}>Commit message template</span>
        <textarea
          className={styles.input}
          rows={3}
          value={commitTemplate}
          onChange={(e) => setCommitTemplate(e.target.value)}
          onBlur={() => {
            if (commitTemplate !== (workspace.settings.default_commit_template ?? "")) {
              void saveCommitSettings(commitTemplate, !!workspace.settings.sign_off);
            }
          }}
          placeholder="Blank = git's commit.template, if set"
          spellCheck
          disabled={busy}
        />
        <p className={styles.hint}>
          Fills an empty commit form. The first line is the summary.
        </p>
        <label className={styles.hint}>
          <input
            type="checkbox"
            checked={!!workspace.settings.sign_off}
            disabled={busy}
            onChange={(e) => void saveCommitSettings(commitTemplate, e.target.checked)}
          />{" "}
          Sign off commits (adds a <code>Signed-off-by</code> trailer)
        </label>
      </div>

      <div className={styles.field}>
        <span className={styles.fieldLabel}>Folder</span>
        <TextBox
          className={styles.input}
          value={folder}
          onValueChange={setFolder}
          onBlur={() => void commitFolder(folder)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              (e.target as HTMLInputElement).blur();
            }
          }}
          placeholder="e.g. Day job  ·  blank = no folder"
          spellCheck={false}
          disabled={busy}
        />
        {folderError ? (
          <p className={styles.fieldError}>{folderError}</p>
        ) : (
          <p className={styles.hint}>
            {folderPath ? (
              <>
                New clones go to <code>{folderPath}</code>. Existing
                repositories stay put — move them from their right-click menu.
              </>
            ) : (
              <>Where this workspace's repositories live on disk, inside the repositories folder.</>
            )}
          </p>
        )}
      </div>

      {error && <div className={styles.error}>{error}</div>}
    </div>
    {pickerAnchor && (
      <ColorPickerPopover
        value={displayColor}
        anchor={pickerAnchor}
        presets={WORKSPACE_COLORS}
        onChange={handlePickerChange}
        onClose={closePicker}
      />
    )}
    </>
  );
}
