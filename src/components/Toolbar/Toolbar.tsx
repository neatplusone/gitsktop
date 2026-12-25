import { useNetworkProgress } from "../../hooks/useNetworkProgress";
import { networkProgressLabel, networkProgressTitle } from "../../utils/networkProgress";
import { useEffect, useMemo, useRef, useState } from "react";
import { Archive, ArrowDown, ArrowUp, ChevronDown, GitBranch, RefreshCw, Upload } from "lucide-react";
import { api, isLocalOverwriteError } from "../../api";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import { useRepo } from "../../contexts/RepoContext";
import { usePreferences } from "../../contexts/PreferencesContext";
import { useUI } from "../../contexts/UIContext";
import { useToast } from "../../contexts/ToastContext";
import { BranchPopover } from "./BranchPopover";
import { commitDrag } from "../../utils/commitDrag";
import { RepoPopover } from "./RepoPopover";
import { StashPopover } from "./StashPopover";
import { OpenInBrowser } from "./OpenInBrowser";
import { PrIndicator } from "../PullRequests/PrIndicator";
import { PromptModal } from "../PromptModal/PromptModal";
import { SwitchBranchDialog } from "../SwitchBranchDialog/SwitchBranchDialog";
import { MergeDialog } from "../MergeDialog/MergeDialog";
import { StashViewerDialog } from "../StashViewerDialog/StashViewerDialog";
import { ConfirmDeleteBranchDialog } from "../ConfirmDeleteBranchDialog/ConfirmDeleteBranchDialog";
import type { BranchInfo, EffectiveIdentity, StashEntry } from "../../types";
import { validateRefName } from "../../utils/refName";
import { useLastFetchedSuffix } from "../../hooks/useLastFetchedSuffix";
import {
  advanceBranchWatch,
  findLeftStashes,
  friendlyStashError,
  type BranchWatch,
} from "../../utils/leftStash";
import styles from "./Toolbar.module.css";
import {
  expandBranchTemplate,
  slugifyBranchPart,
  todayStamp,
  userHandle,
} from "../../utils/branchTemplate";

const ICON_SIZE = 14;
const ICON_STROKE = 1.6;

/** "as Name (@account on host)" for the resolved push identity, or null. */
function formatPushAs(e: EffectiveIdentity | null): string | null {
  if (!e?.identity) return null;
  const acct = e.identity_account ? `@${e.identity_account}` : null;
  const loc =
    acct && e.identity_host
      ? `${acct} on ${e.identity_host}`
      : acct ?? e.identity_host ?? null;
  return `as ${e.identity.display_name}${loc ? ` (${loc})` : ""}`;
}

function basename(p: string) {
  const norm = p.replace(/[\\/]+$/, "");
  const idx = Math.max(norm.lastIndexOf("/"), norm.lastIndexOf("\\"));
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

function PushPullButton() {
  const { status, networkOp, doFetch, requestPull, doPush, hasRemote } = useRepo();
  const { activeRepoPath } = useWorkspaces();
  const progress = useNetworkProgress(activeRepoPath, networkOp !== null);
  const { openPublish } = useUI();
  const { prefs } = usePreferences();
  const lastFetchedSuffix = useLastFetchedSuffix(activeRepoPath, networkOp);

  // The identity that will actually authenticate the push to origin, so the
  // button can name it and flag a host mismatch before the user even clicks.
  const [pushIdentity, setPushIdentity] = useState<EffectiveIdentity | null>(
    null
  );
  useEffect(() => {
    if (!activeRepoPath) {
      setPushIdentity(null);
      return;
    }
    let cancelled = false;
    api
      .resolveEffectiveIdentity(activeRepoPath, "origin")
      .then((e) => {
        if (!cancelled) setPushIdentity(e);
      })
      .catch(() => {
        if (!cancelled) setPushIdentity(null);
      });
    return () => {
      cancelled = true;
    };
  }, [activeRepoPath, networkOp]);


  const pushAs = formatPushAs(pushIdentity);
  const pushMismatch = pushIdentity?.host_mismatch ?? false;
  const identityTitleSuffix = pushAs
    ? `\n${pushAs}${
        pushMismatch
          ? ` — ⚠ won't match origin (${pushIdentity?.remote_host ?? "?"})`
          : ""
      }`
    : "";
  const MismatchMark = () =>
    pushMismatch ? (
      <span
        className={styles.identityMismatch}
        title={`This identity authenticates to ${
          pushIdentity?.identity_host ?? "another host"
        }, but origin is ${pushIdentity?.remote_host ?? "a different host"}`}
        aria-label="identity host does not match origin"
      >
        ⚠
      </span>
    ) : null;

  if (networkOp !== null) {
    const label =
      networkOp === "fetch"
        ? "Fetching…"
        : networkOp === "pull"
        ? "Pulling…"
        : "Pushing…";
    return (
      <button
        type="button"
        className={styles.action}
        disabled
        title={networkProgressTitle(label, progress)}
      >
        <RefreshCw
          size={ICON_SIZE}
          strokeWidth={ICON_STROKE}
          className={styles.spin}
          aria-hidden="true"
        />
        <span>{networkProgressLabel(label, progress)}</span>
      </button>
    );
  }

  if (!status?.current_branch) {
    return (
      <button
        type="button"
        className={styles.action}
        disabled
        title="Detached HEAD"
      >
        <RefreshCw
          size={ICON_SIZE}
          strokeWidth={ICON_STROKE}
          aria-hidden="true"
        />
        <span>Detached</span>
      </button>
    );
  }

  if (!status.upstream) {
    // No remote at all → publish a new repo to a host (create + wire origin).
    if (hasRemote === false) {
      return (
        <button
          type="button"
          className={styles.action}
          title="Create a repository on a host and publish this one to it"
          onClick={() => activeRepoPath && openPublish(activeRepoPath)}
        >
          <Upload size={ICON_SIZE} strokeWidth={ICON_STROKE} aria-hidden="true" />
          <span>Publish repository</span>
        </button>
      );
    }
    // A remote exists but the branch has no upstream → plain push -u.
    return (
      <button
        type="button"
        className={styles.action}
        title={
          (prefs.hint_mode
            ? `git push -u --follow-tags origin ${status.current_branch}`
            : "Publish branch to origin") + identityTitleSuffix
        }
        onClick={doPush}
      >
        <Upload
          size={ICON_SIZE}
          strokeWidth={ICON_STROKE}
          aria-hidden="true"
        />
        <span>Publish</span>
        <MismatchMark />
      </button>
    );
  }

  if (status.behind > 0) {
    const diverged = status.ahead > 0;
    return (
      <button
          type="button"
          className={styles.action}
          title={
            (diverged
              ? `Diverged (↓${status.behind} ↑${status.ahead}) — pick how to reconcile`
              : prefs.hint_mode
              ? "git pull --autostash"
              : `Pull from ${status.upstream}`) + lastFetchedSuffix
          }
          onClick={() => void requestPull()}
        >
          <ArrowDown
            size={ICON_SIZE}
            strokeWidth={ICON_STROKE}
            aria-hidden="true"
          />
          <span>Pull</span>
          <span className={styles.actionCount}>
            ↓{status.behind}
            {status.ahead > 0 ? ` ↑${status.ahead}` : ""}
          </span>
        </button>
    );
  }

  if (status.ahead > 0) {
    return (
      <button
        type="button"
        className={styles.action}
        title={
          (prefs.hint_mode
            ? `git push --follow-tags (to ${status.upstream})`
            : `Push to ${status.upstream}`) +
          identityTitleSuffix +
          lastFetchedSuffix
        }
        onClick={doPush}
      >
        <ArrowUp
          size={ICON_SIZE}
          strokeWidth={ICON_STROKE}
          aria-hidden="true"
        />
        <span>Push</span>
        <span className={styles.actionCount}>↑{status.ahead}</span>
        <MismatchMark />
      </button>
    );
  }

  return (
    <button
      type="button"
      className={styles.action}
      title={
        (prefs.hint_mode ? "git fetch --all --tags --force" : "Fetch from all remotes") +
        lastFetchedSuffix
      }
      onClick={doFetch}
    >
      <RefreshCw
        size={ICON_SIZE}
        strokeWidth={ICON_STROKE}
        aria-hidden="true"
      />
      <span>Fetch</span>
    </button>
  );
}

/** Drop git's own "WIP on <branch>: " / "On <branch>: " lead-in from a
 *  stash message, so the rename field starts on the part the user wrote. */
function stripStashBranchPrefix(message: string): string {
  const m = /^(?:WIP on|On) [^:]+:\s*/.exec(message);
  return m ? message.slice(m[0].length) : message;
}

export function Toolbar() {
  const { activeRepoPath, activeWorkspace, workspaces } = useWorkspaces();
  // The repo's private exclude-from-commit list. Stashing has to leave those
  // files alone: they are parked in the working tree on purpose.
  const excludedPaths = useMemo(
    () =>
      activeWorkspace?.repositories.find((r) => r.path === activeRepoPath)
        ?.excluded_paths ?? [],
    [activeWorkspace, activeRepoPath]
  );
  const {
    status,
    stashes,
    refreshAll,
    refreshStashes,
    setTab,
    setPendingCommitDraft,
  } = useRepo();
  const { prefs } = usePreferences();
  const { branchActionRequest, clearBranchActionRequest } = useUI();
  const { showError, showGitError, showInfo } = useToast();
  const [branchOpen, setBranchOpen] = useState(false);
  const [repoOpen, setRepoOpen] = useState(false);
  const [stashOpen, setStashOpen] = useState(false);
  const [createBranchOpen, setCreateBranchOpen] = useState(false);
  // Null is HEAD. The label is for a commit, where the value alone is a bare sha.
  const [createBranchBase, setCreateBranchBase] = useState<string | null>(null);
  const [createBranchBaseLabel, setCreateBranchBaseLabel] = useState<string | null>(null);
  const {
    createBranchRequest,
    clearCreateBranchRequest,
    updateFromDefaultTick,
  } = useUI();
  const { updateFromDefault, branches: createBranchChoices } = useRepo();
  const [orphanBranchOpen, setOrphanBranchOpen] = useState(false);
  // Pre-fill for the create-branch prompt — set by BranchPopover's
  // create-from-filter CTA, cleared for the plain "+ Create new branch…".
  const [createBranchSeed, setCreateBranchSeed] = useState("");
  // Who {user} resolves to. The *effective* identity, not the workspace
  // default, so a repo with its own identity override names branches after
  // whoever will actually author the commits on them.
  const [branchUser, setBranchUser] = useState("");
  const [renameBranchFrom, setRenameBranchFrom] = useState<string | null>(null);
  const [deleteBranchTarget, setDeleteBranchTarget] = useState<BranchInfo | null>(
    null
  );
  const [stashPushOpen, setStashPushOpen] = useState(false);
  const [dirtySwitchTarget, setDirtySwitchTarget] = useState<string | null>(
    null
  );
  // Stash being inspected in the lifted StashViewerDialog.
  const [viewStash, setViewStash] = useState<StashEntry | null>(null);
  // Rename target. Lifted here rather than living in StashPopover so the
  // popover unmounts before the prompt opens — the modal-overlap rule.
  const [renameStash, setRenameStash] = useState<StashEntry | null>(null);

  // Branch pending a merge in the lifted MergeDialog + its in-flight flag.
  const [mergeTarget, setMergeTarget] = useState<string | null>(null);
  const [mergeBusy, setMergeBusy] = useState(false);
  const branchRef = useRef<HTMLButtonElement | null>(null);
  const openedByDragRef = useRef(false);
  // The drag that opened the list closes it, if it ends anywhere else.
  useEffect(() => {
    const onEnd = () => {
      if (openedByDragRef.current) setBranchOpen(false);
      openedByDragRef.current = false;
    };
    document.addEventListener("dragend", onEnd);
    return () => document.removeEventListener("dragend", onEnd);
  }, []);
  const repoRef = useRef<HTMLButtonElement | null>(null);
  const stashRef = useRef<HTMLButtonElement | null>(null);

  // Consume one-shot branch-action requests dispatched from the titlebar
  // Branch menu. "list" anchors BranchPopover to the toolbar branch pill —
  // delete + merge are picked from the list there.
  useEffect(() => {
    if (!branchActionRequest) return;
    // The repo list is the one of these that makes sense with no repo open.
    if (branchActionRequest === "repos") {
      setRepoOpen((v) => !v);
      clearBranchActionRequest();
      return;
    }
    if (!activeRepoPath) {
      clearBranchActionRequest();
      return;
    }
    switch (branchActionRequest) {
      case "create":
        setCreateBranchSeed("");
        setCreateBranchOpen(true);
        break;
      case "rename": {
        const cur = status?.current_branch;
        if (cur && !status?.detached_head) setRenameBranchFrom(cur);
        break;
      }
      case "list":
        setBranchOpen(true);
        break;
      case "orphan":
        setOrphanBranchOpen(true);
        break;
      case "stash":
        setStashPushOpen(true);
        break;
    }
    clearBranchActionRequest();
  }, [
    branchActionRequest,
    activeRepoPath,
    status?.current_branch,
    status?.detached_head,
    clearBranchActionRequest,
  ]);

  // Coming back to a branch with a stash "Leave on branch" made for it: offer it
  // back. Keyed on the status rather than on our own switch, so a terminal
  // checkout counts too.
  const branchWatchRef = useRef<BranchWatch>({ repo: null, branch: undefined });
  const offeredStashesRef = useRef(new Set<string>());
  const whereWeAreRef = useRef({ repo: activeRepoPath, branch: status?.current_branch });
  whereWeAreRef.current = { repo: activeRepoPath, branch: status?.current_branch };

  const restoreLeftStash = async (repo: string, branch: string, sha: string) => {
    const fresh = await api.getRepoStatus(repo).catch(() => null);
    if (
      whereWeAreRef.current.repo !== repo ||
      (fresh && fresh.current_branch !== branch)
    ) {
      showInfo(`You've moved on from ${branch}, so nothing was restored. The changes are still in the stash.`);
      return;
    }
    try {
      await api.restoreLeftStash(repo, sha, branch);
      await refreshAll();
      setTab("changes");
    } catch (e) {
      await refreshAll();
      showError(friendlyStashError(e));
    }
  };

  useEffect(() => {
    const { next, arrivedOn } = advanceBranchWatch(
      branchWatchRef.current,
      activeRepoPath,
      status?.current_branch
    );
    branchWatchRef.current = next;
    if (!arrivedOn || !activeRepoPath || status?.operation) return;
    const repo = activeRepoPath;
    api
      .listStashes(repo)
      .then((list) => {
        const now = whereWeAreRef.current;
        if (now.repo !== repo || now.branch !== arrivedOn) return;
        const matches = findLeftStashes(list, arrivedOn);
        const newest = matches[0];
        if (!newest || offeredStashesRef.current.has(newest.sha)) return;
        offeredStashesRef.current.add(newest.sha);
        const others = matches.length - 1;
        showInfo(
          `You left changes on ${arrivedOn}.` +
            (others > 0
              ? ` This restores the newest; ${others} older ${others === 1 ? "one is" : "ones are"} in the stash list.`
              : ""),
          {
            label: "Restore",
            onClick: () => void restoreLeftStash(repo, arrivedOn, newest.sha),
          }
        );
      })
      .catch(() => {
        // Only an offer. The stash list still has the entry.
      });
  }, [activeRepoPath, status?.current_branch]);

  // Run the dirty-tree-aware switch and translate the outcome. Only the
  // conflicted-pop case needs the user's attention — the changes are safe
  // in a stash and the conflicts land in the Changes list.
  const runDirtySwitch = async (target: string, action: "bring" | "leave") => {
    if (!activeRepoPath) return;
    try {
      const result = await api.switchBranchDirty(activeRepoPath, target, action);
      await refreshAll();
      if (result.outcome === "stashed_on_source") {
        showInfo(
          `Your changes are in a stash on ${status?.current_branch ?? "the previous branch"}. You'll be offered them back when you return to it.`
        );
      } else if (result.outcome === "carried_with_conflicts") {
        showError(
          `Some of your changes conflict with ${target}. The conflicts are in the Changes list; your original changes are also kept in a stash.`
        );
      }
    } catch (e) {
      showGitError(e, { prefix: "Couldn't switch branch" });
    }
  };

  // Execute the merge chosen in MergeDialog. `squash` runs `git merge
  // --squash` (stages the combined changes, seeds the commit area) — a plain
  // merge otherwise, with the same stash-and-retry recovery BranchPopover
  // used to carry when a dirty tree would be overwritten.
  const runMerge = async (squash: boolean) => {
    const target = mergeTarget;
    if (!activeRepoPath || !target || !status?.current_branch) return;
    setMergeBusy(true);
    try {
      if (squash) {
        const res = await api.mergeSquash(activeRepoPath, target);
        await refreshAll();
        if (res.already_up_to_date) {
          showError(
            `"${status.current_branch}" is already up to date with "${target}" — nothing to squash.`
          );
          return;
        }
        setPendingCommitDraft({
          summary: res.summary,
          description: res.description,
          coAuthors: "",
        });
        setTab("changes");
        if (res.conflicted) {
          showError(
            `Squashing "${target}" hit conflicts. Resolve them in the Changes list, then commit the staged result.`
          );
        }
        return;
      }
      // A merge stopped on a conflict is a pause, and the operation banner in
      // Changes has the next step. Only a merge that didn't start is an error.
      const recover = async (e: unknown) => {
        const fresh = await api.getRepoStatus(activeRepoPath).catch(() => null);
        await refreshAll();
        setTab("changes");
        if (!fresh?.operation) showGitError(e);
      };
      try {
        await api.mergeBranch(activeRepoPath, target, false);
        await refreshAll();
      } catch (e) {
        if (
          isLocalOverwriteError(e) &&
          window.confirm(
            `Your uncommitted changes would be overwritten by merging "${target}". ` +
              `Stash them, merge, then re-apply them on top?`
          )
        ) {
          try {
            await api.mergeBranch(activeRepoPath, target, false, true);
            await refreshAll();
          } catch (retryError) {
            await recover(retryError);
          }
        } else {
          await recover(e);
        }
      }
    } finally {
      setMergeBusy(false);
      setMergeTarget(null);
    }
  };

  // Rebase the current branch onto `onto`. Confirms with the replay count; a
  // conflict pauses the rebase for the continue/abort surface (Changes tab).
  const runRebase = async (onto: string) => {
    if (!activeRepoPath || !status?.current_branch) return;
    if (onto === status.current_branch) return;
    let count = 0;
    try {
      const shas = await api.revListPending(
        activeRepoPath,
        `${onto}..${status.current_branch}`
      );
      count = shas.length;
    } catch {
      // best-effort count only
    }
    const replay =
      count > 0
        ? `${count} commit${count === 1 ? "" : "s"} from "${status.current_branch}" will be replayed onto "${onto}" and get new SHAs.`
        : `This moves "${status.current_branch}" onto "${onto}".`;
    const ok = window.confirm(
      `Rebase "${status.current_branch}" onto "${onto}"?\n\n${replay}\n\n` +
        `If a commit conflicts, the rebase pauses so you can resolve it in the Changes list and continue.`
    );
    if (!ok) return;
    try {
      const res = await api.rebaseOnto(activeRepoPath, onto);
      await refreshAll();
      if (res.already_up_to_date) {
        showError(
          `"${status.current_branch}" is already based on "${onto}" — nothing to rebase.`
        );
      } else if (res.conflicted) {
        setTab("changes");
        showError(
          "The rebase hit a conflict. Resolve it in the Changes list, then continue the rebase."
        );
      }
    } catch (e) {
      showGitError(e, { prefix: "Couldn't rebase" });
    }
  };

  // BranchPopover reports a switch attempt with uncommitted changes. The
  // strategy pref decides: ask (dialog) or one of the always-* shortcuts.
  const handleDirtySwitchRequest = (target: string) => {
    switch (prefs.branch_switch_dirty_strategy) {
      case "always_bring":
        void runDirtySwitch(target, "bring");
        break;
      case "always_leave":
        void runDirtySwitch(target, "leave");
        break;
      default:
        setDirtySwitchTarget(target);
    }
  };

  // Resolved when the dialog opens rather than on every repo change: it is a
  // backend round trip, and it is only ever read by the template.
  useEffect(() => {
    if (!createBranchOpen || !activeRepoPath) return;
    let cancelled = false;
    api
      .resolveEffectiveIdentity(activeRepoPath, null)
      .then((e) => {
        if (!cancelled) setBranchUser(userHandle(e.identity));
      })
      .catch(() => {
        // No identity resolved is a legitimate answer, not an error worth a
        // toast: {user} collapses and the separator beside it goes with it.
        if (!cancelled) setBranchUser("");
      });
    return () => {
      cancelled = true;
    };
  }, [createBranchOpen, activeRepoPath]);

  /**
   * Apply the workspace's branch-name template to what the user typed.
   *
   * With no template this is the identity function, which is why every call
   * site can go through it unconditionally. See `utils/branchTemplate.ts` for
   * why this is a template rather than a script.
   */
  const applyBranchTemplate = (typed: string): string => {
    const template = activeWorkspace?.settings.branch_name_template?.trim();
    if (!template) return typed.trim();
    return expandBranchTemplate(template, {
      name: typed,
      user: branchUser,
      date: todayStamp(),
    });
  };

  // Requests from outside: the commit menu, the protected-branch notice. A base
  // chosen for one dialog must not stay behind for the next.
  useEffect(() => {
    if (!createBranchRequest) return;
    setCreateBranchBase(createBranchRequest.base);
    setCreateBranchBaseLabel(createBranchRequest.label);
    setCreateBranchSeed("");
    setCreateBranchOpen(true);
    clearCreateBranchRequest();
  }, [createBranchRequest, clearCreateBranchRequest]);

  // The menu asks; this end owns the merge dialog. The tick starts at its current
  // value so remounting the toolbar can't replay an old request.
  const handledUpdateTick = useRef(updateFromDefaultTick);
  useEffect(() => {
    if (handledUpdateTick.current === updateFromDefaultTick) return;
    handledUpdateTick.current = updateFromDefaultTick;
    // The merge dialog acts on whichever repository is active when it opens, so a
    // result for one the user has left must not open it.
    const asked = { ...whereWeAreRef.current };
    void updateFromDefault().then((target) => {
      const now = whereWeAreRef.current;
      if (target && now.repo === asked.repo && now.branch === asked.branch) {
        setMergeTarget(target);
      }
    });
  }, [updateFromDefaultTick, updateFromDefault]);

  useEffect(() => {
    setMergeTarget(null);
  }, [activeRepoPath]);

  const closeCreateBranch = () => {
    setCreateBranchOpen(false);
    setCreateBranchBase(null);
    setCreateBranchBaseLabel(null);
  };

  const handleCreateBranch = async (name: string) => {
    const base = createBranchBase;
    closeCreateBranch();
    if (!activeRepoPath || !name) return;
    try {
      await api.createBranch(activeRepoPath, name, base, true);
      await refreshAll();
    } catch (e) {
      showGitError(e, { prefix: "Couldn't create branch" });
    }
  };

  const handleCreateOrphan = async (name: string) => {
    setOrphanBranchOpen(false);
    if (!activeRepoPath || !name) return;
    try {
      await api.createOrphanBranch(activeRepoPath, name);
      await refreshAll();
    } catch (e) {
      // The dirty-tree refusal comes through here with a clear message.
      showGitError(e, { prefix: "Couldn't start orphan branch" });
    }
  };

  const handleRenameBranch = async (newName: string) => {
    const oldName = renameBranchFrom;
    setRenameBranchFrom(null);
    if (!activeRepoPath || !oldName || !newName || newName === oldName) return;
    try {
      await api.renameBranch(activeRepoPath, oldName, newName);
      await refreshAll();
    } catch (e) {
      showGitError(e, { prefix: "Couldn't rename branch" });
    }
  };

  const handleStashPush = async (message: string) => {
    setStashPushOpen(false);
    if (!activeRepoPath) return;
    try {
      // -u (include untracked). Every internal caller — dirty-branch switch,
      // checkout-with-stash — already passes true; this one did not, so the
      // button whose whole job is "give me a clean tree" left new files
      // behind. They then rode along to the next branch, where a commit
      // could land them under the wrong identity.
      const created = await api.stashPush(
        activeRepoPath,
        message || null,
        true,
        excludedPaths
      );
      await Promise.all([refreshAll(), refreshStashes()]);
      if (!created) {
        // The dialog promised a clean tree, so silence here would be a lie.
        // The reachable cause is the exclude list swallowing every change.
        showError(
          excludedPaths.length > 0
            ? "Nothing was stashed — every change is on this repository's excluded-files list, so it stays in the working tree."
            : "Nothing was stashed — git found no changes it could save."
        );
      }
    } catch (e) {
      showGitError(e, { prefix: "Couldn't stash" });
    }
  };

  // If there are no workspaces yet, the toolbar still offers the repo
  // switcher (so users can add their first repo from here too).
  const noWorkspaces = workspaces.length === 0;
  if (!activeRepoPath && !noWorkspaces) return null;

  const branchLabel = status?.detached_head
    ? "(detached)"
    : status?.current_branch ?? "—";

  const repoLabel = activeRepoPath ? basename(activeRepoPath) : "Pick a repository";

  return (
    <div className={styles.toolbar}>
      <button
        ref={repoRef}
        type="button"
        className={styles.repoChip}
        data-repo-chip
        title={activeRepoPath ?? "Pick or add a repository"}
        onClick={() => setRepoOpen((v) => !v)}
      >
        <span
          className={styles.repoIcon}
          style={{ background: activeWorkspace?.color ?? "var(--accent)" }}
        />
        <span>{repoLabel}</span>
        <ChevronDown
          className={styles.branchPillChevron}
          size={12}
          strokeWidth={1.6}
          aria-hidden="true"
        />
      </button>
      {activeRepoPath && (
        <button
          ref={branchRef}
          type="button"
          className={styles.branchPill}
          title="Current branch — click to switch or create"
          onClick={() => setBranchOpen((v) => !v)}
          // A commit dragged here opens the list, so it has branches to land on.
          onDragEnter={() => {
            if (!commitDrag.current() || branchOpen) return;
            openedByDragRef.current = true;
            setBranchOpen(true);
          }}
        >
          <GitBranch
            className={styles.branchPillIcon}
            size={12}
            strokeWidth={1.6}
            aria-hidden="true"
          />
          <span className={styles.branchName}>{branchLabel}</span>
          <ChevronDown
            className={styles.branchPillChevron}
            size={12}
            strokeWidth={1.6}
            aria-hidden="true"
          />
        </button>
      )}
      {activeRepoPath && (
        <button
          ref={stashRef}
          type="button"
          className={styles.branchPill}
          data-stash-trigger
          title={
            prefs.hint_mode
              ? "git stash list"
              : stashes.length > 0
              ? `${stashes.length} stash${stashes.length === 1 ? "" : "es"}`
              : "Stashes"
          }
          onClick={() => setStashOpen((v) => !v)}
        >
          <Archive
            className={styles.branchPillIcon}
            size={12}
            strokeWidth={1.6}
            aria-hidden="true"
          />
          <span className={styles.branchName}>
            Stashes{stashes.length > 0 ? ` · ${stashes.length}` : ""}
          </span>
          <ChevronDown
            className={styles.branchPillChevron}
            size={12}
            strokeWidth={1.6}
            aria-hidden="true"
          />
        </button>
      )}
      <div className={styles.spacer} />
      <PrIndicator />
      <OpenInBrowser />
      {activeRepoPath && <PushPullButton />}
      {branchOpen && branchRef.current && (
        <BranchPopover
          anchor={branchRef.current.getBoundingClientRect()}
          onClose={() => setBranchOpen(false)}
          onCreateNew={(seed) => {
            setCreateBranchSeed(seed ?? "");
            setCreateBranchOpen(true);
          }}
          onRequestRename={(name) => setRenameBranchFrom(name)}
          onRequestDelete={(b) => setDeleteBranchTarget(b)}
          onRequestDirtySwitch={handleDirtySwitchRequest}
          onRequestMerge={(name) => setMergeTarget(name)}
          onRequestRebase={(name) => void runRebase(name)}
        />
      )}
      <MergeDialog
        open={mergeTarget !== null}
        repoPath={activeRepoPath}
        targetBranch={mergeTarget ?? ""}
        currentBranch={status?.current_branch ?? "the current branch"}
        busy={mergeBusy}
        onMerge={() => void runMerge(false)}
        onSquash={() => void runMerge(true)}
        onCancel={() => setMergeTarget(null)}
      />
      <SwitchBranchDialog
        open={dirtySwitchTarget !== null}
        sourceBranch={status?.current_branch ?? "the current branch"}
        targetBranch={dirtySwitchTarget ?? ""}
        onChoose={(action) => {
          const target = dirtySwitchTarget;
          setDirtySwitchTarget(null);
          if (target) void runDirtySwitch(target, action);
        }}
        onCancel={() => setDirtySwitchTarget(null)}
      />
      <ConfirmDeleteBranchDialog
        open={deleteBranchTarget !== null}
        repoPath={activeRepoPath}
        branch={deleteBranchTarget}
        onClose={() => setDeleteBranchTarget(null)}
        onDone={() => {
          void refreshAll();
        }}
      />
      <PromptModal
        open={createBranchOpen}
        title="Create a new branch"
        message={
          activeWorkspace?.settings.branch_name_template?.trim()
            ? `Switches to the new branch. This workspace shapes new branch names as ${activeWorkspace.settings.branch_name_template.trim()}.`
            : "Switches to the new branch."
        }
        extra={
          <label className={styles.branchBase}>
            Start from{" "}
            <select
              aria-label="Start from"
              value={createBranchBase ?? ""}
              onChange={(e) => {
                setCreateBranchBase(e.target.value || null);
                setCreateBranchBaseLabel(null);
              }}
            >
              <option value="">Current HEAD</option>
              {createBranchBaseLabel && createBranchBase && (
                <option value={createBranchBase}>{createBranchBaseLabel}</option>
              )}
              {createBranchChoices.map((b) => (
                <option key={b.name} value={b.name}>
                  {b.name}
                </option>
              ))}
            </select>
          </label>
        }
        placeholder="e.g. feat/some-thing"
        initialValue={createBranchSeed}
        submitLabel="Create branch"
        // Validate the name git will actually see, not the fragment typed —
        // a template can introduce characters of its own, and an error about
        // the typed text would point at the wrong thing. The two guards are
        // both about the template being able to produce a valid-looking name
        // from nothing: `feature/{user}/{name}` with an empty name expands to
        // `feature/alice`, which passes check-ref-format and would silently
        // create a branch nobody asked for.
        validate={(v) => {
          if (!v.trim()) return "Branch name is required.";
          // Checked on the slug rather than on the expansion, because the
          // expansion can be valid while the typed part vanishes: with
          // `feature/{user}/{name}`, typing "---" slugifies to nothing and
          // leaves `feature/alice`, which passes check-ref-format and would
          // silently create a branch nobody asked for.
          const template = activeWorkspace?.settings.branch_name_template?.trim();
          if (template && !slugifyBranchPart(v)) {
            return "That name has no characters git can use in a branch.";
          }
          return validateRefName(applyBranchTemplate(v), "branch");
        }}
        hint={(v) => {
          const resolved = applyBranchTemplate(v) || "<name>";
          if (prefs.hint_mode) {
            return `git switch -c ${resolved}${createBranchBase ? ` ${createBranchBase}` : ""}`;
          }
          // Without hint mode the resolved name is still shown whenever a
          // template is in play: a dialog that silently creates something
          // other than what was typed has to say so.
          return activeWorkspace?.settings.branch_name_template?.trim()
            ? resolved
            : null;
        }}
        onSubmit={(v) => void handleCreateBranch(applyBranchTemplate(v))}
        onCancel={closeCreateBranch}
      />
      <PromptModal
        open={orphanBranchOpen}
        title="Start a new orphan branch"
        message="Creates a branch with no history — a fresh, disconnected root. Tracked files are cleared from the working tree (they stay safe on your other branches); untracked files remain. Your first commit here starts a brand-new history. Requires a clean working tree."
        placeholder="e.g. gh-pages"
        submitLabel="Start orphan branch"
        validate={(v) => validateRefName(v, "branch")}
        hint={
          prefs.hint_mode
            ? (v) => `git switch --orphan ${v.trim() || "<name>"}`
            : undefined
        }
        onSubmit={handleCreateOrphan}
        onCancel={() => setOrphanBranchOpen(false)}
      />
      <PromptModal
        open={renameBranchFrom !== null}
        title={`Rename branch "${renameBranchFrom ?? ""}"`}
        message="The branch is renamed in place. If it's the current branch, HEAD follows automatically."
        placeholder="New branch name"
        initialValue={renameBranchFrom ?? ""}
        submitLabel="Rename"
        validate={(v) =>
          v.trim() === renameBranchFrom
            ? "Pick a different name"
            : validateRefName(v, "branch")
        }
        hint={
          prefs.hint_mode && renameBranchFrom
            ? (v) =>
                `git branch -m ${renameBranchFrom} ${v.trim() || "<new>"}`
            : undefined
        }
        onSubmit={handleRenameBranch}
        onCancel={() => setRenameBranchFrom(null)}
      />
      {repoOpen && repoRef.current && (
        <RepoPopover
          anchor={repoRef.current.getBoundingClientRect()}
          onClose={() => setRepoOpen(false)}
        />
      )}
      {stashOpen && stashRef.current && (
        <StashPopover
          anchor={stashRef.current.getBoundingClientRect()}
          onClose={() => setStashOpen(false)}
          onCreateNew={() => setStashPushOpen(true)}
          onRequestView={(s) => setViewStash(s)}
          onRequestRename={(s) => setRenameStash(s)}
        />
      )}
      <PromptModal
        open={renameStash !== null}
        title="Rename stash"
        message="git has no rename, so this re-stores the entry under a new message and drops the old one. The stash keeps its contents and moves to the top of the list."
        placeholder="What is in this stash?"
        // Seed with just the user-facing part. The raw list message for an
        // unrenamed stash is "On <branch>: <msg>", and storing that back
        // would leave a branch chip that is only the user's own text.
        initialValue={stripStashBranchPrefix(renameStash?.message ?? "")}
        submitLabel="Rename"
        validate={(v) => (v.trim() ? null : "A message is required")}
        hint={
          prefs.hint_mode && renameStash
            ? (v) =>
                (renameStash.idx === 0
                  ? // The top entry is already refs/stash, so `store` would
                    // be a no-op — it has to be dropped first.
                    `git stash drop stash@{0} && git stash store -m "${v.trim() || "<message>"}" ${renameStash.sha.slice(0, 7)}`
                  : `git stash store -m "${v.trim() || "<message>"}" ${renameStash.sha.slice(0, 7)} && git stash drop stash@{${renameStash.idx + 1}}`)
            : undefined
        }
        onSubmit={async (message) => {
          const target = renameStash;
          setRenameStash(null);
          if (!activeRepoPath || !target) return;
          try {
            await api.stashRename(activeRepoPath, target.sha, message);
            await refreshStashes();
          } catch (e) {
            showGitError(e, { prefix: "Couldn't rename stash" });
          }
        }}
        onCancel={() => setRenameStash(null)}
      />
      <StashViewerDialog
        stash={viewStash}
        repoPath={activeRepoPath}
        onClose={() => setViewStash(null)}
        onChanged={refreshAll}
      />
      <PromptModal
        open={stashPushOpen}
        title="Stash current changes"
        message={
          excludedPaths.length > 0
            ? `Saves your working-tree changes — including untracked files — to a stash and reverts the working tree to HEAD. The ${excludedPaths.length} excluded ${excludedPaths.length === 1 ? "file stays" : "files stay"} in the working tree.`
            : "Saves your working-tree changes — including untracked files — to a stash and reverts the working tree to HEAD."
        }
        placeholder="Optional message — describes the stash"
        submitLabel="Stash"
        validate={() => null}
        hint={
          prefs.hint_mode
            ? (v) =>
                (() => {
                  const base = v.trim()
                    ? `git stash push -u -m "${v.trim()}"`
                    : "git stash push -u";
                  if (excludedPaths.length === 0) return base;
                  return `${base} -- . ${excludedPaths
                    .map((p) => `':(exclude)${p}'`)
                    .join(" ")}`;
                })()
            : undefined
        }
        onSubmit={handleStashPush}
        onCancel={() => setStashPushOpen(false)}
      />
    </div>
  );
}
