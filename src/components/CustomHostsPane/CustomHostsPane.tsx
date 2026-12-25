import { useEffect, useMemo, useState } from "react";
import { api } from "../../api";
import { normalizeHost } from "../../lib/host";
import type { ProviderKind, ProviderProfile } from "../../types";
import styles from "./CustomHostsPane.module.css";

const BUILT_IN_HOSTS = new Set(["github.com", "gitlab.com", "codeberg.org"]);

// Kinds a user would register a self-hosted instance as.
const KIND_OPTIONS: { value: ProviderKind; label: string }[] = [
  { value: "forgejo", label: "Forgejo" },
  { value: "gitea", label: "Gitea" },
  { value: "gitlab", label: "GitLab (self-hosted)" },
  { value: "github", label: "GitHub Enterprise" },
  { value: "bitbucket", label: "Bitbucket" },
  { value: "generic", label: "Generic" },
];

const KIND_LABEL: Record<ProviderKind, string> = {
  github: "GitHub",
  gitlab: "GitLab",
  gitea: "Gitea",
  forgejo: "Forgejo",
  bitbucket: "Bitbucket",
  generic: "Generic",
};

export function CustomHostsPane() {
  const [profiles, setProfiles] = useState<ProviderProfile[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [host, setHost] = useState("");
  const [kind, setKind] = useState<ProviderKind>("forgejo");
  const [busy, setBusy] = useState(false);

  const reload = async () => {
    setLoading(true);
    try {
      setProfiles(await api.listProviderProfiles());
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

  // Only the user-registered (non-built-in) hosts are editable.
  const custom = useMemo(
    () => profiles.filter((p) => !p.hosts.some((h) => BUILT_IN_HOSTS.has(h.toLowerCase()))),
    [profiles]
  );

  const handleRegister = async () => {
    setError(null);
    const h = normalizeHost(host);
    if (!h) {
      setError("Enter a hostname like git.example.com");
      return;
    }
    setBusy(true);
    try {
      await api.registerProviderHost(name, h, kind);
      setName("");
      setHost("");
      await reload();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleRemove = async (h: string) => {
    if (!window.confirm(`Remove the custom host "${h}"?`)) return;
    try {
      await api.removeProviderHost(h);
      await reload();
    } catch (e) {
      setError(String(e));
    }
  };

  return (
    <div className={styles.wrap}>
      <div className={styles.heading}>Custom hosts</div>
      <div className={styles.subheading}>
        Register a self-hosted Forgejo / Gitea / GitLab so Gitsktop offers the
        right sign-in methods (token, password, OAuth) and recognizes it when
        cloning or pushing. <strong>github.com</strong>,{" "}
        <strong>gitlab.com</strong> and <strong>codeberg.org</strong> are built
        in.
      </div>

      {error && <div className={styles.error}>{error}</div>}
      {loading && <div className={styles.empty}>Loading…</div>}

      {!loading && custom.length === 0 && (
        <div className={styles.empty}>No custom hosts registered.</div>
      )}

      {custom.map((p) => (
        <div key={p.hosts[0] ?? p.name} className={styles.row}>
          <span className={styles.host}>
            {p.hosts.join(", ")}
            <span className={styles.kindTag}>{KIND_LABEL[p.kind]}</span>
            {p.name && p.name !== p.hosts[0] && (
              <span className={styles.nameTag}>{p.name}</span>
            )}
          </span>
          <button
            type="button"
            className={styles.btn}
            onClick={() => handleRemove(p.hosts[0] ?? "")}
          >
            Remove
          </button>
        </div>
      ))}

      <div className={styles.form}>
        <input
          type="text"
          className={styles.input}
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Display name (optional)"
          spellCheck={false}
          autoComplete="off"
        />
        <div className={styles.addRow}>
          <input
            type="text"
            className={styles.input}
            value={host}
            onChange={(e) => setHost(e.target.value)}
            placeholder="git.example.com"
            spellCheck={false}
            autoComplete="off"
          />
          <select
            className={styles.select}
            value={kind}
            onChange={(e) => setKind(e.target.value as ProviderKind)}
          >
            {KIND_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnPrimary}`}
            onClick={handleRegister}
            disabled={busy || host.trim() === ""}
          >
            Register
          </button>
        </div>
      </div>
    </div>
  );
}
