import { useEffect, useState } from "react";
import { api } from "../../api";
import { normalizeHost } from "../../lib/host";
import type {
  OAuthAppOverrideInput,
  OAuthAppOverrideView,
  ProviderKind,
} from "../../types";
import styles from "./OAuthOverridesPane.module.css";

const KIND_OPTIONS: { value: ProviderKind; label: string }[] = [
  { value: "github", label: "GitHub" },
  { value: "gitlab", label: "GitLab" },
  { value: "forgejo", label: "Forgejo / Gitea" },
];

interface FormState {
  host: string;
  clientId: string;
  clientSecret: string;
  scopes: string;
  authUrl: string;
  tokenUrl: string;
  providerKind: ProviderKind;
}

const EMPTY_FORM: FormState = {
  host: "",
  clientId: "",
  clientSecret: "",
  scopes: "",
  authUrl: "",
  tokenUrl: "",
  providerKind: "forgejo",
};

// The redirect/callback URL the user must register in their OAuth app. GitHub
// validates the redirect URI literally and doesn't honour the RFC 8252 loopback
// wildcard, so we pin port 43117 there (matches provider.rs fixed_redirect_port);
// GitLab/Forgejo honour the wildcard, so the port-less loopback form is correct.
function redirectUriFor(kind: ProviderKind): string {
  return kind === "github"
    ? "http://127.0.0.1:43117/callback"
    : "http://127.0.0.1/callback";
}

export function OAuthOverridesPane() {
  const [overrides, setOverrides] = useState<OAuthAppOverrideView[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [copied, setCopied] = useState(false);

  const copyRedirectUri = async () => {
    try {
      await navigator.clipboard.writeText(redirectUriFor(form.providerKind));
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch (e) {
      console.warn("[OAuthOverridesPane] clipboard write failed", e);
    }
  };

  const reload = async () => {
    setLoading(true);
    try {
      const list = await api.listOauthOverrides();
      setOverrides(list);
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

  const handleSave = async () => {
    setError(null);
    const host = normalizeHost(form.host);
    if (!host) {
      setError("Enter a hostname like git.example.com");
      return;
    }
    const clientId = form.clientId.trim();
    if (!clientId) {
      setError("Client ID is required.");
      return;
    }
    // GitHub OAuth Apps have no secret-less / PKCE-only token exchange; the
    // exchange fails with `incorrect_client_credentials` without the secret.
    // When editing, an existing stored secret is kept (blank = unchanged), so
    // only block a brand-new GitHub override that has neither.
    if (
      form.providerKind === "github" &&
      !form.clientSecret.trim() &&
      !(editing && overrides.find((o) => o.host === editing)?.has_secret)
    ) {
      setError(
        "GitHub requires a client secret — its OAuth apps don't support PKCE-only sign-in."
      );
      return;
    }
    const scopes = form.scopes
      .split(/[,\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const input: OAuthAppOverrideInput = {
      host,
      client_id: clientId,
      client_secret: form.clientSecret.trim() || null,
      scopes: scopes.length > 0 ? scopes : null,
      auth_url: form.authUrl.trim() || null,
      token_url: form.tokenUrl.trim() || null,
      provider_kind: form.providerKind,
    };
    try {
      await api.upsertOauthOverride(input);
      setForm(EMPTY_FORM);
      setShowForm(false);
      setEditing(null);
      await reload();
    } catch (e) {
      setError(String(e));
    }
  };

  const handleDelete = async (host: string) => {
    const ok = window.confirm(
      `Remove the OAuth app override for ${host}? Built-in defaults will be used (if any).`
    );
    if (!ok) return;
    try {
      await api.deleteOauthOverride(host);
      await reload();
    } catch (e) {
      setError(String(e));
    }
  };

  const startEdit = (entry: OAuthAppOverrideView) => {
    setEditing(entry.host);
    setShowForm(true);
    setForm({
      host: entry.host,
      clientId: entry.client_id,
      clientSecret: "",
      scopes: (entry.scopes ?? []).join(", "),
      authUrl: entry.auth_url ?? "",
      tokenUrl: entry.token_url ?? "",
      providerKind: entry.provider_kind,
    });
  };

  return (
    <div className={styles.wrap}>
      <div className={styles.header}>
        <div>
          <div className={styles.heading}>BYO OAuth apps</div>
          <div className={styles.subheading}>
            Use your own OAuth app instead of Gitsktop's baked-in default.
            Required for self-hosted Forgejo / Gitea.
          </div>
        </div>
        {!showForm && (
          <button
            type="button"
            className={`${styles.btn} ${styles.btnPrimary}`}
            onClick={() => {
              setForm(EMPTY_FORM);
              setEditing(null);
              setShowForm(true);
            }}
          >
            + Add an override
          </button>
        )}
      </div>

      {error && <div className={styles.error}>{error}</div>}
      {loading && <div className={styles.empty}>Loading…</div>}

      {!loading && overrides.length === 0 && !showForm && (
        <div className={styles.empty}>
          No OAuth app overrides configured. Built-in defaults are used.
        </div>
      )}

      {overrides.map((o) => (
        <div key={o.host} className={styles.row}>
          <div className={styles.rowMain}>
            <div className={styles.rowHost}>{o.host}</div>
            <div className={styles.rowMeta}>
              {o.provider_kind} · client_id{" "}
              <code>
                {o.client_id.slice(0, 8)}
                {o.client_id.length > 8 ? "…" : ""}
              </code>{" "}
              · {o.has_secret ? "secret stored" : "no secret"}
              {o.scopes && o.scopes.length > 0 && (
                <> · scopes {o.scopes.join(",")}</>
              )}
            </div>
          </div>
          <div className={styles.rowActions}>
            <button
              type="button"
              className={styles.btn}
              onClick={() => startEdit(o)}
            >
              Edit
            </button>
            <button
              type="button"
              className={styles.btn}
              onClick={() => handleDelete(o.host)}
            >
              Delete
            </button>
          </div>
        </div>
      ))}

      {showForm && (
        <div className={styles.form}>
          <div className={styles.formTitle}>
            {editing ? `Edit override for ${editing}` : "Add OAuth app override"}
          </div>
          <div className={styles.redirectHint}>
            <span className={styles.redirectHintLabel}>
              Register this redirect / callback URL in your OAuth app:
            </span>
            <code className={styles.redirectHintCode}>
              {redirectUriFor(form.providerKind)}
            </code>
            <button
              type="button"
              className={styles.btn}
              onClick={copyRedirectUri}
            >
              {copied ? "Copied" : "Copy"}
            </button>
            {form.providerKind === "github" && (
              <span className={styles.redirectHintNote}>
                GitHub validates the redirect URI exactly — the port{" "}
                <code>43117</code> is required.
              </span>
            )}
          </div>
          <div className={styles.formGrid}>
            <label className={styles.label}>
              Host
              <input
                type="text"
                className={styles.input}
                value={form.host}
                onChange={(e) =>
                  setForm({ ...form, host: e.target.value })
                }
                placeholder="git.example.com"
                disabled={editing !== null}
                spellCheck={false}
              />
            </label>
            <label className={styles.label}>
              Provider kind
              <select
                className={styles.input}
                value={form.providerKind}
                onChange={(e) =>
                  setForm({
                    ...form,
                    providerKind: e.target.value as ProviderKind,
                  })
                }
              >
                {KIND_OPTIONS.map((k) => (
                  <option key={k.value} value={k.value}>
                    {k.label}
                  </option>
                ))}
              </select>
            </label>
            <label className={styles.label}>
              Client ID
              <input
                type="text"
                className={styles.input}
                value={form.clientId}
                onChange={(e) =>
                  setForm({ ...form, clientId: e.target.value })
                }
                placeholder="Iv1.abc…"
                spellCheck={false}
              />
            </label>
            <label className={styles.label}>
              {form.providerKind === "github"
                ? "Client secret (required)"
                : "Client secret (optional)"}
              <input
                type="password"
                className={styles.input}
                value={form.clientSecret}
                onChange={(e) =>
                  setForm({ ...form, clientSecret: e.target.value })
                }
                placeholder={
                  form.providerKind === "github"
                    ? editing
                      ? "leave blank to keep the stored secret"
                      : "GitHub requires a client secret"
                    : "leave blank if using PKCE only"
                }
                autoComplete="off"
                spellCheck={false}
              />
              {form.providerKind === "github" && (
                <span className={styles.fieldNote}>
                  GitHub OAuth apps don't support PKCE-only sign-in — generate a
                  client secret in your app's settings and paste it here.
                </span>
              )}
            </label>
            <label className={styles.label}>
              Override scopes (optional, comma-separated)
              <input
                type="text"
                className={styles.input}
                value={form.scopes}
                onChange={(e) =>
                  setForm({ ...form, scopes: e.target.value })
                }
                placeholder="repo, workflow, read:user"
                spellCheck={false}
              />
            </label>
            <details className={styles.advanced}>
              <summary>Self-hosted endpoint overrides</summary>
              <label className={styles.label}>
                Authorize URL (optional)
                <input
                  type="text"
                  className={styles.input}
                  value={form.authUrl}
                  onChange={(e) =>
                    setForm({ ...form, authUrl: e.target.value })
                  }
                  placeholder="https://{host}/login/oauth/authorize"
                  spellCheck={false}
                />
              </label>
              <label className={styles.label}>
                Token URL (optional)
                <input
                  type="text"
                  className={styles.input}
                  value={form.tokenUrl}
                  onChange={(e) =>
                    setForm({ ...form, tokenUrl: e.target.value })
                  }
                  placeholder="https://{host}/login/oauth/access_token"
                  spellCheck={false}
                />
              </label>
            </details>
          </div>
          <div className={styles.formActions}>
            <button
              type="button"
              className={styles.btn}
              onClick={() => {
                setShowForm(false);
                setEditing(null);
                setForm(EMPTY_FORM);
                setError(null);
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              className={`${styles.btn} ${styles.btnPrimary}`}
              onClick={handleSave}
            >
              Save
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
