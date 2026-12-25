import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { api, parseAppError } from "../api";
import type { Uuid } from "../types";

/// One unit of work for the orchestrator. `kind: "clone"` runs `clone_repo`
/// then `add_repo_to_workspace`; `kind: "local"` skips straight to
/// `add_repo_to_workspace`.
export interface BulkAddRowInput {
  /** Stable unique id. Used as React key and as the orchestrator's lookup. */
  key: string;
  displayName: string;
  identityId: Uuid | null;
  source: BulkAddRowSource;
}

export type BulkAddRowSource =
  | {
      kind: "clone";
      /** Repo clone URL (https / ssh / scp-style). */
      url: string;
      /** Absolute final target path. The dialog precomputes this from
       *  `<parent>/<derived-name>` and applies the user's collision pick
       *  (skip / rename-to-N) before handing the row to the orchestrator. */
      targetDir: string;
    }
  | {
      kind: "local";
      /** Absolute path of an on-disk git repo to register. */
      path: string;
    };

/// One per-row status. The orchestrator drives the transitions.
export type BulkAddRowStatus =
  | "queued"
  | "cloning"
  | "registering"
  | "done"
  | "failed"
  | "cancelled"
  | "skipped"
  | "auth_paused"
  | "disk_paused";

export interface BulkAddRowState {
  status: BulkAddRowStatus;
  /** Set while a clone is in flight. Used for per-row cancel. */
  flowId?: string;
  /** Latest progress event for the active clone. */
  progress?: CloneProgressEvent | null;
  errorReason?: string;
  /** Classification of `failed` rows. Drives retry messaging + whether the
   *  identity / batch was paused. */
  errorKind?: "auth" | "disk" | "other";
  /** On success, the canonical absolute path that landed in the workspace. */
  canonicalPath?: string;
  /** True when `add_repo_to_workspace` was a no-op (the path was already
   *  registered in the target workspace). Surfaced as "(already in workspace)"
   *  in the UI rather than as an error. */
  alreadyInWorkspace?: boolean;
}

export type BulkAddBatchStatus = "idle" | "running" | "done";

export interface BulkAddOrchestrator {
  states: Map<string, BulkAddRowState>;
  batchStatus: BulkAddBatchStatus;
  pausedIdentities: Set<Uuid>;
  diskPaused: boolean;
  doneCount: number;
  failedCount: number;
  cancelledCount: number;
  inFlightCount: number;
  queuedCount: number;
  pausedCount: number;
  /** True if any row is in a non-terminal state. Drives the "Cancel N
   *  in-flight clones?" confirm on dialog close. */
  hasActiveWork: boolean;
  start: () => Promise<void>;
  cancelRow: (key: string) => Promise<void>;
  cancelAll: () => Promise<void>;
  retryRow: (key: string) => void;
  resumeIdentity: (identityId: Uuid) => void;
  resumeDisk: () => void;
}

interface CloneProgressEvent {
  flow_id: string;
  phase: string;
  overall_percent: number | null;
  phase_percent: number | null;
  value: number | null;
  total: number | null;
  bytes_per_sec_text: string | null;
  received_text: string | null;
  raw: string;
  error: string | null;
}

interface UseBulkAddOrchestratorArgs {
  workspaceId: Uuid;
  /** Identity assigned to each row's WorkspaceRepo entry. Almost always the
   *  same as each row's clone-time `identityId`; the bulk dialog passes the
   *  workspace's default when the user hasn't overridden. */
  identityOverrideId: Uuid | null;
  rows: BulkAddRowInput[];
  /** Audit-log batch boundaries. Disabled in tests. */
  audit?: boolean;
  /** Tagged audit context, e.g. "url"/"account"/"local". */
  auditMode?: string;
  maxConcurrency?: number;
}

const DEFAULT_MAX_CONCURRENCY = 3;

function classifyError(parsed: ReturnType<typeof parseAppError>): {
  kind: "auth" | "disk" | "other";
  reason: string;
} {
  if (parsed.kind === "git_auth" || parsed.kind === "api_auth") {
    return { kind: "auth", reason: parsed.raw || "Authentication failed" };
  }
  const msg =
    parsed.kind === "generic"
      ? parsed.message
      : parsed.kind === "not_a_git_repository"
        ? `Not a git repository: ${parsed.path}`
        : parsed.kind === "repo_path_missing"
          ? `Repository path not found: ${parsed.path}`
          : String(parsed);
  if (/no space left on device|enospc|disk full/i.test(msg)) {
    return { kind: "disk", reason: msg };
  }
  return { kind: "other", reason: msg };
}

/// Worker-loop orchestrator for the Bulk add dialog. Runs at most
/// `maxConcurrency` clones in parallel via `CloneRegistry`'s flow_id-keyed
/// design. Pauses queued rows for an identity when one of its clones fails
/// with auth; pauses the whole batch on disk-full. Per-row + batch cancel
/// surfaces both call `cancel_clone` for in-flight rows.
export function useBulkAddOrchestrator(
  args: UseBulkAddOrchestratorArgs,
): BulkAddOrchestrator {
  const {
    workspaceId,
    identityOverrideId,
    rows,
    audit = true,
    auditMode,
    maxConcurrency = DEFAULT_MAX_CONCURRENCY,
  } = args;

  // Canonical state lives in a ref so async callbacks read the latest values
  // without effect re-binds; the version counter triggers React renders.
  const statesRef = useRef<Map<string, BulkAddRowState>>(new Map());
  const flowToKeyRef = useRef<Map<string, string>>(new Map());
  const pausedIdentitiesRef = useRef<Set<Uuid>>(new Set());
  const diskPausedRef = useRef<boolean>(false);
  const batchStartedRef = useRef<boolean>(false);
  const batchFinishedRef = useRef<boolean>(false);
  const [version, setVersion] = useState(0);
  const bumpVersion = useCallback(() => setVersion((v) => v + 1), []);

  // Initialize per-row state when the input rows change.
  useEffect(() => {
    const next = new Map<string, BulkAddRowState>();
    for (const r of rows) {
      const existing = statesRef.current.get(r.key);
      next.set(r.key, existing ?? { status: "queued" });
    }
    statesRef.current = next;
    bumpVersion();
  }, [rows, bumpVersion]);

  // One persistent listener; demuxes by flow_id → row key.
  useEffect(() => {
    let unlisten: UnlistenFn | null = null;
    let cancelled = false;
    listen<CloneProgressEvent>("git:clone-progress", (evt) => {
      const key = flowToKeyRef.current.get(evt.payload.flow_id);
      if (!key) return;
      const cur = statesRef.current.get(key);
      if (!cur) return;
      // Only update progress on non-terminal phases; terminal handling
      // happens in the row's awaited cloneRepo promise.
      if (cur.status === "cloning") {
        statesRef.current.set(key, { ...cur, progress: evt.payload });
        bumpVersion();
      }
    })
      .then((u) => {
        if (cancelled) u();
        else unlisten = u;
      })
      .catch((e) => console.warn("[useBulkAddOrchestrator] listen failed", e));
    return () => {
      cancelled = true;
      if (unlisten) unlisten();
    };
  }, [bumpVersion]);

  const updateRow = useCallback(
    (key: string, patch: Partial<BulkAddRowState> | BulkAddRowState) => {
      const cur = statesRef.current.get(key);
      if (!cur) return;
      statesRef.current.set(key, { ...cur, ...patch });
      bumpVersion();
    },
    [bumpVersion],
  );

  const rowsByKey = useMemo(() => {
    const m = new Map<string, BulkAddRowInput>();
    for (const r of rows) m.set(r.key, r);
    return m;
  }, [rows]);

  // Refs that change frequently. processRow needs the latest input/identityOverrideId
  // without re-binding.
  const rowsByKeyRef = useRef(rowsByKey);
  rowsByKeyRef.current = rowsByKey;
  const workspaceIdRef = useRef(workspaceId);
  workspaceIdRef.current = workspaceId;
  const identityOverrideRef = useRef(identityOverrideId);
  identityOverrideRef.current = identityOverrideId;

  const maybeFinishBatch = useCallback(() => {
    if (batchFinishedRef.current) return;
    for (const st of statesRef.current.values()) {
      switch (st.status) {
        case "queued":
        case "cloning":
        case "registering":
        case "auth_paused":
        case "disk_paused":
          return;
        default:
          continue;
      }
    }
    batchFinishedRef.current = true;
    if (audit) {
      let ok = 0;
      let failed = 0;
      let cancelled = 0;
      for (const st of statesRef.current.values()) {
        if (st.status === "done") ok++;
        else if (st.status === "failed") failed++;
        else if (st.status === "cancelled") cancelled++;
      }
      api
        .appendAuditEvent(
          `bulk_add.finished ws=${workspaceIdRef.current} ok=${ok} failed=${failed} cancelled=${cancelled}`,
        )
        .catch(() => {});
    }
    bumpVersion();
  }, [audit, bumpVersion]);

  const processRow = useCallback(
    async (key: string) => {
      const row = rowsByKeyRef.current.get(key);
      if (!row) return;
      const flowId =
        crypto.randomUUID?.() ??
        `${Date.now()}-${Math.random().toString(36).slice(2)}`;

      if (row.source.kind === "clone") {
        flowToKeyRef.current.set(flowId, key);
        updateRow(key, { status: "cloning", flowId, progress: null });
        try {
          const canon = await api.cloneRepo(
            flowId,
            row.source.url,
            row.source.targetDir,
            row.identityId,
          );
          flowToKeyRef.current.delete(flowId);
          updateRow(key, {
            status: "registering",
            flowId: undefined,
            progress: undefined,
          });
          try {
            await api.addRepoToWorkspace(
              workspaceIdRef.current,
              canon,
              identityOverrideRef.current,
            );
            updateRow(key, {
              status: "done",
              canonicalPath: canon,
              // add_repo_to_workspace is silently idempotent; we can't tell
              // from its return whether the path was newly added or already
              // present. v1: never claim "already in workspace" for clone
              // rows (a fresh clone landing in the same dir as a previously-
              // registered path is vanishingly rare).
              alreadyInWorkspace: false,
            });
          } catch (e) {
            const parsed = parseAppError(e);
            const { kind, reason } = classifyError(parsed);
            updateRow(key, {
              status: "failed",
              errorKind: kind,
              errorReason: reason,
            });
          }
        } catch (e) {
          flowToKeyRef.current.delete(flowId);
          const parsed = parseAppError(e);
          const cancelledByUs =
            parsed.kind === "generic" && /clone cancelled/i.test(parsed.message);
          if (cancelledByUs) {
            updateRow(key, {
              status: "cancelled",
              flowId: undefined,
              progress: undefined,
            });
          } else {
            const { kind, reason } = classifyError(parsed);
            updateRow(key, {
              status: "failed",
              flowId: undefined,
              progress: undefined,
              errorKind: kind,
              errorReason: reason,
            });
            if (kind === "auth" && row.identityId) {
              pausedIdentitiesRef.current.add(row.identityId);
              // Flip every queued row sharing this identity to auth_paused
              // so the worker loop stops picking them up.
              for (const [k, st] of statesRef.current) {
                if (st.status !== "queued") continue;
                const peer = rowsByKeyRef.current.get(k);
                if (peer?.identityId === row.identityId) {
                  statesRef.current.set(k, { ...st, status: "auth_paused" });
                }
              }
              bumpVersion();
            } else if (kind === "disk") {
              diskPausedRef.current = true;
              for (const [k, st] of statesRef.current) {
                if (st.status === "queued") {
                  statesRef.current.set(k, { ...st, status: "disk_paused" });
                }
              }
              bumpVersion();
            }
          }
        }
      } else {
        // Local path — skip clone, just register.
        updateRow(key, { status: "registering" });
        try {
          await api.addRepoToWorkspace(
            workspaceIdRef.current,
            row.source.path,
            identityOverrideRef.current,
          );
          updateRow(key, {
            status: "done",
            canonicalPath: row.source.path,
            // Local mode can't tell from the response whether the path was
            // pre-existing. The LocalTab pre-filters its scan against the
            // workspace, so a row reaching here is almost certainly new.
            alreadyInWorkspace: false,
          });
        } catch (e) {
          const parsed = parseAppError(e);
          const { kind, reason } = classifyError(parsed);
          updateRow(key, {
            status: "failed",
            errorKind: kind,
            errorReason: reason,
          });
        }
      }
      // Route through ref to dodge stale-closure if deps shift later.
      scheduleRef.current();
      maybeFinishBatch();
    },
    [updateRow, bumpVersion, maybeFinishBatch],
  );

  // Hold a stable schedule reference so processRow can call it without
  // creating a circular dep through useCallback.
  const scheduleRef = useRef<() => void>(() => {});
  const schedule = useCallback(() => {
    if (!batchStartedRef.current) return;
    if (diskPausedRef.current) return;
    let running = 0;
    for (const st of statesRef.current.values()) {
      if (st.status === "cloning" || st.status === "registering") running++;
    }
    if (running >= maxConcurrency) return;
    // Iterate rows in their original input order so the UI matches.
    for (const row of rowsByKeyRef.current.values()) {
      if (running >= maxConcurrency) break;
      const st = statesRef.current.get(row.key);
      if (!st || st.status !== "queued") continue;
      if (row.identityId && pausedIdentitiesRef.current.has(row.identityId))
        continue;
      running++;
      // fire-and-forget — processRow drives its own state transitions.
      void processRow(row.key);
    }
  }, [maxConcurrency, processRow]);
  scheduleRef.current = schedule;

  const start = useCallback(async () => {
    if (batchStartedRef.current) return;
    batchStartedRef.current = true;
    batchFinishedRef.current = false;
    if (audit) {
      const count = rows.length;
      const mode = auditMode ?? "mixed";
      api
        .appendAuditEvent(
          `bulk_add.started ws=${workspaceIdRef.current} mode=${mode} count=${count}`,
        )
        .catch(() => {});
    }
    schedule();
    bumpVersion();
  }, [audit, auditMode, rows.length, schedule, bumpVersion]);

  const cancelRow = useCallback(
    async (key: string) => {
      const st = statesRef.current.get(key);
      if (!st) return;
      if (st.status === "cloning" && st.flowId) {
        try {
          await api.cancelClone(st.flowId);
        } catch (e) {
          console.warn("[useBulkAddOrchestrator] cancelClone failed", e);
        }
        // processRow's catch will mark it as cancelled when the clone_repo
        // promise rejects with "clone cancelled".
        return;
      }
      if (
        st.status === "queued" ||
        st.status === "auth_paused" ||
        st.status === "disk_paused"
      ) {
        updateRow(key, { status: "cancelled" });
        maybeFinishBatch();
      }
    },
    [updateRow, maybeFinishBatch],
  );

  const cancelAll = useCallback(async () => {
    // First, mark every non-running, non-terminal row as cancelled so the
    // worker loop won't pick them up.
    for (const [k, st] of statesRef.current) {
      if (
        st.status === "queued" ||
        st.status === "auth_paused" ||
        st.status === "disk_paused"
      ) {
        statesRef.current.set(k, { ...st, status: "cancelled" });
      }
    }
    bumpVersion();
    // Cancel every in-flight clone in parallel.
    const inflight: Array<{ key: string; flowId: string }> = [];
    for (const [k, st] of statesRef.current) {
      if (st.status === "cloning" && st.flowId) {
        inflight.push({ key: k, flowId: st.flowId });
      }
    }
    await Promise.all(
      inflight.map(({ flowId }) =>
        api.cancelClone(flowId).catch((e) => {
          console.warn("[useBulkAddOrchestrator] cancelClone failed", e);
        }),
      ),
    );
    maybeFinishBatch();
  }, [bumpVersion, maybeFinishBatch]);

  const retryRow = useCallback(
    (key: string) => {
      const st = statesRef.current.get(key);
      if (!st) return;
      if (
        st.status === "failed" ||
        st.status === "cancelled" ||
        st.status === "auth_paused" ||
        st.status === "disk_paused"
      ) {
        statesRef.current.set(key, { status: "queued" });
        batchFinishedRef.current = false;
        bumpVersion();
        schedule();
      }
    },
    [bumpVersion, schedule],
  );

  const resumeIdentity = useCallback(
    (identityId: Uuid) => {
      pausedIdentitiesRef.current.delete(identityId);
      for (const [k, st] of statesRef.current) {
        if (st.status !== "auth_paused") continue;
        const row = rowsByKeyRef.current.get(k);
        if (row?.identityId === identityId) {
          statesRef.current.set(k, { status: "queued" });
        }
      }
      batchFinishedRef.current = false;
      bumpVersion();
      schedule();
    },
    [bumpVersion, schedule],
  );

  const resumeDisk = useCallback(() => {
    diskPausedRef.current = false;
    for (const [k, st] of statesRef.current) {
      if (st.status === "disk_paused") {
        statesRef.current.set(k, { status: "queued" });
      }
    }
    batchFinishedRef.current = false;
    bumpVersion();
    schedule();
  }, [bumpVersion, schedule]);

  // Derived snapshot — recomputed on every render off the ref. Cheap (max
  // a few hundred rows in the worst case).
  const snapshot = useMemo(() => {
    let doneCount = 0;
    let failedCount = 0;
    let cancelledCount = 0;
    let inFlightCount = 0;
    let queuedCount = 0;
    let pausedCount = 0;
    for (const st of statesRef.current.values()) {
      switch (st.status) {
        case "done":
          doneCount++;
          break;
        case "failed":
          failedCount++;
          break;
        case "cancelled":
          cancelledCount++;
          break;
        case "cloning":
        case "registering":
          inFlightCount++;
          break;
        case "queued":
          queuedCount++;
          break;
        case "auth_paused":
        case "disk_paused":
          pausedCount++;
          break;
        case "skipped":
          break;
      }
    }
    const batchStatus: BulkAddBatchStatus = !batchStartedRef.current
      ? "idle"
      : batchFinishedRef.current
        ? "done"
        : "running";
    const hasActiveWork =
      batchStartedRef.current && inFlightCount + queuedCount + pausedCount > 0;
    return {
      doneCount,
      failedCount,
      cancelledCount,
      inFlightCount,
      queuedCount,
      pausedCount,
      batchStatus,
      hasActiveWork,
    };
    // Re-derive on every state change (version) and when rows change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version, rows]);

  return {
    states: statesRef.current,
    batchStatus: snapshot.batchStatus,
    pausedIdentities: pausedIdentitiesRef.current,
    diskPaused: diskPausedRef.current,
    doneCount: snapshot.doneCount,
    failedCount: snapshot.failedCount,
    cancelledCount: snapshot.cancelledCount,
    inFlightCount: snapshot.inFlightCount,
    queuedCount: snapshot.queuedCount,
    pausedCount: snapshot.pausedCount,
    hasActiveWork: snapshot.hasActiveWork,
    start,
    cancelRow,
    cancelAll,
    retryRow,
    resumeIdentity,
    resumeDisk,
  };
}
