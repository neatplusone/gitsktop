import { BranchAccessNotice } from "./BranchAccessNotice";
import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { api } from "../../api";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import { useRepo, type CommitDraft } from "../../contexts/RepoContext";
import { usePreferences } from "../../contexts/PreferencesContext";
import { useToast } from "../../contexts/ToastContext";
import type {
  CommitSummary,
  EffectiveIdentity,
  HookBypass,
  HookFailure,
  Identity,
  PrecommitWarnings,
  WorkingChange,
} from "../../types";
import { Avatar } from "../Avatar/Avatar";
import { PrivateEmail } from "../PrivateEmail/PrivateEmail";
import { IdentityPickerDropdown } from "./IdentityPickerDropdown";
import { CoAuthorInput, type CoAuthor } from "./CoAuthorInput";
import {
  composeCommitMessage,
  parseCommitTemplate,
  splitCommitBody,
  formatCoAuthor,
} from "../../utils/commitMessage";
import { HookFailureDialog } from "../HookFailureDialog/HookFailureDialog";
import { useEmojiAutocomplete } from "./useEmojiAutocomplete";
import { ConfirmUndoCommitDialog } from "../ConfirmUndoCommitDialog/ConfirmUndoCommitDialog";
import { PrecommitWarningDialog } from "../PrecommitWarningDialog/PrecommitWarningDialog";
import { useUI } from "../../contexts/UIContext";
import { formatAbsolute, displayTime } from "../../utils/time";
import styles from "./CommitArea.module.css";
import { TextBox } from "../TextBox/TextBox";
import { clearHooksOnce, peekHooksOnce, subscribeHooksOnce, takeHooksOnce } from "../../utils/hooksOnce";

const SUMMARY_SOFT_LIMIT = 50;
const SUMMARY_HARD_LIMIT = 72;

function parseCoAuthors(input: string): string[] {
  return input
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((s) => /^[^<]+<[^>]+>$/.test(s));
}

/** The tip commit's message, split back into the fields it came from. */
function draftFromCommit(c: CommitSummary): CommitDraft {
  const split = splitCommitBody(c.body);
  return {
    summary: c.message.split(/\r?\n/, 1)[0] ?? "",
    description: split.description,
    coAuthors: split.coAuthors.map(formatCoAuthor).join("\n"),
  };
}

/** A commit as it was submitted. `amend` is the target object itself: identity
 * is what tells this amend from a later one of the same commit. */
interface SubmittedCommit {
  path: string;
  fields: CommitDraft;
  amend: { path: string; sha: string } | null;
  amending: boolean;
  preAmendDraft: CommitDraft | null;
}

/** The CommitArea on screen, if any. A tab flip remounts this component, so the
 * instance whose commit or undo is in flight may no longer be the one showing the
 * inputs, and its own refs can't say what's active any more. */
interface LiveCommitArea {
  repoPath: () => string | null;
  fields: () => CommitDraft;
  clearForCommit: () => void;
  forgetAmend: () => void;
}
let liveCommitArea: LiveCommitArea | null = null;

type PrecommitDecision = "cancel" | "commit" | "recheck";

function sameDraft(a: CommitDraft, b: CommitDraft): boolean {
  return (
    a.summary === b.summary &&
    a.description === b.description &&
    a.coAuthors === b.coAuthors
  );
}

function basename(p: string): string {
  const i = p.lastIndexOf("/");
  return i >= 0 ? p.slice(i + 1) : p;
}

function suggestedSummary(staged: WorkingChange[]): string | null {
  if (staged.length !== 1) return null;
  const c = staged[0];
  const newName = basename(c.path);
  if (c.kind === "untracked" || c.index_status === "A") {
    return `Create ${newName}`;
  }
  if (c.index_status === "D" || c.worktree_status === "D") {
    return `Delete ${newName}`;
  }
  if ((c.index_status === "R" || c.index_status === "C") && c.old_path) {
    const oldName = basename(c.old_path);
    if (oldName === newName) return `Move ${newName}`;
    return `Rename ${oldName} → ${newName}`;
  }
  return `Update ${newName}`;
}

export function CommitArea() {
  const { activeRepoPath, activeWorkspace } = useWorkspaces();
  const {
    changes,
    status,
    refreshAll,
    pendingCommitDraft,
    setPendingCommitDraft,
    commits,
    networkOp,
    setTab,
    amending,
    setAmending,
    commitDraftsRef,
    amendTargetRef,
  } = useRepo();
  const { prefs, updatePrefs } = usePreferences();
  const { showError, showGitError } = useToast();
  const [undoConfirmOpen, setUndoConfirmOpen] = useState(false);
  const [hooksArmed, setHooksArmed] = useState(peekHooksOnce());
  useEffect(() => subscribeHooksOnce(() => setHooksArmed(peekHooksOnce())), []);
  const [summary, setSummary] = useState("");
  const [description, setDescription] = useState("");
  const [coAuthorsRaw, setCoAuthorsRaw] = useState("");
  const [showDescription, setShowDescription] = useState(false);
  const [showCoAuthors, setShowCoAuthors] = useState(false);
  const [busy, setBusy] = useState(false);
  const [identity, setIdentity] = useState<Identity | null>(null);
  // Repo-level effective authorship identity (repo override → workspace
  // default). The baseline the avatar/line show when no one-time override is
  // picked — previously this was the workspace default only, so a persistent
  // repo override was invisible and the row disagreed with what got committed.
  const [repoBaseline, setRepoBaseline] = useState<EffectiveIdentity | null>(null);
  const [identityOverrideId, setIdentityOverrideId] = useState<string | null>(null);
  const [overrideIdentity, setOverrideIdentity] = useState<Identity | null>(null);
  const [allIdentities, setAllIdentities] = useState<Identity[]>([]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const { openIdentities } = useUI();
  const avatarRef = useRef<HTMLButtonElement | null>(null);

  // Resolve the workspace default identity.
  useEffect(() => {
    const idId = activeWorkspace?.default_identity_id;
    if (!idId) {
      setIdentity(null);
      return;
    }
    let cancelled = false;
    api
      .listIdentities()
      .then((list) => {
        if (!cancelled) setIdentity(list.find((i) => i.id === idId) ?? null);
      })
      .catch(() => setIdentity(null));
    return () => {
      cancelled = true;
    };
  }, [activeWorkspace?.default_identity_id]);

  // Resolve the repo-level effective authorship identity (repo override →
  // workspace default). Re-runs when the repo changes or its override changes.
  const activeRepoOverrideId =
    (activeRepoPath
      ? activeWorkspace?.repositories.find((r) => r.path === activeRepoPath)
      : undefined)?.identity_override_id ?? null;
  useEffect(() => {
    if (!activeRepoPath) {
      setRepoBaseline(null);
      return;
    }
    let cancelled = false;
    api
      .resolveEffectiveIdentity(activeRepoPath, null)
      .then((e) => {
        if (!cancelled) setRepoBaseline(e);
      })
      .catch(() => {
        if (!cancelled) setRepoBaseline(null);
      });
    return () => {
      cancelled = true;
    };
  }, [activeRepoPath, activeRepoOverrideId, activeWorkspace?.default_identity_id]);

  // Resolve the override identity when picked.
  useEffect(() => {
    if (!identityOverrideId) {
      setOverrideIdentity(null);
      return;
    }
    let cancelled = false;
    api.listIdentities().then((list) => {
      if (!cancelled) {
        setOverrideIdentity(list.find((i) => i.id === identityOverrideId) ?? null);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [identityOverrideId]);

  // All identities — used to seed the co-author autocomplete alongside the
  // repo's recent commit authors. Best-effort; failure just means fewer
  // suggestions (free-text entry still works).
  useEffect(() => {
    let cancelled = false;
    api
      .listIdentities()
      .then((list) => {
        if (!cancelled) setAllIdentities(list);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  // Persist the in-progress message per repo across History-tab flips and
  // repo switches (CommitArea unmounts on the former; on the latter it
  // stays mounted, so without the else-branch reset the previous repo's
  // text would bleed into the new one). Fields are read through a ref at
  // cleanup time so the effect only re-runs on repo change.
  //
  // An amend's message is the commit's, not a draft, and must never come back
  // as one. So while amending what gets saved is the draft from before the amend.
  // Edits made during an amend are lost on a tab flip; that is the accepted cost.
  const draftFieldsRef = useRef({ summary: "", description: "", coAuthors: "" });
  draftFieldsRef.current = {
    summary,
    description,
    coAuthors: coAuthorsRaw,
  };
  const amendingRef = useRef(amending);
  amendingRef.current = amending;
  // The draft to go back to when the amend ends.
  const preAmendDraftRef = useRef<CommitDraft | null>(null);
  // What a commit still in flight checks when it lands. Its handler's closure
  // describes the moment it was submitted, not now.
  const activeRepoPathRef = useRef(activeRepoPath);
  activeRepoPathRef.current = activeRepoPath;
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    const self: LiveCommitArea = {
      repoPath: () => activeRepoPathRef.current,
      fields: () => draftFieldsRef.current,
      clearForCommit: () => {
        setSummary("");
        setDescription("");
        setCoAuthorsRaw("");
        setShowDescription(false);
        setShowCoAuthors(false);
        setIdentityOverrideId(null);
        setSeedRequest((n) => n + 1);
      },
      forgetAmend: () => {
        preAmendDraftRef.current = null;
      },
    };
    liveCommitArea = self;
    return () => {
      if (liveCommitArea === self) liveCommitArea = null;
    };
  }, []);
  // ── Commit message template. Seeded only at the moments a form starts empty: a
  // repository opened with no draft, a commit landed, an amend ended. Never on
  // "the fields are empty", or deleting the template would bring it straight back.
  // A request rather than a call, so it runs after the render that cleared them.
  const [seedRequest, setSeedRequest] = useState(0);
  const seedTokenRef = useRef(0);
  // What the template put in the form, to tell it from something the user wrote.
  const templateSeedRef = useRef<CommitDraft | null>(null);
  const activeWorkspaceRef = useRef(activeWorkspace);
  activeWorkspaceRef.current = activeWorkspace;
  const isUntouchedSeed = (f: CommitDraft) =>
    !!templateSeedRef.current && sameDraft(templateSeedRef.current, f);
  useEffect(() => {
    if (seedRequest === 0) return;
    const path = activeRepoPathRef.current;
    if (!path) return;
    const token = ++seedTokenRef.current;
    const own = activeWorkspaceRef.current?.settings?.default_commit_template;
    const read: Promise<CommitDraft | null> = own?.trim()
      ? Promise.resolve(parseCommitTemplate(own, false))
      : api
          .gitCommitTemplate(path)
          .then((t) => (t ? parseCommitTemplate(t, true) : null))
          .catch(() => null);
    void read.then((draft) => {
      if (!draft || token !== seedTokenRef.current) return;
      if (!mountedRef.current || activeRepoPathRef.current !== path) return;
      if (amendingRef.current) return;
      // Whatever arrived while this was being read wins, typed or restored.
      const f = draftFieldsRef.current;
      if (f.summary || f.description || f.coAuthors) return;
      templateSeedRef.current = draft;
      applyDraft(draft);
    });
  }, [seedRequest]);

  const applyDraft = (d: CommitDraft | null) => {
    setSummary(d?.summary ?? "");
    setDescription(d?.description ?? "");
    setCoAuthorsRaw(d?.coAuthors ?? "");
    setShowDescription(!!d?.description);
    setShowCoAuthors(!!d?.coAuthors);
  };
  useEffect(() => {
    if (!activeRepoPath) return;
    const key = activeRepoPath;
    const stored = commitDraftsRef.current[key];
    const saved =
      stored && (stored.summary || stored.description || stored.coAuthors)
        ? stored
        : null;
    // Mounted mid-amend: back from the History tab, or sent here by its Amend.
    // On a repo switch `amending` is still the old repository's for this one
    // pass, which is why the target's path is checked rather than the flag alone.
    const tip = commits[0];
    const resuming =
      amendingRef.current && amendTargetRef.current?.path === key;
    preAmendDraftRef.current = resuming ? saved : null;
    templateSeedRef.current = null;
    seedTokenRef.current++;
    if (!resuming && !saved) setSeedRequest((n) => n + 1);
    applyDraft(
      resuming && tip?.sha === amendTargetRef.current?.sha
        ? draftFromCommit(tip)
        : saved
    );
    return () => {
      commitDraftsRef.current[key] = amendingRef.current
        ? preAmendDraftRef.current ?? { summary: "", description: "", coAuthors: "" }
        : // An untouched template isn't a draft. It's seeded afresh on the way back.
          isUntouchedSeed(draftFieldsRef.current)
          ? { summary: "", description: "", coAuthors: "" }
          : { ...draftFieldsRef.current };
    };
  }, [activeRepoPath, commitDraftsRef, amendTargetRef]);

  // Consume a one-shot draft pushed in by Undo (the prior commit's message).
  // Overwrites whatever is in the inputs — the user just clicked "undo this
  // commit," so we assume they want its message back to re-edit. Declared after
  // the restore above because both run on mount, and the last write wins: Amend
  // from the History tab mounts this component with a draft already waiting.
  useEffect(() => {
    if (!pendingCommitDraft) return;
    seedTokenRef.current++;
    setSummary(pendingCommitDraft.summary);
    setDescription(pendingCommitDraft.description);
    setCoAuthorsRaw(pendingCommitDraft.coAuthors);
    setShowDescription(pendingCommitDraft.description.length > 0);
    setShowCoAuthors(pendingCommitDraft.coAuthors.length > 0);
    setPendingCommitDraft(null);
  }, [pendingCommitDraft, setPendingCommitDraft]);

  // Clear the one-time override after a successful commit.
  const resetAfterCommit = () => {
    setSummary("");
    setDescription("");
    setCoAuthorsRaw("");
    setShowDescription(false);
    setShowCoAuthors(false);
    setIdentityOverrideId(null);
    if (activeRepoPath) delete commitDraftsRef.current[activeRepoPath];
  };

  const stagedChanges = useMemo(
    () =>
      changes.filter(
        (c) => c.kind === "staged" || c.kind === "staged_and_unstaged"
      ),
    [changes]
  );
  const stagedCount = stagedChanges.length;
  const placeholderSummary = useMemo(
    () => suggestedSummary(stagedChanges),
    [stagedChanges]
  );

  // Baseline = repo override → workspace default (from the backend resolver);
  // fall back to the workspace default while the resolve is in flight.
  const baselineIdentity = repoBaseline?.identity ?? identity;
  const repoOverrideActive =
    repoBaseline != null &&
    (repoBaseline.source === "repo_override" ||
      repoBaseline.source === "remote_override");
  // A one-time pick wins over the persistent baseline for the next commit.
  const effectiveIdentity = overrideIdentity ?? baselineIdentity;
  // Indicator precedence: one-time override, else persistent repo override,
  // else the plain workspace default.
  const showOneTimeOverride = !!identityOverrideId;
  const showRepoOverride = !showOneTimeOverride && repoOverrideActive;
  const coAuthors = parseCoAuthors(coAuthorsRaw);
  const effectiveSummary = summary.trim() || placeholderSummary || "";

  // `coAuthorsRaw` (newline-joined "Name <email>") stays the source of truth
  // so fullMessage and the undo round-trip are unchanged; the pill input just
  // sees a parsed view and serializes back on every edit.
  const coAuthorList = useMemo<CoAuthor[]>(
    () =>
      coAuthors.map((s) => {
        const m = s.match(/^([^<]+)<([^>]+)>$/);
        return { name: (m?.[1] ?? "").trim(), email: (m?.[2] ?? "").trim() };
      }),
    [coAuthorsRaw]
  );
  const setCoAuthorList = (next: CoAuthor[]) =>
    setCoAuthorsRaw(next.map((c) => `${c.name} <${c.email}>`).join("\n"));

  // Autocomplete pool: signed-in identities + recent commit authors, deduped
  // by email, excluding the person currently committing.
  const coAuthorSuggestions = useMemo<CoAuthor[]>(() => {
    const out: CoAuthor[] = [];
    const seen = new Set<string>();
    const selfEmail = effectiveIdentity?.email?.toLowerCase();
    const push = (name: string, email: string) => {
      const key = email.trim().toLowerCase();
      if (!name.trim() || !key || key === selfEmail || seen.has(key)) return;
      seen.add(key);
      out.push({ name: name.trim(), email: email.trim() });
    };
    for (const id of allIdentities) push(id.display_name, id.email);
    for (const c of commits) push(c.author_name, c.author_email);
    return out;
  }, [allIdentities, commits, effectiveIdentity]);

  const signOffOn = !!activeWorkspace?.settings?.sign_off;
  // Git would refuse this too: "You did not edit the message".
  const templateUnedited =
    !!summary.trim() &&
    !amending &&
    isUntouchedSeed({ summary, description, coAuthors: coAuthorsRaw });
  const summaryEmoji = useEmojiAutocomplete(summary, setSummary);
  const descriptionEmoji = useEmojiAutocomplete(description, setDescription);

  const tipCommit = commits[0] ?? null;

  // ── Amend mode ─────────────────────────────────────────────────────────
  // Unlike Undo, amending a *pushed* tip is allowed (with a force-push
  // warning) — GH Desktop parity. Note `git commit --amend` keeps the
  // original author; only the committer becomes the resolved identity.
  const canAmend =
    !!activeRepoPath &&
    !!status?.current_branch &&
    !status.detached_head &&
    !!tipCommit;
  const tipPushed = !!status?.upstream && (status?.ahead ?? 0) === 0;

  const enterAmendMode = () => {
    if (!tipCommit || !activeRepoPath) return;
    const { summary: s, description: d, coAuthors: c } = draftFieldsRef.current;
    preAmendDraftRef.current =
      (s || d || c) && !isUntouchedSeed({ summary: s, description: d, coAuthors: c })
        ? { summary: s, description: d, coAuthors: c }
        : null;
    setPendingCommitDraft(draftFromCommit(tipCommit));
    amendTargetRef.current = { path: activeRepoPath, sha: tipCommit.sha };
    setAmending(true);
    setTab("changes");
  };

  // Every way out of an amend ends here, so its message can't outlive it.
  const exitAmend = () => {
    setAmending(false);
    amendTargetRef.current = null;
    applyDraft(preAmendDraftRef.current);
    if (!preAmendDraftRef.current) setSeedRequest((n) => n + 1);
    preAmendDraftRef.current = null;
  };

  const stopAmending = () => {
    resetAfterCommit();
    exitAmend();
  };

  // If the tip changes underneath us (pull, undo, external commit), amending
  // would rewrite the wrong commit — drop out of the mode.
  useEffect(() => {
    if (!amending) return;
    const target = amendTargetRef.current;
    // Another repository's: RepoProvider's reset is about to clear the flag.
    if (target && target.path !== activeRepoPath) return;
    if (!target || (commits[0]?.sha ?? null) !== target.sha) exitAmend();
  }, [amending, commits, activeRepoPath]);

  const canUndoTip =
    !!activeRepoPath &&
    !!status &&
    !!status.current_branch &&
    !status.detached_head &&
    !!tipCommit &&
    (status.upstream === null || status.ahead > 0);
  const undoDisabled = busy || networkOp !== null;

  const runUndoTipCommit = async () => {
    if (!activeRepoPath || !canUndoTip || !tipCommit) return;
    setBusy(true);
    // As with a commit: the undo can land after the user has left. This closure
    // describes the moment it was asked for.
    const path = activeRepoPath;
    const amend = amending ? amendTargetRef.current : null;
    try {
      const undone = await api.undoTipCommit(path);
      // Undo's draft replaces the inputs. Leave the amend first, or the tip
      // moving would end it and put the pre-amend draft over that. An amend of
      // another repository, started since, isn't this undo's to end.
      if (amend && amendTargetRef.current === amend) {
        setAmending(false);
        amendTargetRef.current = null;
        preAmendDraftRef.current = null;
        liveCommitArea?.forgetAmend();
      }
      const split = splitCommitBody(undone.body);
      const draft: CommitDraft = {
        summary: undone.summary,
        description: split.description,
        coAuthors: split.coAuthors.map(formatCoAuthor).join("\n"),
      };
      if (liveCommitArea?.repoPath() === path) {
        setPendingCommitDraft(draft);
        setTab("changes");
      } else {
        // Nothing on screen is this repository's commit form. It comes back from
        // the saved draft, and the user isn't pulled away from where they went.
        commitDraftsRef.current[path] = draft;
      }
      await refreshAll();
    } catch (e) {
      showGitError(e);
    } finally {
      setBusy(false);
    }
  };

  const handleUndoTipCommit = async () => {
    if (!activeRepoPath || !canUndoTip || !tipCommit) return;
    // Match GH Desktop: skip the prompt entirely when the working tree is
    // clean — undo is low-friction in that case. When dirty, only warn if
    // the user hasn't opted out via the pref.
    const dirty = changes.length > 0;
    if (dirty && prefs.confirm_undo_commit) {
      setUndoConfirmOpen(true);
      return;
    }
    await runUndoTipCommit();
  };

  /** The saved draft is updated whatever is on screen, because it belongs to the
   * repository committed to. The inputs and the amend state are touched only if
   * they are still that commit's, or they'd take another repository's draft with
   * them. A remounted CommitArea isn't this instance, so the amend it resumed is
   * left to end on its own when the tip moves. */
  const finishCommit = (c: SubmittedCommit) => {
    const drafts = commitDraftsRef.current;
    if (c.amending) {
      // The amend's message went into the commit. The draft from before it stands.
      if (c.preAmendDraft) drafts[c.path] = c.preAmendDraft;
      else delete drafts[c.path];
      const sameAmend =
        mountedRef.current && !!c.amend && amendTargetRef.current === c.amend;
      if (sameAmend) {
        setIdentityOverrideId(null);
        exitAmend();
      }
      return;
    }
    if (drafts[c.path] && sameDraft(drafts[c.path], c.fields)) delete drafts[c.path];
    // Not `mountedRef`: after a tab flip and back, the inputs showing this message
    // belong to a newer instance that restored it from the saved draft.
    const live = liveCommitArea;
    if (live && live.repoPath() === c.path && sameDraft(live.fields(), c.fields)) {
      live.clearForCommit();
    }
  };

  // The open hook dialog, resolved true only by the click on Ignore. Leaving the
  // repository or the tab answers it false, in the effect below.
  const [hookFailure, setHookFailure] = useState<HookFailure | null>(null);
  const hookResolveRef = useRef<((ignore: boolean) => void) | null>(null);
  const answerHook = (ignore: boolean) => {
    const resolve = hookResolveRef.current;
    hookResolveRef.current = null;
    setHookFailure(null);
    resolve?.(ignore);
  };
  const askHook = (failure: HookFailure) =>
    new Promise<boolean>((resolve) => {
      hookResolveRef.current = resolve;
      setHookFailure(failure);
    });

  // Who the trailer names. Read now rather than from what's on screen, which can
  // still be the previous repository's while its resolve is in flight.
  const resolveSignOff = async (path: string) => {
    const who = identityOverrideId
      ? (await api.listIdentities()).find((i) => i.id === identityOverrideId)
      : (await api.resolveEffectiveIdentity(path, null)).identity;
    return who ? { name: who.display_name, email: who.email } : null;
  };

  // The open warning dialog. Leaving the repository or the tab answers it "cancel",
  // so the commit waiting on it can't carry on against somewhere else.
  const [precommitPrompt, setPrecommitPrompt] = useState<{
    path: string;
    warnings: PrecommitWarnings;
  } | null>(null);
  const precommitResolveRef = useRef<((d: PrecommitDecision) => void) | null>(null);
  const answerPrecommit = (d: PrecommitDecision) => {
    const resolve = precommitResolveRef.current;
    precommitResolveRef.current = null;
    setPrecommitPrompt(null);
    resolve?.(d);
  };
  const askPrecommit = (path: string, warnings: PrecommitWarnings) =>
    new Promise<PrecommitDecision>((resolve) => {
      precommitResolveRef.current = resolve;
      setPrecommitPrompt({ path, warnings });
    });
  // Bumped when the repository changes or the form goes away, so a warning probe
  // still running can't open its dialog over another repository, or with no dialog
  // left to answer it.
  const precommitGenRef = useRef(0);
  useEffect(() => {
    return () => {
      precommitGenRef.current++;
      precommitResolveRef.current?.("cancel");
      precommitResolveRef.current = null;
      setPrecommitPrompt(null);
      hookResolveRef.current?.(false);
      hookResolveRef.current = null;
      setHookFailure(null);
    };
  }, [activeRepoPath]);

  const handleCommit = async () => {
    // Message-only amends are legitimate — no staged-changes requirement.
    if (!activeRepoPath || !effectiveSummary) return;
    if (!amending && stagedCount === 0) return;
    if (templateUnedited) return;
    setBusy(true);
    // The hooks can run for minutes, and the user can leave. All of this is about
    // the repository and amend being submitted, and only `finishCommit` decides
    // what it may still touch.
    const submitted: SubmittedCommit = {
      path: activeRepoPath,
      fields: { ...draftFieldsRef.current },
      amend: amending ? amendTargetRef.current : null,
      amending,
      preAmendDraft: preAmendDraftRef.current,
    };
    // Pre-commit sanity: leftover conflict markers and >100MB files both
    // produce commits the user almost never wants (broken content /
    // provider-rejected pushes). Warn, don't block — "Commit anyway" is
    // one confirm away. Probe failures never stop a commit.
    // Track with LFS changes the index, so its answer is read again from the top.
    if (stagedCount > 0) {
      const precommitGen = precommitGenRef.current;
      for (;;) {
        let warnings: PrecommitWarnings | null = null;
        try {
          warnings = await api.precommitWarnings(activeRepoPath);
        } catch {
          // probe only — never block the commit on it
        }
        if (precommitGen !== precommitGenRef.current) {
          setBusy(false);
          return;
        }
        if (
          !warnings ||
          (warnings.conflict_marker_files.length === 0 &&
            warnings.oversized_files.length === 0)
        ) {
          break;
        }
        const decision = await askPrecommit(activeRepoPath, warnings);
        if (decision === "cancel") {
          setBusy(false);
          return;
        }
        if (decision === "commit") break;
      }
    }
    try {
      const signOff = signOffOn ? await resolveSignOff(submitted.path) : null;
      if (signOffOn && !signOff) {
        // A commit that's meant to be signed off mustn't quietly go in unsigned.
        showError("This workspace signs off commits, but no identity is set for this repository.");
        return;
      }
      const message = composeCommitMessage({
        summary: effectiveSummary,
        description,
        coAuthors,
        signOff,
      });
      // Every pass commits what this closure was submitted with. `bypass` starts
      // null and only the dialog's Ignore sets it, so it can't outlive this commit.
      let bypass: HookBypass | null = null;
      // "Run for next commit" from the hooks dialog. Spent by this attempt.
      const hooksOnce = takeHooksOnce(submitted.path, "commit");
      for (;;) {
        const outcome = await api.commit(
          submitted.path,
          message,
          submitted.amending,
          identityOverrideId,
          bypass,
          hooksOnce
        );
        const failure = outcome.hook_failure;
        if (!failure) {
          finishCommit(submitted);
          await refreshAll();
          return;
        }
        // The user has moved on, so nothing here is on screen to ask them about.
        // Skipping a hook is never offered for somewhere they've left.
        if (!mountedRef.current || activeRepoPathRef.current !== submitted.path) {
          showError(
            `The ${failure.hook} hook refused the commit in ${basename(submitted.path)}. Nothing was committed.`
          );
          return;
        }
        const ignore = await askHook(failure);
        if (
          !ignore ||
          (submitted.amending && amendTargetRef.current !== submitted.amend)
        ) {
          await refreshAll();
          return;
        }
        // An amend names the commit it set out to rewrite. The backend refuses if
        // HEAD isn't this any more, so the retry can't land on another commit.
        bypass = {
          hook: failure.hook,
          expected_head: submitted.amend?.sha ?? failure.head,
        };
      }
    } catch (e) {
      showGitError(e, { op: "commit" });
    } finally {
      setBusy(false);
    }
  };

  if (!activeRepoPath) return null;

  const branch = status?.current_branch ?? "HEAD";
  const canCommit =
    !busy &&
    !templateUnedited &&
    effectiveSummary.length > 0 &&
    (amending || stagedCount > 0);
  const summaryLen = summary.length;
  const summaryOverSoft = summaryLen > SUMMARY_SOFT_LIMIT;
  const summaryOverHard = summaryLen > SUMMARY_HARD_LIMIT;
  const commitLabel = busy
    ? amending
      ? "Amending…"
      : "Committing…"
    : amending
    ? "Amend last commit"
    : templateUnedited
    ? "Edit the template to commit"
    : stagedCount > 0
    ? `Commit ${stagedCount} ${stagedCount === 1 ? "file" : "files"} to ${branch}`
    : `No staged changes`;

  return (
    // Ctrl/Cmd+Enter commits from anywhere inside the form — the standard
    // muscle-memory shortcut. Scoped to the form (not window-level) so it
    // can't fire while typing in a filter box or a modal.
    <div
      className={styles.root}
      onKeyDown={(e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && canCommit) {
          e.preventDefault();
          void handleCommit();
        }
      }}
    >
      {amending && tipCommit && (
        <div className={styles.amendBanner} role="status">
          <div className={styles.amendText}>
            Amending <code>{tipCommit.short_sha}</code> — your staged changes
            and this message will replace the last commit.
            {tipPushed && (
              <div className={styles.amendWarn}>
                This commit has been pushed. Amending rewrites history — the
                next push will be a force push.
              </div>
            )}
          </div>
          <button
            type="button"
            className={styles.undoBtn}
            onClick={stopAmending}
            disabled={busy}
          >
            Stop amending
          </button>
        </div>
      )}
      <div className={styles.commitBlock}>
        <button
          ref={avatarRef}
          type="button"
          className={styles.avatarBtn}
          data-identity-picker-trigger
          onClick={() => setPickerOpen((v) => !v)}
          title={
            effectiveIdentity
              ? `Commit as ${effectiveIdentity.display_name} <${effectiveIdentity.email}>  ·  click to switch`
              : "No identity set — click to pick one"
          }
          aria-haspopup="menu"
          aria-expanded={pickerOpen}
        >
          <Avatar
            name={effectiveIdentity?.display_name ?? "?"}
            email={effectiveIdentity?.email}
            url={effectiveIdentity?.display_avatar_url}
            size={30}
          />
          <span
            className={`${styles.avatarIndicator} ${
              showOneTimeOverride
                ? styles.avatarIndicatorOverride
                : showRepoOverride
                ? styles.avatarIndicatorRepo
                : ""
            }`}
            aria-hidden="true"
            title={
              showOneTimeOverride
                ? "One-time override for this commit · click to change"
                : showRepoOverride
                ? "This repo's identity override · click to switch for this commit"
                : "Click to switch identity"
            }
          >
            <ChevronDown size={8} strokeWidth={1.6} aria-hidden="true" />
          </span>
        </button>
        <div className={styles.fields}>
          <div className={styles.summaryRow}>
            <TextBox
              className={styles.summary}
              data-commit-summary
              value={summary}
              onValueChange={setSummary}
              {...summaryEmoji.fieldProps}
              // No onEnter: plain Enter does nothing here on purpose, and
              // Ctrl/Cmd+Enter bubbles to the form wrapper above, which owns
              // the commit shortcut. TextBox forwards a modified Enter rather
              // than consuming it.
              placeholder={
                placeholderSummary ??
                (stagedCount > 0
                  ? "Summary (required)"
                  : "Stage changes above to commit")
              }
              disabled={busy}
              spellCheck
            />
            {summaryEmoji.popup}
            <span
              className={`${styles.summaryCount} ${
                summaryOverHard
                  ? styles.summaryCountWarn
                  : summaryOverSoft
                  ? styles.summaryCountWarn
                  : ""
              }`}
              title="Soft limit 50, hard limit 72 chars (git conventional)"
            >
              {summaryLen}/{SUMMARY_SOFT_LIMIT}
            </span>
          </div>
          {!showDescription && (
            <button
              type="button"
              className={styles.coauthorsToggle}
              onClick={() => setShowDescription(true)}
              disabled={busy}
            >
              + Add description
            </button>
          )}
          {showDescription && (
            <textarea
              className={styles.description}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              {...descriptionEmoji.fieldProps}
              placeholder="Description (optional, supports markdown)"
              disabled={busy}
              spellCheck
            />
          )}
          {descriptionEmoji.popup}
          {!showCoAuthors && (
            <button
              type="button"
              className={styles.coauthorsToggle}
              onClick={() => setShowCoAuthors(true)}
              disabled={busy}
            >
              + Add co-authors
            </button>
          )}
          {showCoAuthors && (
            <CoAuthorInput
              value={coAuthorList}
              onChange={setCoAuthorList}
              suggestions={coAuthorSuggestions}
              disabled={busy}
            />
          )}
        </div>
      </div>
      <div
        className={`${styles.identityLine} ${
          effectiveIdentity ? "" : styles.identityWarn
        }`}
      >
        {effectiveIdentity ? (
          <>
            <span
              className={
                showOneTimeOverride
                  ? styles.identityOverride
                  : showRepoOverride
                  ? styles.identityRepo
                  : ""
              }
            >
              {showOneTimeOverride
                ? "this commit · "
                : showRepoOverride
                ? "repo · "
                : ""}
              as{" "}
            </span>
            {effectiveIdentity.display_name} &lt;
            <PrivateEmail>{effectiveIdentity.email}</PrivateEmail>&gt;
            {effectiveIdentity.sign_commits && effectiveIdentity.signing_key && (
              <span
                title={`Signed with ${effectiveIdentity.signing_format.toUpperCase()} key ${effectiveIdentity.signing_key}`}
                style={{ marginLeft: 6 }}
                aria-label="commits will be signed"
              >
                🔒
              </span>
            )}
            {coAuthors.length > 0 && (
              <>
                {" "}
                · +{coAuthors.length}{" "}
                {coAuthors.length === 1 ? "co-author" : "co-authors"}
              </>
            )}
          </>
        ) : (
          "No identity — click the avatar to pick one"
        )}
      </div>
      {hooksArmed?.op === "commit" && hooksArmed.path === activeRepoPath && (
        <div className={styles.hint}>
          Hooks will run for this commit.{" "}
          <button type="button" className={styles.linkButton} onClick={clearHooksOnce}>
            Cancel
          </button>
        </div>
      )}
      {prefs.hint_mode && (
        <div className={styles.hint} title="hint mode is on">
          git commit
          {amending ? " --amend" : ""}
          {effectiveIdentity?.sign_commits && effectiveIdentity?.signing_key
            ? " -S"
            : ""}{" "}
          -m "{effectiveSummary.slice(0, 40) || "…"}"
          {coAuthors.length > 0 ? " (with Co-authored-by trailers)" : ""}
          {signOffOn ? " (with a Signed-off-by trailer)" : ""}
        </div>
      )}
      <button
        type="button"
        className={styles.button}
        onClick={handleCommit}
        disabled={!canCommit}
      >
        {commitLabel}
      </button>
      {activeRepoPath && status?.current_branch && (
        <BranchAccessNotice path={activeRepoPath} branch={status.current_branch} />
      )}
      {canAmend && !amending && (
        <button
          type="button"
          className={styles.coauthorsToggle}
          onClick={enterAmendMode}
          disabled={busy || networkOp !== null}
          title={`Amend ${tipCommit?.short_sha ?? ""} — reopen the last commit's message and fold staged changes into it`}
        >
          Amend last commit…
        </button>
      )}
      {canUndoTip && tipCommit && (
        <div className={styles.undoBlock} role="group" aria-label="Undo commit">
          <div className={styles.undoInfo}>
            <div
              className={styles.undoAgo}
              title={formatAbsolute(tipCommit.timestamp) ?? undefined}
            >
              Committed {displayTime(tipCommit.timestamp)}
            </div>
            <div
              className={styles.undoSummary}
              title={tipCommit.message}
            >
              {tipCommit.message.split(/\r?\n/, 1)[0] ?? ""}
            </div>
          </div>
          <button
            type="button"
            className={styles.undoBtn}
            onClick={handleUndoTipCommit}
            disabled={undoDisabled}
            title={
              undoDisabled
                ? "Undo is disabled while the repository is being updated"
                : `Undo ${tipCommit.short_sha} — local only, not pushed`
            }
          >
            Undo
          </button>
        </div>
      )}
      {!canUndoTip && tipPushed && tipCommit && !amending && (
        // Undo is deliberately unavailable once the tip is on the upstream —
        // it would rewrite history other people may already have. Saying so
        // beats hiding the affordance with no explanation, and points at the
        // operation that IS safe here.
        <div className={styles.undoBlock} role="note">
          <div className={styles.undoInfo}>
            <div
              className={styles.undoAgo}
              title={formatAbsolute(tipCommit.timestamp) ?? undefined}
            >
              Committed {displayTime(tipCommit.timestamp)}
            </div>
            <div className={styles.undoSummary}>
              Already pushed to {status?.upstream ?? "the upstream"} — undo
              would rewrite history others may have. Revert it from the
              History tab instead.
            </div>
          </div>
        </div>
      )}
      {pickerOpen && avatarRef.current && (
        <IdentityPickerDropdown
          anchor={avatarRef.current.getBoundingClientRect()}
          defaultId={activeWorkspace?.default_identity_id ?? null}
          baselineIdentity={baselineIdentity}
          baselineIsOverride={repoOverrideActive}
          selectedOverrideId={identityOverrideId}
          workspaceName={activeWorkspace?.name ?? ""}
          workspaceColor={activeWorkspace?.color ?? ""}
          workspaceLogo={activeWorkspace?.logo ?? null}
          onSelectOverride={setIdentityOverrideId}
          onManage={() => openIdentities()}
          onClose={() => setPickerOpen(false)}
        />
      )}
      {hookFailure && (
        <HookFailureDialog
          failure={hookFailure}
          onAbort={() => answerHook(false)}
          onIgnore={() => answerHook(true)}
        />
      )}
      {precommitPrompt && (
        <PrecommitWarningDialog
          repoPath={precommitPrompt.path}
          warnings={precommitPrompt.warnings}
          onCancel={() => answerPrecommit("cancel")}
          onCommitAnyway={() => answerPrecommit("commit")}
          onTracked={() => answerPrecommit("recheck")}
        />
      )}
      <ConfirmUndoCommitDialog
        open={undoConfirmOpen}
        commitSummary={
          tipCommit?.message.split(/\r?\n/, 1)[0] ?? ""
        }
        confirmEnabled={prefs.confirm_undo_commit}
        onConfirmEnabledChange={(next) => {
          // Persist the toggle eagerly so the next dirty undo respects it.
          updatePrefs({ confirm_undo_commit: next }).catch((e) =>
            console.error("[prefs] confirm_undo_commit save failed", e)
          );
        }}
        onCancel={() => setUndoConfirmOpen(false)}
        onContinue={() => {
          setUndoConfirmOpen(false);
          runUndoTipCommit();
        }}
      />
    </div>
  );
}
