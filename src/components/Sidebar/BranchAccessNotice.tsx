import { useEffect, useState } from "react";
import { api } from "../../api";
import { useUI } from "../../contexts/UIContext";
import { branchAccessNotice } from "../../utils/branchAccess";
import type { BranchAccess } from "../../types";

/** Same soft-fail posture as the visibility badges: no account or no answer shows
 *  nothing. Asked once per repository and branch, since permissions rarely move and
 *  this runs while someone is typing a commit message. */
export function BranchAccessNotice({
  path,
  branch,
}: {
  path: string;
  branch: string;
}) {
  const [access, setAccess] = useState<BranchAccess | null>(null);
  const { requestCreateBranch } = useUI();

  useEffect(() => {
    setAccess(null);
    let cancelled = false;
    api
      .getBranchAccess(path, branch)
      .then((a) => !cancelled && setAccess(a))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [path, branch]);

  const notice = branchAccessNotice(access, branch);
  if (!notice) return null;
  return (
    <div role="note" style={{ fontSize: 11, color: "var(--text-muted)", padding: "4px 0" }}>
      {notice}{" "}
      <button
        type="button"
        onClick={() => requestCreateBranch(null, null)}
        style={{ background: "none", border: "none", padding: 0, color: "var(--accent)", cursor: "pointer", font: "inherit" }}
      >
        New branch
      </button>
    </div>
  );
}
