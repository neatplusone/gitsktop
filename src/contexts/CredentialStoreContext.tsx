import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import type { ReactNode } from "react";
import { api } from "../api";
import type { CredentialStoreStatus, LinuxDistroInfo } from "../types";

interface CredentialStoreContextValue {
  status: CredentialStoreStatus | null;
  distro: LinuxDistroInfo | null;
  loading: boolean;
  /** Re-runs `precheck_credential_store`. Used after the user attempts an
   *  install or opens Seahorse so both the banner and AccountSignInModal
   *  see the new state simultaneously. */
  refresh: () => Promise<void>;
  /** True until the first probe finishes — used by the banner to avoid
   *  flashing on app launch. */
  initialProbeDone: boolean;
  /** Per-session banner dismissal. Resets on app restart by design — the
   *  cost of a silently-broken keyring is too high for a persistent
   *  "don't ask again" pref. */
  dismissed: boolean;
  dismiss: () => void;
}

const Ctx = createContext<CredentialStoreContextValue | null>(null);

export function CredentialStoreProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<CredentialStoreStatus | null>(null);
  const [distro, setDistro] = useState<LinuxDistroInfo | null>(null);
  const [loading, setLoading] = useState(false);
  const [initialProbeDone, setInitialProbeDone] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const inflightRef = useRef(false);

  const refresh = useCallback(async () => {
    if (inflightRef.current) return;
    inflightRef.current = true;
    setLoading(true);
    try {
      const s = await api.precheckCredentialStore();
      setStatus(s);
    } catch (e) {
      setStatus({ ok: false, reason: String(e) });
    } finally {
      setLoading(false);
      setInitialProbeDone(true);
      inflightRef.current = false;
    }
  }, []);

  // Initial probe + distro detection on mount.
  useEffect(() => {
    void refresh();
    api
      .detectLinuxDistro()
      .then((d) => setDistro(d))
      .catch(() => setDistro({ family: "unknown", id: "", pretty_name: "" }));
  }, [refresh]);

  // Re-probe when the window regains focus (the user may have unlocked
  // their keyring in another app). Throttled by `inflightRef`.
  useEffect(() => {
    const onFocus = () => {
      void refresh();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refresh]);

  return (
    <Ctx.Provider
      value={{
        status,
        distro,
        loading,
        refresh,
        initialProbeDone,
        dismissed,
        dismiss: () => setDismissed(true),
      }}
    >
      {children}
    </Ctx.Provider>
  );
}

export function useCredentialStore(): CredentialStoreContextValue {
  const v = useContext(Ctx);
  if (!v) {
    throw new Error(
      "useCredentialStore must be used inside <CredentialStoreProvider>"
    );
  }
  return v;
}
