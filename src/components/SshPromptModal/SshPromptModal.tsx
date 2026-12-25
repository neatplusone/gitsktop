import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { api } from "../../api";
import type { SshPromptEvent } from "../../types";
import { TextBox } from "../TextBox/TextBox";
import { useEscapeKey } from "../../hooks/useEscapeKey";
import styles from "../PullStrategyDialog/PullStrategyDialog.module.css";

/** ssh's two prompts, from the broker in `ssh_prompt.rs`. A git process is blocked
 *  on each one, so every path out must answer. A changed host key never reaches
 *  here: ssh refuses by itself, and there is deliberately no way to accept one. */
export function SshPromptModal() {
  const [queue, setQueue] = useState<SshPromptEvent[]>([]);
  const [secret, setSecret] = useState("");
  const [remember, setRemember] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const current = queue[0] ?? null;

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    void listen<SshPromptEvent>("ssh:prompt", (e) => {
      setQueue((q) => [...q, e.payload]);
    }).then((fn) => {
      if (cancelled) fn();
      else unlisten = fn;
    });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    setSecret("");
    setRemember(false);
    if (current?.kind === "passphrase") setTimeout(() => inputRef.current?.focus(), 0);
  }, [current?.id, current?.kind]);

  const respond = (accepted: boolean) => {
    if (!current) return;
    void api.answerSshPrompt(current.id, {
      accepted,
      secret: accepted && current.kind === "passphrase" ? secret : null,
      remember: accepted && remember,
    });
    setQueue((q) => q.slice(1));
  };

  useEscapeKey(current !== null, () => respond(false));

  if (!current) return null;

  if (current.kind === "unknown_host") {
    return (
      <div className={styles.backdrop}>
        <div className={styles.modal} role="dialog" aria-modal="true" aria-labelledby="ssh-host-title">
          <div className={styles.body}>
            <h2 id="ssh-host-title" className={styles.title}>
              Connect to an unknown SSH host?
            </h2>
            <p className={styles.message}>
              This is the first connection to <strong>{current.host}</strong> from this
              machine. Trusting it adds its key to <code>known_hosts</code>. Compare the
              fingerprint with the one your host publishes.
            </p>
            <p className={styles.message}>
              {current.key_type} <code>{current.fingerprint}</code>
            </p>
          </div>
          <div className={styles.actions}>
            <button type="button" className={styles.btn} onClick={() => respond(false)} autoFocus>
              Don't connect
            </button>
            <button type="button" className={styles.btn} onClick={() => respond(true)}>
              Trust and connect
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.backdrop}>
      <div className={styles.modal} role="dialog" aria-modal="true" aria-labelledby="ssh-pass-title">
        <div className={styles.body}>
          <h2 id="ssh-pass-title" className={styles.title}>
            SSH key passphrase
          </h2>
          <p className={styles.message}>
            {current.retry ? "That passphrase didn't unlock " : "Enter the passphrase for "}
            <code>{current.key_path}</code>.
          </p>
          <TextBox
            ref={inputRef}
            type="password"
            aria-label="Passphrase"
            value={secret}
            onValueChange={setSecret}
            onEnter={() => secret && respond(true)}
            autoComplete="off"
          />
          <label className={styles.message}>
            <input
              type="checkbox"
              checked={remember}
              onChange={(e) => setRemember(e.target.checked)}
            />{" "}
            Remember in the system keyring
          </label>
        </div>
        <div className={styles.actions}>
          <button type="button" className={styles.btn} onClick={() => respond(false)}>
            Cancel
          </button>
          <button
            type="button"
            className={styles.btn}
            disabled={!secret}
            onClick={() => respond(true)}
          >
            Unlock
          </button>
        </div>
      </div>
    </div>
  );
}
