import { api, appErrorMessage } from "../../api";
import { usePreferences } from "../../contexts/PreferencesContext";
import { useToast } from "../../contexts/ToastContext";
import { useUpdates } from "../../contexts/UpdateContext";
import type { Preferences } from "../../types";
import { sanitizeZoom, ZOOM_STEPS, zoomLabel } from "../../utils/zoom";
import styles from "../PreferencesModal/PreferencesModal.module.css";

type BoolPref = {
  [K in keyof Preferences]: Preferences[K] extends boolean ? K : never;
}[keyof Preferences];

function Toggle({ pref, label, hint }: { pref: BoolPref; label: string; hint: string }) {
  const { prefs, updatePrefs } = usePreferences();
  const { showError } = useToast();
  const on = prefs[pref];
  return (
    <div className={styles.toggleRow}>
      <div>
        <div className={styles.toggleLabel}>{label}</div>
        <div className={styles.toggleHint}>{hint}</div>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={on}
        aria-label={label}
        className={`${styles.toggleSwitch} ${on ? styles.toggleSwitchOn : ""}`}
        onClick={() =>
          updatePrefs({ [pref]: !on } as Partial<Preferences>).catch((e) =>
            showError(`Couldn't save that: ${appErrorMessage(e)}`)
          )
        }
      />
    </div>
  );
}

export function AccessibilityPane() {
  const { prefs, updatePrefs } = usePreferences();
  const { showError } = useToast();
  return (
    <section className={styles.section}>
      <div className={styles.sectionTitle}>Accessibility</div>
      <Toggle
        pref="underline_links"
        label="Underline links"
        hint="Show links by more than their colour."
      />
      <Toggle
        pref="reduce_motion"
        label="Reduce motion"
        hint="Turn off transitions and animations. Your system's reduced-motion setting is always followed too."
      />
      <div className={styles.toggleRow}>
        <div>
          <div className={styles.toggleLabel}>Zoom</div>
          <div className={styles.toggleHint}>Also Ctrl+=, Ctrl+- and Ctrl+0.</div>
        </div>
        <select
          aria-label="Zoom"
          value={sanitizeZoom(prefs.zoom_level)}
          onChange={(e) =>
            updatePrefs({ zoom_level: Number(e.target.value) }).catch((err) =>
              showError(`Couldn't save the zoom: ${appErrorMessage(err)}`)
            )
          }
        >
          {ZOOM_STEPS.map((z) => (
            <option key={z} value={z}>
              {zoomLabel(z)}
            </option>
          ))}
        </select>
      </div>
      <div className={styles.toggleHint}>
        Keyboard: the arrow keys move through menus, and through the sidebar divider
        once it has focus.
      </div>
    </section>
  );
}

export function WindowAndUpdatesSections() {
  const { prefs } = usePreferences();
  const { showError } = useToast();
  const { status, check, checking } = useUpdates();
  return (
    <>
      <section className={styles.section}>
        <div className={styles.sectionTitle}>Window and notifications</div>
        <Toggle
          pref="hide_on_close"
          label="Hide the window on close"
          hint="The close button hides Gitsktop and it keeps running. Launch it again to bring the window back. File → Exit quits."
        />
        <Toggle
          pref="prefer_absolute_dates"
          label="Prefer absolute dates"
          hint="Show 2026-11-01 14:30:00 rather than 3h ago."
        />
        <Toggle
          pref="notifications_enabled"
          label="Desktop notifications"
          hint="While the window isn't focused: when a pull request's pending checks finish, and when a fetch, pull or push that took over 15 seconds ends. Keeps polling pending checks in the background."
        />
        {prefs.notifications_enabled && (
          <button
            type="button"
            className={styles.btn}
            onClick={() =>
              api
                .showNotification("Gitsktop", "Notifications are working.")
                .catch((e) => showError(appErrorMessage(e)))
            }
          >
            Send a test notification
          </button>
        )}
      </section>
      <section className={styles.section}>
        <div className={styles.sectionTitle}>Updates</div>
        <div className={styles.toggleHint}>{status?.reason ?? "Reading update status…"}</div>
        {status?.state === "ready" && (
          <>
            <Toggle
              pref="update_check_automatically"
              label="Check automatically"
              hint="On launch and every six hours. Nothing installs without a click."
            />
            <button
              type="button"
              className={styles.btn}
              disabled={checking}
              onClick={() => void check(true)}
            >
              {checking ? "Checking…" : "Check now"}
            </button>
          </>
        )}
      </section>
    </>
  );
}
