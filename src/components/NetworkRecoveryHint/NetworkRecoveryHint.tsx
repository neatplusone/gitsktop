import styles from "./NetworkRecoveryHint.module.css";

interface Props {
  /** Which reconciled state we're explaining. Drives the lead sentence: in
   *  `failed` we confirmed origin is behind, so the "may have arrived" framing
   *  would be contradictory — it belongs to `indeterminate` only. */
  state: "failed" | "indeterminate";
  /** Only offer the SSH suggestion + settings link for HTTPS remotes (SSH
   *  doesn't go through the web proxy that times these out). */
  isHttps: boolean;
  onOpenRemoteSettings: () => void;
}

/** The 504 / RPC-timeout explanation block, modeled on AuthRecoveryActions: a
 *  calm factual summary plus a tailored fix (open remote settings for SSH).
 *  Rendered inside the failed / indeterminate banners when the failure matched
 *  the transport family. */
export function NetworkRecoveryHint({ state, isHttps, onOpenRemoteSettings }: Props) {
  return (
    <div className={styles.wrap}>
      <div className={styles.summary}>
        <strong>The server timed out while receiving your push.</strong>{" "}
        {state === "indeterminate"
          ? "Common for large or first-time pushes over HTTPS. Your commits may already have arrived — we couldn't reach origin to confirm."
          : "Common for large or first-time pushes over HTTPS. origin is still behind, so they didn't land this time — retrying usually gets them through."}
      </div>
      <ul className={styles.tips}>
        {isHttps && (
          <li>
            <strong>Switch to SSH</strong> (below) avoids the web proxy's
            timeout entirely — the permanent fix. If your server uses a custom
            SSH port, set it via{" "}
            <button
              type="button"
              className={styles.link}
              onClick={onOpenRemoteSettings}
            >
              remote settings
            </button>
            .
          </li>
        )}
        <li>
          <strong>Push in chunks</strong> (below) sends the pending history in
          smaller batches that each finish under the timeout — helps when the
          size is spread across commits.
        </li>
        <li>Retry — pushes usually pick up where they left off.</li>
      </ul>
    </div>
  );
}
