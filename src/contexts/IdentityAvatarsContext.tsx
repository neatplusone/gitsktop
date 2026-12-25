import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
} from "react";
import type { ReactNode } from "react";
import { api } from "../api";

/** Maps a commit-author email to a profile-picture URL, sourced from the
 *  signed-in identities (each stores `display_avatar_url` keyed by its commit
 *  email). Commit history shows git author metadata — name/email, not an
 *  Identity — so this lets the user's own commits render their real avatar
 *  while unknown authors fall back to initials. */
type AvatarLookup = (email: string | null | undefined) => string | null;

const Ctx = createContext<AvatarLookup>(() => null);

export function IdentityAvatarsProvider({ children }: { children: ReactNode }) {
  const [map, setMap] = useState<Map<string, string>>(new Map());

  const reload = useCallback(() => {
    api
      .listIdentities()
      .then((ids) => {
        const m = new Map<string, string>();
        for (const id of ids) {
          if (id.display_avatar_url && id.email) {
            m.set(id.email.toLowerCase(), id.display_avatar_url);
          }
        }
        setMap(m);
      })
      .catch(() => {
        /* best-effort: avatars just fall back to initials */
      });
  }, []);

  // Load on mount, and refresh on window focus so a sign-in done elsewhere
  // (Identities modal, sign-in flow) is reflected without a reload.
  useEffect(() => {
    reload();
    const onFocus = () => reload();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [reload]);

  const lookup = useCallback<AvatarLookup>(
    (email) => (email ? map.get(email.toLowerCase()) ?? null : null),
    [map]
  );

  return <Ctx.Provider value={lookup}>{children}</Ctx.Provider>;
}

/** Returns a function mapping an author email → avatar URL (or null). */
export function useAvatarUrlForEmail(): AvatarLookup {
  return useContext(Ctx);
}
