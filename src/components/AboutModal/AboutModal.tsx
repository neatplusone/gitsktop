import { useEffect, useState } from "react";
import { getName, getVersion, getTauriVersion } from "@tauri-apps/api/app";
import { useUI } from "../../contexts/UIContext";
import logoSrc from "../../assets/logo.png";
import styles from "./AboutModal.module.css";

export function AboutModal() {
  const { aboutOpen, closeAbout } = useUI();
  const [name, setName] = useState("Gitsktop");
  const [version, setVersion] = useState<string>("…");
  const [tauriVersion, setTauriVersion] = useState<string>("…");

  useEffect(() => {
    if (!aboutOpen) return;
    Promise.all([
      getName().catch(() => "Gitsktop"),
      getVersion().catch(() => "0.0.0"),
      getTauriVersion().catch(() => "?"),
    ]).then(([n, v, tv]) => {
      setName(n);
      setVersion(v);
      setTauriVersion(tv);
    });
  }, [aboutOpen]);

  useEffect(() => {
    if (!aboutOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        closeAbout();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [aboutOpen, closeAbout]);

  if (!aboutOpen) return null;

  return (
    <div className={styles.backdrop} onClick={closeAbout}>
      <div
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-labelledby="about-title"
        onClick={(e) => e.stopPropagation()}
      >
        <header className={styles.header}>
          <img className={styles.logo} src={logoSrc} alt="" draggable={false} />
          <h2 id="about-title" className={styles.name}>
            {name}
          </h2>
          <p className={styles.tagline}>
            Vendor-neutral, cross-platform git desktop client
          </p>
          <p className={styles.version}>v{version}</p>
        </header>
        <div className={styles.body}>
          <p>
            Gitsktop is built around the things GitHub Desktop won't or
            can't do: <strong>workspaces</strong> with their own git
            identities, multiple accounts running side by side, a single
            push fanning out to mirrored remotes, and a safe{" "}
            <strong>force-revert</strong> path with typed-SHA confirm and
            undo. Linux is a first-class target.
          </p>
          <div>
            <div className={styles.label}>Build</div>
            <div className={styles.kv}>
              <span className={styles.k}>Frontend</span>
              <span className={styles.v}>React 19 · TypeScript · Vite</span>
              <span className={styles.k}>Backend</span>
              <span className={styles.v}>Rust · Tauri v{tauriVersion}</span>
              <span className={styles.k}>Git engine</span>
              <span className={styles.v}>System git (shell-out)</span>
            </div>
          </div>
          <div className={styles.acknowledgements}>
            Gitsktop runs the git already installed on your machine, so
            your hooks, credential helpers, ssh-agent and signing keys
            work exactly as they do in a terminal. A native Tauri shell
            rather than a bundled copy of Chromium. Free and open source
            under the MIT license.
          </div>
        </div>
        <footer className={styles.footer}>
          <button type="button" className={styles.btn} onClick={closeAbout}>
            Close
          </button>
        </footer>
      </div>
    </div>
  );
}
