import { oauthAppLabel } from "../../utils/oauthApp";
import { useEffect, useMemo, useState } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { ChevronDown, MoreVertical } from "lucide-react";
import { api, appErrorMessage } from "../../api";
import { useUI } from "../../contexts/UIContext";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import { useToast } from "../../contexts/ToastContext";
import type {
  AuthMethod,
  GpgSecretKey,
  Identity,
  ProviderEmail,
  SigningFormat,
  SshSigningKey,
  WorkspaceRepo,
} from "../../types";
import { Avatar } from "../Avatar/Avatar";
import { ContextMenu } from "../ContextMenu/ContextMenu";
import type { ContextMenuItem } from "../ContextMenu/ContextMenu";
import { EmailPickerDropdown } from "../AccountSignInModal/EmailPickerDropdown";
import { PrivateEmail } from "../PrivateEmail/PrivateEmail";
import styles from "./IdentitiesModal.module.css";
import { TextBox } from "../TextBox/TextBox";

function basename(p: string) {
  const norm = p.replace(/[\\/]+$/, "");
  const idx = Math.max(norm.lastIndexOf("/"), norm.lastIndexOf("\\"));
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

// Shared state shape for the auth + signing fields. Used by both the
// "Add identity" form (new identity) and the per-row editor (existing
// identity). The save path differs (createIdentity vs setIdentityAuth +
// setIdentitySigning), but the inputs are identical.
type LocalAuthKind = "none" | "ssh_key";
type LocalSignKind = "none" | "openpgp" | "ssh";

interface AuthSignDraft {
  authKind: LocalAuthKind;
  publicKeyPath: string;
  privateKeyPath: string;
  signKind: LocalSignKind;
  signingKey: string;
  signCommits: boolean;
}

function draftFromIdentity(id: Identity | null): AuthSignDraft {
  if (!id) {
    return {
      authKind: "none",
      publicKeyPath: "",
      privateKeyPath: "",
      signKind: "none",
      signingKey: "",
      signCommits: false,
    };
  }
  const auth = id.auth;
  const authKind: LocalAuthKind = auth.kind === "ssh_key" ? "ssh_key" : "none";
  // Token/UserPass identities don't surface their auth here (the Accounts tab
  // manages them), so we don't carry their fields into the draft.
  const signKind: LocalSignKind = id.sign_commits && id.signing_key
    ? id.signing_format === "ssh"
      ? "ssh"
      : "openpgp"
    : "none";
  return {
    authKind,
    publicKeyPath: auth.kind === "ssh_key" ? auth.public_key_path : "",
    privateKeyPath: auth.kind === "ssh_key" ? auth.private_key_path : "",
    signKind,
    signingKey: id.signing_key ?? "",
    signCommits: id.sign_commits,
  };
}

function draftToAuthMethod(draft: AuthSignDraft): AuthMethod {
  if (draft.authKind === "ssh_key") {
    return {
      kind: "ssh_key",
      public_key_path: draft.publicKeyPath,
      private_key_path: draft.privateKeyPath,
      passphrase_keychain_key: null,
    };
  }
  return { kind: "none" };
}

function draftToSigningFormat(draft: AuthSignDraft): SigningFormat {
  if (draft.signKind === "ssh") return "ssh";
  return "openpgp";
}

function validateDraft(draft: AuthSignDraft): string | null {
  if (draft.authKind === "ssh_key") {
    if (!draft.publicKeyPath.trim()) {
      return "Pick the public key (.pub file)";
    }
    if (!draft.privateKeyPath.trim()) {
      return "Pick the private key file";
    }
  }
  if (draft.signKind !== "none" && draft.signCommits && !draft.signingKey.trim()) {
    return "Pick a signing key or turn off 'Sign commits by default'";
  }
  return null;
}

/// Self-contained identity management surface: lists identities, owns the
/// add/edit/delete + workspace-default/repo-override handlers, and renders the
/// `IdentitiesPane`. Used both inside the standalone Accounts & Identities
/// modal (its Identities tab) and as the Identities tab in File → Options, so
/// the two surfaces stay in lockstep. Pulls workspace context itself; reloads
/// the identity list on mount.
export function IdentitiesManager() {
  const { activeWorkspace, activeRepoPath, refresh } = useWorkspaces();
  const { showError } = useToast();
  const [identities, setIdentities] = useState<Identity[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [newName, setNewName] = useState("");
  const [newEmail, setNewEmail] = useState("");
  const [alsoGlobal, setAlsoGlobal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [newDraft, setNewDraft] = useState<AuthSignDraft>(draftFromIdentity(null));

  const activeRepo = useMemo(
    () =>
      activeWorkspace?.repositories.find((r) => r.path === activeRepoPath) ?? null,
    [activeWorkspace, activeRepoPath]
  );

  const reload = async () => {
    setLoading(true);
    try {
      const list = await api.listIdentities();
      setIdentities(list);
      setError(null);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    reload();
  }, []);

  // Reload when the sign-in modal closes — a re-sign-in just refreshed a dead
  // grant, so the `needs_reauth` badge should clear.
  const { accountSignIn } = useUI();
  const [signInWasOpen, setSignInWasOpen] = useState(false);
  useEffect(() => {
    if (accountSignIn !== null) {
      setSignInWasOpen(true);
      return;
    }
    if (signInWasOpen) {
      setSignInWasOpen(false);
      reload();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountSignIn, signInWasOpen]);

  const handleCreate = async () => {
    const name = newName.trim();
    const email = newEmail.trim();
    if (!name || !email) return;
    const validation = validateDraft(newDraft);
    if (validation) {
      showError(validation);
      return;
    }
    setBusy(true);
    try {
      const created = await api.createIdentity(name, email, draftToAuthMethod(newDraft));
      if (newDraft.signKind !== "none" && newDraft.signingKey.trim()) {
        await api.setIdentitySigning(
          created.id,
          newDraft.signingKey.trim(),
          newDraft.signCommits,
          draftToSigningFormat(newDraft)
        );
      }
      if (alsoGlobal) {
        try {
          await api.setGlobalGitConfig(name, email);
        } catch (e) {
          showError(`Identity created, but setting global git config failed: ${appErrorMessage(e)}`);
        }
      }
      setNewName("");
      setNewEmail("");
      setAlsoGlobal(false);
      setNewDraft(draftFromIdentity(null));
      await reload();
    } catch (e) {
      showError(appErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (id: Identity) => {
    const ok = window.confirm(
      `Delete identity "${id.display_name} <${id.email}>"? Any workspace using it as default will be cleared.`
    );
    if (!ok) return;
    setBusy(true);
    try {
      await api.deleteIdentity(id.id);
      await reload();
      await refresh();
    } catch (e) {
      showError(appErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const handleSetDefault = async (identityId: string | null) => {
    if (!activeWorkspace) return;
    setBusy(true);
    try {
      await api.setWorkspaceDefaultIdentity(activeWorkspace.id, identityId);
      await refresh();
    } catch (e) {
      showError(appErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const handleSetRepoOverride = async (identityId: string | null) => {
    if (!activeWorkspace || !activeRepoPath) return;
    setBusy(true);
    try {
      await api.setRepoIdentityOverride(
        activeWorkspace.id,
        activeRepoPath,
        identityId
      );
      await refresh();
    } catch (e) {
      showError(appErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const handleSetAsGlobal = async (id: Identity) => {
    const ok = window.confirm(
      `Set system-wide git global config to "${id.display_name} <${id.email}>"? This overwrites ~/.gitconfig user.name and user.email, which affects every git client on this machine, not just Gitsktop.`
    );
    if (!ok) return;
    setBusy(true);
    try {
      await api.setGlobalGitConfig(id.display_name, id.email);
    } catch (e) {
      showError(`Setting global git config failed: ${appErrorMessage(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleImportFromGitConfig = async () => {
    setBusy(true);
    try {
      const u = await api.getGlobalGitUser();
      if (!u.name && !u.email) {
        showError(
          "No global git config user found. Run `git config --global user.name '…'` and `git config --global user.email '…'` in a terminal first."
        );
        return;
      }
      if (u.name) setNewName(u.name);
      if (u.email) setNewEmail(u.email);
    } catch (e) {
      showError(appErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  // Save an edit to an existing identity: name + email always (update_identity),
  // plus auth/signing for the non-account identities that surface those fields.
  // References key on the UUID, so renaming never breaks workspace defaults or
  // overrides. Refreshes workspaces so avatars / identity labels update in place.
  const handleSaveEdit = async (
    id: Identity,
    name: string,
    email: string,
    draft: AuthSignDraft
  ) => {
    const trimmedName = name.trim();
    const trimmedEmail = email.trim();
    if (!trimmedName || !trimmedEmail) {
      showError("Display name and email are required");
      return;
    }
    const validation = validateDraft(draft);
    if (validation) {
      showError(validation);
      return;
    }
    setBusy(true);
    try {
      await api.updateIdentity(id.id, trimmedName, trimmedEmail);
      // Only touch auth for None/SshKey identities — Token/UserPass auth is
      // managed by the Accounts pane, never overwritten from here.
      if (id.auth.kind === "none" || id.auth.kind === "ssh_key") {
        await api.setIdentityAuth(id.id, draftToAuthMethod(draft));
      }
      const sk =
        draft.signKind === "none" ? null : draft.signingKey.trim() || null;
      await api.setIdentitySigning(
        id.id,
        sk,
        draft.signCommits && sk !== null,
        draftToSigningFormat(draft)
      );
      await reload();
      await refresh();
    } catch (e) {
      showError(appErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  if (loading) return <div className={styles.empty}>Loading…</div>;
  if (error) {
    return (
      <div className={styles.empty} style={{ color: "var(--danger)" }}>
        {error}
      </div>
    );
  }

  return (
    <IdentitiesPane
      identities={identities}
      activeWorkspace={activeWorkspace}
      activeRepoPath={activeRepoPath}
      activeRepo={activeRepo}
      busy={busy}
      newName={newName}
      newEmail={newEmail}
      alsoGlobal={alsoGlobal}
      newDraft={newDraft}
      setNewName={setNewName}
      setNewEmail={setNewEmail}
      setAlsoGlobal={setAlsoGlobal}
      setNewDraft={setNewDraft}
      onCreate={handleCreate}
      onDelete={handleDelete}
      onSetDefault={handleSetDefault}
      onSetRepoOverride={handleSetRepoOverride}
      onSetAsGlobal={handleSetAsGlobal}
      onImportFromGitConfig={handleImportFromGitConfig}
      onSaveEdit={handleSaveEdit}
    />
  );
}

interface IdentitiesPaneProps {
  identities: Identity[];
  activeWorkspace: ReturnType<typeof useWorkspaces>["activeWorkspace"];
  activeRepoPath: string | null;
  activeRepo: WorkspaceRepo | null;
  busy: boolean;
  newName: string;
  newEmail: string;
  alsoGlobal: boolean;
  newDraft: AuthSignDraft;
  setNewName: (v: string) => void;
  setNewEmail: (v: string) => void;
  setAlsoGlobal: (v: boolean) => void;
  setNewDraft: (v: AuthSignDraft) => void;
  onCreate: () => void;
  onDelete: (id: Identity) => void;
  onSetDefault: (identityId: string | null) => void;
  onSetRepoOverride: (identityId: string | null) => void;
  onSetAsGlobal: (id: Identity) => void;
  onImportFromGitConfig: () => void;
  onSaveEdit: (
    id: Identity,
    name: string,
    email: string,
    draft: AuthSignDraft
  ) => Promise<void>;
}

function IdentitiesPane({
  identities,
  activeWorkspace,
  activeRepoPath,
  activeRepo,
  busy,
  newName,
  newEmail,
  alsoGlobal,
  newDraft,
  setNewName,
  setNewEmail,
  setAlsoGlobal,
  setNewDraft,
  onCreate,
  onDelete,
  onSetDefault,
  onSetRepoOverride,
  onSetAsGlobal,
  onImportFromGitConfig,
  onSaveEdit,
}: IdentitiesPaneProps) {
  const { openAccountSignIn } = useUI();
  const [rowMenu, setRowMenu] = useState<{
    identityId: string;
    x: number;
    y: number;
  } | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  const [editEmail, setEditEmail] = useState("");
  const [editDraft, setEditDraft] = useState<AuthSignDraft>(draftFromIdentity(null));

  const beginEdit = (id: Identity) => {
    setEditName(id.display_name);
    setEditEmail(id.email);
    setEditDraft(draftFromIdentity(id));
    setEditingId(id.id);
  };

  return (
    <>
      {identities.length === 0 && (
        <div className={styles.empty}>
          No identities yet. Add one below — name + email is enough to start
          committing with that author. Sign in to a forge from the Accounts
          tab to also push without retyping a token.
        </div>
      )}
      {identities.map((id) => {
        const isWsDefault = activeWorkspace?.default_identity_id === id.id;
        const isRepoOverride = activeRepo?.identity_override_id === id.id;
        const isAccount = id.auth.kind === "token";
        const isSshKey = id.auth.kind === "ssh_key";
        // Which forge a sign-in belongs to. Without it, two accounts under one
        // name and email, and a name-and-email identity beside them, are three
        // identical rows.
        const accountHost =
          id.auth.kind === "token" || id.auth.kind === "user_pass"
            ? id.auth.host || null
            : null;
        const editing = editingId === id.id;
        // The OAuth re-sign-in target when this account's grant is dead.
        const reauth =
          id.needs_reauth &&
          id.auth.kind === "token" &&
          id.auth.host &&
          id.auth.provider_kind
            ? {
                host: id.auth.host,
                kind: id.auth.provider_kind,
                displayName: id.display_name,
                email: id.email,
              }
            : null;
        return (
          <div key={id.id}>
            <div className={styles.row}>
              <Avatar
                name={id.display_name}
                email={id.email}
                size={32}
                url={isAccount ? id.display_avatar_url : null}
              />
              <div className={styles.info}>
                <div className={styles.name}>{id.display_name}</div>
                <div className={styles.email}>
                  <PrivateEmail>{id.email}</PrivateEmail>
                </div>
                <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                  {(id.auth.kind === "token" || id.auth.kind === "user_pass") && (
                    <span className={styles.identityPill}>
                      Account{accountHost ? ` · ${accountHost}` : ""}
                    </span>
                  )}
                  {id.auth.kind === "none" && (
                    <span
                      className={styles.identityPill}
                      title="A name and email for commits. Pushing and fetching use the account you signed in with for the remote's host."
                    >
                      No account
                    </span>
                  )}
                  {id.auth.kind === "token" && id.auth.issuer === "oauth_pkce" && (
                    <span
                      className={styles.identityPill}
                      title="Organizations approve OAuth apps one at a time."
                    >
                      via{" "}
                      {id.auth.oauth_client_id
                        ? oauthAppLabel(id.auth.oauth_client_id)
                        : id.auth.oauth_app_foreign
                          ? "another app, not Gitsktop's"
                          : "an unknown app"}
                    </span>
                  )}
                  {reauth && (
                    <button
                      type="button"
                      className={styles.badge}
                      style={{
                        background: "var(--warn-bg)",
                        color: "var(--warn)",
                        borderColor: "var(--warn)",
                        cursor: "pointer",
                      }}
                      title={`Your ${reauth.host} session expired — sign in again to push or publish`}
                      onClick={() =>
                        openAccountSignIn({
                          providerHost: reauth.host,
                          providerKind: reauth.kind,
                          method: "oauth",
                          reauth: {
                            displayName: reauth.displayName,
                            email: reauth.email,
                          },
                        })
                      }
                    >
                      ⚠ Session expired — Re-sign-in
                    </button>
                  )}
                  {isSshKey && (
                    <span className={styles.identityPill}>SSH key</span>
                  )}
                  {id.sign_commits && id.signing_key && (
                    <span
                      className={styles.identityPill}
                      title={`Signs commits via ${id.signing_format.toUpperCase()} (${id.signing_key})`}
                    >
                      🔒 signs
                    </span>
                  )}
                  {isWsDefault && (
                    <span className={styles.badge}>✓ workspace default</span>
                  )}
                  {isRepoOverride && (
                    <span
                      className={styles.badge}
                      style={{
                        background: "var(--warn-bg)",
                        color: "var(--warn)",
                        borderColor: "var(--warn)",
                      }}
                    >
                      ✓ override for {basename(activeRepoPath ?? "")}
                    </span>
                  )}
                </div>
              </div>
              <div className={styles.actions}>
                {activeWorkspace && !isWsDefault && (
                  <button
                    type="button"
                    className={`${styles.actionBtn} ${styles.actionBtnPrimary}`}
                    disabled={busy}
                    onClick={() => onSetDefault(id.id)}
                    title={`Set as default for workspace "${activeWorkspace.name}"`}
                  >
                    Set ws default
                  </button>
                )}
                <button
                  type="button"
                  className={styles.kebabBtn}
                  disabled={busy}
                  aria-label="More actions"
                  title="More actions"
                  onClick={(e) => {
                    const r = e.currentTarget.getBoundingClientRect();
                    setRowMenu({
                      identityId: id.id,
                      x: r.right,
                      y: r.bottom + 4,
                    });
                  }}
                >
                  <MoreVertical size={16} />
                </button>
              </div>
            </div>
            {editing && (
              <IdentityEditor
                identity={id}
                name={editName}
                email={editEmail}
                setName={setEditName}
                setEmail={setEditEmail}
                draft={editDraft}
                setDraft={setEditDraft}
                busy={busy}
                allowAuthEdit={
                  // Don't let users overwrite a Token/UserPass auth from here —
                  // it's managed by the Accounts pane. The signing section
                  // stays editable regardless.
                  id.auth.kind === "none" || id.auth.kind === "ssh_key"
                }
                onCancel={() => setEditingId(null)}
                onSave={async () => {
                  await onSaveEdit(id, editName, editEmail, editDraft);
                  setEditingId(null);
                }}
              />
            )}
          </div>
        );
      })}

      {rowMenu &&
        (() => {
          const id = identities.find((i) => i.id === rowMenu.identityId);
          if (!id) return null;
          const isWsDefault = activeWorkspace?.default_identity_id === id.id;
          const isRepoOverride = activeRepo?.identity_override_id === id.id;
          const items: ContextMenuItem[] = [];
          items.push({
            label: "Edit identity…",
            onClick: () => beginEdit(id),
          });
          items.push({ separator: true });
          if (activeWorkspace) {
            items.push({
              label: isWsDefault
                ? `Clear workspace default ("${activeWorkspace.name}")`
                : `Set as workspace default ("${activeWorkspace.name}")`,
              onClick: () => onSetDefault(isWsDefault ? null : id.id),
            });
          }
          if (activeWorkspace && activeRepoPath) {
            items.push({
              label: isRepoOverride
                ? `Clear repo override (${basename(activeRepoPath)})`
                : `Use only for ${basename(activeRepoPath)}`,
              onClick: () => onSetRepoOverride(isRepoOverride ? null : id.id),
            });
          }
          if (items.length > 0) items.push({ separator: true });
          items.push({
            label: "Set as global git config…",
            onClick: () => onSetAsGlobal(id),
          });
          items.push({ separator: true });
          items.push({
            label: "Delete identity…",
            danger: true,
            onClick: () => onDelete(id),
          });
          return (
            <ContextMenu
              x={rowMenu.x}
              y={rowMenu.y}
              items={items}
              onClose={() => setRowMenu(null)}
            />
          );
        })()}
      <form
        className={styles.createForm}
        onSubmit={(e) => {
          e.preventDefault();
          onCreate();
        }}
      >
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
          }}
        >
          <h3 className={styles.formTitle}>Add identity</h3>
          <button
            type="button"
            className={styles.actionBtn}
            disabled={busy}
            onClick={onImportFromGitConfig}
            title="Read your global git config user.name + user.email"
          >
            Import from <code>git config</code>
          </button>
        </div>
        <div className={styles.formRow}>
          <label className={styles.formLabel} htmlFor="id-name">
            Display name
          </label>
          <TextBox
            id="id-name"
            className={styles.formInput}
            value={newName}
            onValueChange={setNewName}
            placeholder="e.g. Jane Doe"
            spellCheck={false}
            disabled={busy}
          />
        </div>
        <div className={styles.formRow}>
          <label className={styles.formLabel} htmlFor="id-email">
            Email
          </label>
          <TextBox
            id="id-email"
            className={styles.formInput}
            value={newEmail}
            onValueChange={setNewEmail}
            placeholder="e.g. jane@startup.io"
            spellCheck={false}
            disabled={busy}
            type="email"
          />
        </div>
        <AuthSigningFields
          draft={newDraft}
          setDraft={setNewDraft}
          busy={busy}
          allowAuthEdit
        />
        <div className={styles.formRow}>
          <span className={styles.formLabel}></span>
          <label
            style={{
              fontSize: 11,
              color: "var(--text-muted)",
              display: "flex",
              alignItems: "center",
              gap: 6,
              cursor: "pointer",
            }}
          >
            <input
              type="checkbox"
              checked={alsoGlobal}
              onChange={(e) => setAlsoGlobal(e.target.checked)}
              disabled={busy}
            />
            Also set as global git config (so terminal git uses this too)
          </label>
        </div>
        <div className={styles.formButtons}>
          <button
            type="submit"
            className={`${styles.btn} ${styles.btnPrimary}`}
            disabled={busy || !newName.trim() || !newEmail.trim()}
          >
            Add identity
          </button>
        </div>
      </form>
    </>
  );
}

interface AuthSigningFieldsProps {
  draft: AuthSignDraft;
  setDraft: (v: AuthSignDraft) => void;
  busy: boolean;
  allowAuthEdit: boolean;
}

/// Shared auth + signing form fields. Pure inputs — the parent owns the
/// draft state. Re-used by the create form (new identity) and the inline
/// editor (existing identity). When `allowAuthEdit` is false (Token /
/// UserPass identity, which is managed via the Accounts pane), only the
/// signing section renders.
function AuthSigningFields({
  draft,
  setDraft,
  busy,
  allowAuthEdit,
}: AuthSigningFieldsProps) {
  const [gpgKeys, setGpgKeys] = useState<GpgSecretKey[]>([]);
  const [sshKeys, setSshKeys] = useState<SshSigningKey[]>([]);
  const [keysLoaded, setKeysLoaded] = useState(false);

  // Lazy-load available signing keys when the user picks a signing format.
  useEffect(() => {
    if (keysLoaded) return;
    if (draft.signKind === "none") return;
    let cancelled = false;
    (async () => {
      try {
        const [gpg, ssh] = await Promise.all([
          api.listGpgSecretKeys(),
          api.listSshSigningKeys(),
        ]);
        if (!cancelled) {
          setGpgKeys(gpg);
          setSshKeys(ssh);
          setKeysLoaded(true);
        }
      } catch (e) {
        if (!cancelled) {
          console.error("[identities] list signing keys failed", e);
          setKeysLoaded(true);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [draft.signKind, keysLoaded]);

  const pickPublicKey = async () => {
    const picked = await openDialog({
      directory: false,
      multiple: false,
      defaultPath: draft.publicKeyPath || undefined,
      filters: [
        { name: "SSH public key", extensions: ["pub"] },
        { name: "All files", extensions: ["*"] },
      ],
    });
    if (typeof picked === "string") {
      setDraft({ ...draft, publicKeyPath: picked });
    }
  };

  const pickPrivateKey = async () => {
    const picked = await openDialog({
      directory: false,
      multiple: false,
      defaultPath: draft.privateKeyPath || undefined,
    });
    if (typeof picked === "string") {
      setDraft({ ...draft, privateKeyPath: picked });
    }
  };

  return (
    <>
      {allowAuthEdit && (
        <div className={styles.formRow}>
          <span className={styles.formLabel}>Auth method</span>
          <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
            <label
              style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 12 }}
            >
              <input
                type="radio"
                name="auth-kind"
                checked={draft.authKind === "none"}
                onChange={() => setDraft({ ...draft, authKind: "none" })}
                disabled={busy}
              />
              None
            </label>
            <label
              style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 12 }}
            >
              <input
                type="radio"
                name="auth-kind"
                checked={draft.authKind === "ssh_key"}
                onChange={() => setDraft({ ...draft, authKind: "ssh_key" })}
                disabled={busy}
              />
              SSH key
            </label>
          </div>
        </div>
      )}
      {allowAuthEdit && draft.authKind === "ssh_key" && (
        <>
          <div className={styles.formRow}>
            <span className={styles.formLabel}>Public key</span>
            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <TextBox
                className={styles.formInput}
                value={draft.publicKeyPath}
                onValueChange={(v) => setDraft({ ...draft, publicKeyPath: v })}
                placeholder="~/.ssh/id_ed25519.pub"
                spellCheck={false}
                disabled={busy}
                style={{ flex: 1 }}
              />
              <button
                type="button"
                className={styles.actionBtn}
                disabled={busy}
                onClick={pickPublicKey}
              >
                Choose…
              </button>
            </div>
          </div>
          <div className={styles.formRow}>
            <span className={styles.formLabel}>Private key</span>
            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <TextBox
                className={styles.formInput}
                value={draft.privateKeyPath}
                onValueChange={(v) => setDraft({ ...draft, privateKeyPath: v })}
                placeholder="~/.ssh/id_ed25519"
                spellCheck={false}
                disabled={busy}
                style={{ flex: 1 }}
              />
              <button
                type="button"
                className={styles.actionBtn}
                disabled={busy}
                onClick={pickPrivateKey}
              >
                Choose…
              </button>
            </div>
          </div>
          <div className={styles.formRow}>
            <span className={styles.formLabel}></span>
            <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
              Passphrase-protected keys aren’t supported yet — use a
              passphrase-less key or one already loaded into ssh-agent.
            </span>
          </div>
        </>
      )}
      <div className={styles.formRow}>
        <span className={styles.formLabel}>Sign commits</span>
        <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
          <label
            style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 12 }}
          >
            <input
              type="radio"
              name="sign-kind"
              checked={draft.signKind === "none"}
              onChange={() =>
                setDraft({
                  ...draft,
                  signKind: "none",
                  signCommits: false,
                  signingKey: "",
                })
              }
              disabled={busy}
            />
            None
          </label>
          <label
            style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 12 }}
          >
            <input
              type="radio"
              name="sign-kind"
              checked={draft.signKind === "openpgp"}
              onChange={() =>
                setDraft({ ...draft, signKind: "openpgp", signingKey: "" })
              }
              disabled={busy}
            />
            GPG
          </label>
          <label
            style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 12 }}
          >
            <input
              type="radio"
              name="sign-kind"
              checked={draft.signKind === "ssh"}
              onChange={() =>
                setDraft({ ...draft, signKind: "ssh", signingKey: "" })
              }
              disabled={busy}
            />
            SSH
          </label>
        </div>
      </div>
      {draft.signKind === "openpgp" && (
        <>
          <div className={styles.formRow}>
            <span className={styles.formLabel}>Signing key</span>
            <select
              className={styles.formInput}
              value={draft.signingKey}
              onChange={(e) =>
                setDraft({ ...draft, signingKey: e.target.value })
              }
              disabled={busy}
            >
              <option value="">— pick a key —</option>
              {gpgKeys.map((k) => (
                <option key={k.key_id} value={k.key_id}>
                  {k.short} · {k.uid || "(no UID)"}
                </option>
              ))}
            </select>
          </div>
          {gpgKeys.length === 0 && keysLoaded && (
            <div className={styles.formRow}>
              <span className={styles.formLabel}></span>
              <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                No GPG keys found. Install <code>gpg</code> and run{" "}
                <code>gpg --gen-key</code>, then re-open this dialog.
              </span>
            </div>
          )}
          <div className={styles.formRow}>
            <span className={styles.formLabel}></span>
            <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
              Uses your existing gpg-agent. If signing prompts in a terminal,
              add a GUI pinentry to <code>~/.gnupg/gpg-agent.conf</code>.
            </span>
          </div>
        </>
      )}
      {draft.signKind === "ssh" && (
        <>
          <div className={styles.formRow}>
            <span className={styles.formLabel}>Signing key</span>
            <select
              className={styles.formInput}
              value={draft.signingKey}
              onChange={(e) =>
                setDraft({ ...draft, signingKey: e.target.value })
              }
              disabled={busy}
            >
              <option value="">— pick a key —</option>
              {sshKeys.map((k) => (
                <option key={k.public_key_path} value={k.public_key_path}>
                  {basename(k.public_key_path)} ({k.key_type})
                  {k.comment ? ` · ${k.comment}` : ""}
                </option>
              ))}
            </select>
          </div>
          {sshKeys.length === 0 && keysLoaded && (
            <div className={styles.formRow}>
              <span className={styles.formLabel}></span>
              <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                No SSH keys found in <code>~/.ssh</code>. Generate one with{" "}
                <code>ssh-keygen -t ed25519</code> and re-open this dialog.
              </span>
            </div>
          )}
        </>
      )}
      {draft.signKind !== "none" && (
        <div className={styles.formRow}>
          <span className={styles.formLabel}></span>
          <label
            style={{
              fontSize: 11,
              color: "var(--text-muted)",
              display: "flex",
              alignItems: "center",
              gap: 6,
              cursor: "pointer",
            }}
          >
            <input
              type="checkbox"
              checked={draft.signCommits}
              onChange={(e) =>
                setDraft({ ...draft, signCommits: e.target.checked })
              }
              disabled={busy || !draft.signingKey}
            />
            Sign commits by default with this identity
          </label>
        </div>
      )}
    </>
  );
}

interface IdentityEditorProps {
  identity: Identity;
  name: string;
  email: string;
  setName: (v: string) => void;
  setEmail: (v: string) => void;
  draft: AuthSignDraft;
  setDraft: (v: AuthSignDraft) => void;
  busy: boolean;
  allowAuthEdit: boolean;
  onCancel: () => void;
  onSave: () => Promise<void>;
}

/// Inline editor for an existing identity. Display name + commit email at the
/// top, then the shared auth/signing fields. For forge-account identities the
/// commit-email field offers a picker that re-fetches the account's linked
/// addresses (real + synthesized no-reply) on demand, reusing the sign-in
/// `EmailPickerDropdown`. Falls back to a free-text field for non-account
/// identities and when the re-fetch fails (e.g. offline).
function IdentityEditor({
  identity,
  name,
  email,
  setName,
  setEmail,
  draft,
  setDraft,
  busy,
  allowAuthEdit,
  onCancel,
  onSave,
}: IdentityEditorProps) {
  const isAccount = identity.auth.kind === "token";
  const [pickerAnchor, setPickerAnchor] = useState<DOMRect | null>(null);
  const [fetchedEmails, setFetchedEmails] = useState<ProviderEmail[] | null>(null);
  const [emailLoading, setEmailLoading] = useState(false);
  const [emailError, setEmailError] = useState<string | null>(null);
  const [customMode, setCustomMode] = useState(false);

  const openPicker = async (rect: DOMRect) => {
    if (pickerAnchor) {
      setPickerAnchor(null);
      return;
    }
    if (fetchedEmails) {
      if (fetchedEmails.length > 0) setPickerAnchor(rect);
      else setCustomMode(true);
      return;
    }
    setEmailLoading(true);
    setEmailError(null);
    try {
      const list = await api.listIdentityEmails(identity.id);
      setFetchedEmails(list);
      if (list.length > 0) setPickerAnchor(rect);
      else setCustomMode(true);
    } catch (e) {
      setEmailError(appErrorMessage(e));
      setCustomMode(true);
    } finally {
      setEmailLoading(false);
    }
  };

  // Account identities get the picker button (unless the user opted into
  // custom entry or the re-fetch failed). Everything else is free-text.
  const showPickerButton = isAccount && !customMode && emailError === null;

  return (
    <div
      style={{
        padding: "var(--space-3) var(--space-5)",
        background: "var(--bg-sunken)",
        borderBottom: "1px solid var(--border)",
        display: "flex",
        flexDirection: "column",
        gap: "var(--space-2)",
      }}
    >
      <div className={styles.formRow}>
        <label className={styles.formLabel}>Display name</label>
        <TextBox
          className={styles.formInput}
          value={name}
          onValueChange={setName}
          placeholder="e.g. Jane Doe"
          spellCheck={false}
          disabled={busy}
        />
      </div>
      <div className={styles.formRow}>
        <label className={styles.formLabel}>Commit email</label>
        {showPickerButton ? (
          <button
            type="button"
            data-email-picker-trigger
            className={styles.formInput}
            disabled={busy || emailLoading}
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 6,
              cursor: "pointer",
              textAlign: "left",
            }}
            onClick={(e) => void openPicker(e.currentTarget.getBoundingClientRect())}
          >
            <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
              {emailLoading ? (
                "Loading linked addresses…"
              ) : email ? (
                <PrivateEmail>{email}</PrivateEmail>
              ) : (
                "Choose an email…"
              )}
            </span>
            <ChevronDown size={14} aria-hidden="true" />
          </button>
        ) : (
          <TextBox
            className={styles.formInput}
            value={email}
            onValueChange={setEmail}
            placeholder="you@example.com"
            spellCheck={false}
            type="email"
            disabled={busy}
          />
        )}
      </div>
      {isAccount && (
        <div className={styles.formRow}>
          <span className={styles.formLabel}></span>
          <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
            {emailError
              ? `Couldn't load linked addresses (${emailError}). Enter one manually.`
              : customMode
              ? "Typing a custom address. It must be linked to the account to attribute commits."
              : "Pick a linked address — including a no-reply — or choose a custom one from the menu."}
          </span>
        </div>
      )}
      <AuthSigningFields
        draft={draft}
        setDraft={setDraft}
        busy={busy}
        allowAuthEdit={allowAuthEdit}
      />
      <div
        style={{
          display: "flex",
          justifyContent: "flex-end",
          gap: "var(--space-2)",
          marginTop: "var(--space-2)",
        }}
      >
        <button
          type="button"
          className={styles.btn}
          onClick={onCancel}
          disabled={busy}
        >
          Cancel
        </button>
        <button
          type="button"
          className={`${styles.btn} ${styles.btnPrimary}`}
          onClick={() => void onSave()}
          disabled={busy}
        >
          Save
        </button>
      </div>
      {pickerAnchor && fetchedEmails && (
        <EmailPickerDropdown
          anchor={pickerAnchor}
          emails={fetchedEmails}
          selected={customMode ? "" : email}
          onSelect={(em) => {
            setEmail(em);
            setCustomMode(false);
          }}
          onCustom={() => setCustomMode(true)}
          onClose={() => setPickerAnchor(null)}
        />
      )}
    </div>
  );
}
