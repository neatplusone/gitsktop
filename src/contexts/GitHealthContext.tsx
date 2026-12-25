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
import type { GitProbeStatus, LinuxDistroInfo } from "../types";
import { lfsBlockedReason } from "../utils/lfs";

interface GitHealthContextValue {
  status: GitProbeStatus | null;
  distro: LinuxDistroInfo | null;
  loading: boolean;
  /** Re-runs `precheck_git`. Called after the install button finishes or
   *  the user manually clicks Re-check. */
  refresh: () => Promise<void>;
  /** True until the first probe finishes — used by the banner to avoid
   *  flashing on app launch. */
  initialProbeDone: boolean;
  /** Per-session banner dismissal. Resets on app restart by design — a
   *  missing git binary is severe enough that we want the banner back
   *  on next launch even after dismiss. */
  dismissed: boolean;
  dismiss: () => void;
  /** Why a feature is unavailable on this git, or null when it is fine.
   *  Returns null while the probe is still running and when the version did
   *  not parse — a control must not be disabled on a guess. */
  featureBlockedReason: (key: string) => string | null;
}

const Ctx = createContext<GitHealthContextValue | null>(null);

export function GitHealthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<GitProbeStatus | null>(null);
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
      const s = await api.precheckGit();
      setStatus(s);
    } catch (e) {
      setStatus({
        ok: false,
        version: null,
        reason: String(e),
        version_parts: null,
        too_old: false,
        min_version: "",
        unsupported: [],
        git_lfs_version: null,
      });
    } finally {
      setLoading(false);
      setInitialProbeDone(true);
      inflightRef.current = false;
    }
  }, []);

  // Initial probe + distro detection on mount. Distro detection is
  // already cached server-side (CredentialStoreContext also calls it)
  // so the second call is essentially free.
  useEffect(() => {
    void refresh();
    api
      .detectLinuxDistro()
      .then((d) => setDistro(d))
      .catch(() => setDistro({ family: "unknown", id: "", pretty_name: "" }));
  }, [refresh]);

  // Re-probe when the window regains focus — the user may have just
  // installed git from a terminal.
  useEffect(() => {
    const onFocus = () => {
      void refresh();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refresh]);

  const featureBlockedReason = useCallback(
    (key: string): string | null => {
      if (key === "lfs") return lfsBlockedReason(status);
      const f = status?.unsupported.find((u) => u.key === key);
      if (!f) return null;
      return `${f.label} need git ${f.needs} or newer. You have ${
        status?.version ?? "an older version"
      }.`;
    },
    [status]
  );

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
        featureBlockedReason,
      }}
    >
      {children}
    </Ctx.Provider>
  );
}

export function useGitHealth(): GitHealthContextValue {
  const v = useContext(Ctx);
  if (!v) {
    throw new Error("useGitHealth must be used inside <GitHealthProvider>");
  }
  return v;
}
