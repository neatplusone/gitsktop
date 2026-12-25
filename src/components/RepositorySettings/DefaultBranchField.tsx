import { useEffect, useState } from "react";
import { api, appErrorMessage } from "../../api";
import { TextBox } from "../TextBox/TextBox";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import type { DefaultBranch } from "../../types";

/** Empty means ask the remote. `commitOn="blur"` because the value is trimmed and
 *  validated, and doing that per keystroke fights the typing. */
export function DefaultBranchField({ path }: { path: string }) {
  const { workspaces, refresh } = useWorkspaces();
  const stored =
    workspaces
      .flatMap((w) => w.repositories)
      .find((r) => r.path === path && r.settings.default_branch)?.settings.default_branch ?? "";
  const [resolved, setResolved] = useState<DefaultBranch | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .resolveDefaultBranch(path)
      .then((r) => !cancelled && setResolved(r))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [path, stored]);

  const save = (next: string) => {
    setError(null);
    api
      .setRepoDefaultBranch(path, next.trim() || null)
      .then(() => refresh())
      .catch((e) => setError(appErrorMessage(e)));
  };

  return (
    <div style={{ marginBottom: 12, fontSize: 12 }}>
      <label>
        Default branch{" "}
        <TextBox
          commitOn="blur"
          value={stored}
          onValueChange={save}
          placeholder={resolved?.branch ? `${resolved.branch} (from the remote)` : "Ask the remote"}
          spellCheck={false}
        />
      </label>
      {error && <div style={{ color: "var(--danger)" }}>{error}</div>}
    </div>
  );
}
