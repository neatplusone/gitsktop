import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../api";
import { usePreferences } from "../../contexts/PreferencesContext";
import { useUI } from "../../contexts/UIContext";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import type { Uuid } from "../../types";
import styles from "./OnboardingWizard.module.css";

const COLORS = [
  "#1d9e75",
  "#2c7dc7",
  "#7e57c2",
  "#ba7517",
  "#a32d2d",
  "#5e6b73",
];

type Step = 1 | 2 | 3;

export function OnboardingWizard() {
  const { updatePrefs } = usePreferences();
  const { createWorkspace, setActiveWorkspaceId, activeWorkspace } =
    useWorkspaces();
  const { openClone, openAddLocal, openNewRepo, openIdentities, identitiesOpen } =
    useUI();

  const [step, setStep] = useState<Step>(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Step 1
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [chosenIdentityId, setChosenIdentityId] = useState<Uuid | null>(null);
  const [identityCount, setIdentityCount] = useState(0);

  // Step 2
  const [wsName, setWsName] = useState("Personal");
  const [wsColor, setWsColor] = useState(COLORS[0]);

  // Pick up an account created via the "Sign in" path (the Accounts modal). When
  // it closes and identities have appeared, adopt the newest as the default.
  const reloadIdentities = useCallback(async () => {
    try {
      const list = await api.listIdentities();
      setIdentityCount(list.length);
      setChosenIdentityId((prev) =>
        prev ?? (list.length > 0 ? list[list.length - 1]!.id : null)
      );
    } catch {
      /* best-effort */
    }
  }, []);
  useEffect(() => {
    void reloadIdentities();
  }, [reloadIdentities]);
  const prevIdentitiesOpenRef = useRef(false);
  useEffect(() => {
    if (prevIdentitiesOpenRef.current && !identitiesOpen) void reloadIdentities();
    prevIdentitiesOpenRef.current = identitiesOpen;
  }, [identitiesOpen, reloadIdentities]);

  const finish = async () => {
    await updatePrefs({ onboarded: true });
  };

  // Step 3 auto-finish once a repo lands in the (now active) workspace.
  useEffect(() => {
    if (step === 3 && (activeWorkspace?.repositories.length ?? 0) > 0) {
      void finish();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, activeWorkspace?.repositories.length]);

  const onIdentityContinue = async () => {
    const n = name.trim();
    const e = email.trim();
    setBusy(true);
    setError(null);
    try {
      if (n && e) {
        const created = await api.createIdentity(n, e, null);
        setChosenIdentityId(created.id);
      }
      setStep(2);
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  const onWorkspaceContinue = async () => {
    setBusy(true);
    setError(null);
    try {
      const ws = await createWorkspace(wsName.trim() || "Personal", wsColor);
      await setActiveWorkspaceId(ws.id);
      if (chosenIdentityId) {
        await api.setWorkspaceDefaultIdentity(ws.id, chosenIdentityId);
      }
      setStep(3);
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.screen}>
      <div className={styles.card}>
        <div className={styles.steps}>
          {[1, 2, 3].map((s) => (
            <span
              key={s}
              className={`${styles.stepDot} ${s === step ? styles.stepDotActive : ""} ${s < step ? styles.stepDotDone : ""}`}
            />
          ))}
        </div>

        {step === 1 && (
          <>
            <h1 className={styles.title}>Welcome to Gitsktop</h1>
            <p className={styles.sub}>
              Let's set up the identity you'll commit as. You can add or change
              accounts later in Preferences → Accounts.
            </p>
            <label className={styles.field}>
              <span className={styles.label}>Name</span>
              <input
                className={styles.input}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Jane Doe"
                spellCheck={false}
              />
            </label>
            <label className={styles.field}>
              <span className={styles.label}>Commit email</span>
              <input
                className={styles.input}
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="e.g. jane@example.com"
                spellCheck={false}
              />
            </label>
            <div className={styles.orRow}>
              <span className={styles.orLine} />
              or
              <span className={styles.orLine} />
            </div>
            <button
              type="button"
              className={styles.btn}
              onClick={() => openIdentities("accounts")}
            >
              Sign in to an account (GitHub, GitLab, Forgejo…)
            </button>
            {identityCount > 0 && (
              <div className={styles.note}>
                {identityCount} {identityCount === 1 ? "identity" : "identities"}{" "}
                ready. Continue to pick where your repos live.
              </div>
            )}
          </>
        )}

        {step === 2 && (
          <>
            <h1 className={styles.title}>Create a workspace</h1>
            <p className={styles.sub}>
              Workspaces group repos that share an identity — like "Personal" or
              "Day job". You can add more later.
            </p>
            <label className={styles.field}>
              <span className={styles.label}>Name</span>
              <input
                className={styles.input}
                value={wsName}
                onChange={(e) => setWsName(e.target.value)}
                placeholder="Personal"
                spellCheck={false}
              />
            </label>
            <div className={styles.field}>
              <span className={styles.label}>Colour</span>
              <div className={styles.swatches}>
                {COLORS.map((c) => (
                  <button
                    key={c}
                    type="button"
                    className={`${styles.swatch} ${c === wsColor ? styles.swatchActive : ""}`}
                    style={{ background: c }}
                    onClick={() => setWsColor(c)}
                    aria-label={`Colour ${c}`}
                  />
                ))}
              </div>
            </div>
          </>
        )}

        {step === 3 && (
          <>
            <h1 className={styles.title}>Add your first repository</h1>
            <p className={styles.sub}>
              Clone one, point at a folder you already have, or start fresh.
            </p>
            <div className={styles.cards}>
              <button type="button" className={styles.repoCard} onClick={openClone}>
                <span className={styles.repoCardTitle}>Clone a repository</span>
                <span className={styles.repoCardSub}>
                  From GitHub, GitLab, Codeberg, Gitea, or any git URL.
                </span>
              </button>
              <button
                type="button"
                className={styles.repoCard}
                onClick={openAddLocal}
              >
                <span className={styles.repoCardTitle}>
                  Add an existing local repository
                </span>
                <span className={styles.repoCardSub}>
                  Point Gitsktop at a folder that's already a git repo.
                </span>
              </button>
              <button
                type="button"
                className={styles.repoCard}
                onClick={openNewRepo}
              >
                <span className={styles.repoCardTitle}>Create a new repository</span>
                <span className={styles.repoCardSub}>
                  Name + README + .gitignore + license, in one step.
                </span>
              </button>
            </div>
          </>
        )}

        {error && <div className={styles.error}>{error}</div>}

        <div className={styles.footer}>
          <button type="button" className={styles.skip} onClick={() => void finish()}>
            Skip setup
          </button>
          <div className={styles.footerRight}>
            {step > 1 && (
              <button
                type="button"
                className={styles.btn}
                disabled={busy}
                onClick={() => setStep((s) => (s - 1) as Step)}
              >
                Back
              </button>
            )}
            {step === 1 && (
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary}`}
                disabled={busy}
                onClick={onIdentityContinue}
              >
                Continue
              </button>
            )}
            {step === 2 && (
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary}`}
                disabled={busy}
                onClick={onWorkspaceContinue}
              >
                Continue
              </button>
            )}
            {step === 3 && (
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary}`}
                disabled={busy}
                onClick={() => void finish()}
              >
                I'll add one later
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
