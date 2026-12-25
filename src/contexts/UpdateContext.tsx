import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import type { ReactNode } from "react";
import { api, appErrorMessage } from "../api";
import type { UpdateInfo, UpdaterStatus } from "../types";
import { usePreferences } from "./PreferencesContext";

/** First automatic check waits out startup; later ones are a long-running window. */
const FIRST_CHECK_MS = 15_000;
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;

interface UpdateValue {
  /** Null only while the first read is in flight. */
  status: UpdaterStatus | null;
  available: UpdateInfo | null;
  checking: boolean;
  installing: boolean;
  /** The last failure. Every failure lands here and on the banner: a check that
   *  died quietly is how an app ends up never updating with nobody knowing. */
  error: string | null;
  /** "You're up to date" for a check someone asked for. Null otherwise. */
  upToDate: boolean;
  check: (manual: boolean) => Promise<void>;
  install: () => Promise<void>;
  dismiss: () => void;
}

const Ctx = createContext<UpdateValue | null>(null);

export function UpdateProvider({ children }: { children: ReactNode }) {
  const { prefs, loading } = usePreferences();
  const [status, setStatus] = useState<UpdaterStatus | null>(null);
  const [available, setAvailable] = useState<UpdateInfo | null>(null);
  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [upToDate, setUpToDate] = useState(false);
  const inFlight = useRef(false);

  useEffect(() => {
    api
      .updaterStatus()
      .then(setStatus)
      .catch((e) =>
        setStatus({ state: "off", reason: `Couldn't read update status: ${appErrorMessage(e)}` })
      );
  }, []);

  const check = useCallback(async (manual: boolean) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setChecking(true);
    setError(null);
    setUpToDate(false);
    try {
      const found = await api.updaterCheck();
      setAvailable(found);
      setUpToDate(manual && found === null);
    } catch (e) {
      setError(appErrorMessage(e));
    } finally {
      inFlight.current = false;
      setChecking(false);
    }
  }, []);

  const install = useCallback(async () => {
    setInstalling(true);
    setError(null);
    try {
      await api.updaterInstall();
      // Reached only if the restart didn't happen.
    } catch (e) {
      setError(appErrorMessage(e));
    } finally {
      setInstalling(false);
    }
  }, []);

  const auto = status?.state === "ready" && !loading && prefs.update_check_automatically;
  useEffect(() => {
    if (!auto) return;
    const first = window.setTimeout(() => void check(false), FIRST_CHECK_MS);
    const every = window.setInterval(() => void check(false), CHECK_EVERY_MS);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(every);
    };
  }, [auto, check]);

  const dismiss = useCallback(() => {
    setAvailable(null);
    setError(null);
    setUpToDate(false);
  }, []);

  return (
    <Ctx.Provider
      value={{ status, available, checking, installing, error, upToDate, check, install, dismiss }}
    >
      {children}
    </Ctx.Provider>
  );
}

export function useUpdates(): UpdateValue {
  const v = useContext(Ctx);
  if (!v) throw new Error("useUpdates must be used inside UpdateProvider");
  return v;
}
