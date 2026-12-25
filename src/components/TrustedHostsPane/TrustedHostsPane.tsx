import { useEffect, useState } from "react";
import { api } from "../../api";
import { normalizeHost } from "../../lib/host";
import styles from "./TrustedHostsPane.module.css";

export function TrustedHostsPane() {
  const [hosts, setHosts] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [newHost, setNewHost] = useState("");
  const [adding, setAdding] = useState(false);

  const reload = async () => {
    setLoading(true);
    try {
      const list = await api.listTlsInsecureHosts();
      setHosts(list);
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

  const handleAdd = async () => {
    setError(null);
    const host = normalizeHost(newHost);
    if (!host) {
      setError("Enter a hostname like git.example.com");
      return;
    }
    setAdding(true);
    try {
      await api.addTlsInsecureHost(host);
      setNewHost("");
      await reload();
    } catch (e) {
      setError(String(e));
    } finally {
      setAdding(false);
    }
  };

  const handleRemove = async (host: string) => {
    const ok = window.confirm(
      `Stop trusting ${host}? Gitsktop will verify its TLS certificate normally.`
    );
    if (!ok) return;
    try {
      await api.removeTlsInsecureHost(host);
      await reload();
    } catch (e) {
      setError(String(e));
    }
  };

  return (
    <div className={styles.wrap}>
      <div className={styles.heading}>Trusted hosts (skip TLS verification)</div>
      <div className={styles.subheading}>
        Adding a host here makes Gitsktop accept its TLS certificate
        unconditionally — including self-signed and expired ones — for both
        its own HTTP calls and spawned <code>git</code> commands. Only do
        this for self-hosted forges whose cert you've verified manually.
      </div>

      {error && <div className={styles.error}>{error}</div>}
      {loading && <div className={styles.empty}>Loading…</div>}

      {!loading && hosts.length === 0 && (
        <div className={styles.empty}>No trusted hosts configured.</div>
      )}

      {hosts.map((h) => (
        <div key={h} className={styles.row}>
          <span className={styles.host}>{h}</span>
          <button
            type="button"
            className={styles.btn}
            onClick={() => handleRemove(h)}
          >
            Stop trusting
          </button>
        </div>
      ))}

      <div className={styles.addRow}>
        <input
          type="text"
          className={styles.input}
          value={newHost}
          onChange={(e) => setNewHost(e.target.value)}
          placeholder="git.example.com"
          spellCheck={false}
          autoComplete="off"
        />
        <button
          type="button"
          className={`${styles.btn} ${styles.btnPrimary}`}
          onClick={handleAdd}
          disabled={adding || newHost.trim() === ""}
        >
          Trust host
        </button>
      </div>
    </div>
  );
}
