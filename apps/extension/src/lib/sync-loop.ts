import type { SyncOperation } from "@syncer/shared";
import { buildMirrorTree, type MirrorBuildResult } from "./tree-mirror";
import { pullOperations, pushOperations, pairDevice, ApiError } from "./api-client";
import { mergeLiveTree, adoptExistingBookmarks, applyRemoteOperation, deferredLimitReached } from "./applier";
import { getBrowserAdapter } from "../adapters";
import { serialize, resetAppliedTracking } from "./loop-guard";
import { hasPendingTabs, loadState, defaultState, DEFAULT_API_URL, connected, saveState, updateState, type SyncState } from "./storage";
import { applyOperation, createEmptyTree, type Tree } from "@syncer/sync";

const PULL_PAGE_LIMIT = 200;
const PULL_PAGE_SAFETY = 25;

// Keep Neon HTTP subrequests bounded per Worker invocation.
const PUSH_BATCH = 5;

export interface CycleResult {
  ok: boolean;
  error?: string;
  pushed: number;
  pulled: number;
}

export interface CycleOptions {
  /** Bypass the backoff cooloff (manual "Sync now", connect flow). */
  force?: boolean;
}

const BACKOFF_MS = 90_000;

async function initialMerge(state: SyncState): Promise<void> {
  const tree = createEmptyTree();
  let cursor = 0;
  for (;;) {
    const page = await pullOperations(state, cursor, PULL_PAGE_LIMIT);
    for (const op of page.operations) {
      if (op.userId !== state.userId || applyOperation(tree, op).status === "deferred") {
        throw new Error("Incomplete remote history");
      }
    }
    if (page.hasMore && page.cursor <= cursor) throw new Error("Invalid pull cursor");
    cursor = page.cursor;
    if (!page.hasMore) break;
  }

  // Commit mappings, cursor and outbound creates together. If interrupted,
  // the next attempt matches any browser writes already made.
  const draft = structuredClone(state);
  for (const node of tree.values()) {
    if (node.deleted) draft.deletedIds[node.id] = true;
  }
  draft.rootMapping = await getBrowserAdapter().resolveRoots();
  if (Object.values(draft.rootMapping).some((id) => !id)) throw new Error("Missing bookmark root");
  await mergeLiveTree(draft, tree);
  await adoptExistingBookmarks(draft, draft.userId!, draft.deviceId!);
  draft.lastCursor = cursor;
  draft.merging = false;
  await saveState(draft);
}

export function runSyncCycle(options: CycleOptions = {}): Promise<CycleResult> {
  return serialize(() => cycle(options));
}

async function cycle(options: CycleOptions): Promise<CycleResult> {
  const preflight = await loadState();
  if (
    !options.force &&
    preflight.nextAttemptAt !== undefined &&
    Date.now() < preflight.nextAttemptAt
  ) {
    return { ok: false, error: "backing off", pushed: 0, pulled: 0 };
  }

  resetAppliedTracking();

  let pushed = 0;
  let pulled = 0;

  try {
    const initialState = await loadState();
    if (!connected(initialState)) {
      return { ok: false, error: "not configured", pushed: 0, pulled: 0 };
    }

    await updateState((current) => {
      current.status = "syncing";
      current.lastError = undefined;
    });

    if (initialState.merging) await initialMerge(initialState);
    pushed = await pushPending();

    const pullOutcome = await pullAndApply();

    await updateState((current) => {
      current.status = "idle";
      current.lastSyncAt = Date.now();
      current.nextAttemptAt = undefined;
      if (pullOutcome.error) current.lastError = pullOutcome.error;
    });

    pulled = pullOutcome.pulled;
    return { ok: !pullOutcome.error, error: pullOutcome.error, pushed, pulled };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const retryable = error instanceof ApiError && (error.status === 0 || error.status >= 500);
    await updateState((current) => {
      current.status = retryable ? "idle" : "error";
      current.lastError = message;
      if (retryable) current.nextAttemptAt = Date.now() + BACKOFF_MS;
    });
    return { ok: false, error: message, pushed, pulled };
  }
}

/** Only locally authored operations belong on push. */
async function pushPending(): Promise<number> {
  let totalPushed = 0;

  while (true) {
    const state = await loadState();
    const batch = state.pendingOps.slice(0, PUSH_BATCH);
    if (batch.length === 0) break;

    const response = await pushOperations(
      {
        apiUrl: state.apiUrl,
        userId: state.userId!,
        deviceId: state.deviceId!,
        deviceToken: state.deviceToken!,
      },
      batch,
    );
    const expected = new Set(batch.map(op => op.operationId));
    if (response.results.some(result => !expected.delete(result.operationId)) || expected.size) {
      throw new Error("Invalid upload acknowledgement");
    }
    const acked = new Set<string>();
    const rejected = new Set<string>();

    for (const result of response.results) {
      if (result.status === "rejected") {
        rejected.add(result.operationId);
        console.warn("operation rejected:", result.reason);
      } else {
        acked.add(result.operationId);
        totalPushed += 1;
      }
    }

    state.pendingOps = state.pendingOps.filter((op) => !acked.has(op.operationId));
    await saveState(state);
    if (rejected.size || !acked.size) throw new Error("Upload rejected. Pending changes retained.");
  }

  return totalPushed;
}

interface PullOutcome {
  pulled: number;
  error?: string;
}

async function pullAndApply(): Promise<PullOutcome> {
  let cursorState = await loadState();
  let cursor = cursorState.lastCursor;
  let pulledTotal = 0;

  for (let page = 0; page < PULL_PAGE_SAFETY; page += 1) {
    const response = await pullOperations(
      {
        apiUrl: cursorState.apiUrl,
        userId: cursorState.userId!,
        deviceId: cursorState.deviceId!,
        deviceToken: cursorState.deviceToken!,
      },
      cursor,
      PULL_PAGE_LIMIT,
    );

    const state = await loadState();
    if (!response.operations.length) break;
    const mirror = await buildMirrorTree(state);

    for (const op of response.operations) {
      // Replay our own writes in sequence too. A concurrent earlier remote
      // UPDATE or MOVE may otherwise overwrite the later local winner.
      if (op.deviceId === state.deviceId && op.type === "CREATE") continue;
      if (op.deviceId === state.deviceId && !state.idToBrowser[op.entityId]) continue;

      try {
        const outcome = await applyRemoteOperation(state, mirror.tree, op);
        if (outcome === "deferred") {
          bufferDeferred(state, op);
        }
      } catch {
        // Browser errors can contain private URLs. Retry without logging them.
        bufferDeferred(state, op);
      }
    }

    cursor = response.cursor;
    pulledTotal += response.operations.length;

    await updateState((current) => {
      current.lastCursor = Math.max(current.lastCursor, cursor);
    });
    cursorState = await loadState();

    if (!response.hasMore) break;
  }

  await retryDeferredOnce();
  return { pulled: pulledTotal };
}

function bufferDeferred(state: SyncState, op: SyncOperation): void {
  const existing = state.deferredOps.find((d) => d.operation.operationId === op.operationId);
  if (existing) {
    existing.attempts += 1;
  } else {
    state.deferredOps.push({ operation: op, attempts: 1 });
  }
}

/**
 * Second pass after a full pull: dependencies that arrived later in the same
 * cycle are now visible locally.
 */
async function retryDeferredOnce(): Promise<void> {
  const state = await loadState();
  if (state.deferredOps.length === 0) return;

  const mirror: MirrorBuildResult = await buildMirrorTree(state);
  const tree: Tree = mirror.tree;
  // Keep the original queue intact until the whole pass succeeds.
  const retry = [];
  for (const deferred of state.deferredOps) {
    const outcome = await applyRemoteOperation(state, tree, deferred.operation);
    if (outcome === "deferred") {
      deferred.attempts += 1;
      if (!deferredLimitReached(deferred.attempts)) {
        retry.push(deferred);
      } else {
        console.warn("dead-lettering deferred operation", deferred.operation.operationId);
      }
    }
  }
  state.deferredOps = retry;
  await saveState(state);
}

export interface ConnectResult {
  ok: boolean;
  error?: string;
}

export function connectAccount(code: string, deviceName: string): Promise<ConnectResult> {
  return serialize(async () => {
    try {
      const current = await loadState();
      if (current.paired && current.library) throw new Error("Already paired. Use the original API build.");
      if (current.pendingOps.length || current.deferredOps.length) {
        throw new Error("Legacy changes retained. Resolve them before pairing or use a clean profile.");
      }
      if (current.deviceId && await hasPendingTabs(current)) {
        throw new Error("Pending tab upload retained. Finish it in the original build or pair a clean profile.");
      }
      const platform = getBrowserAdapter().id;
      const credentials = await pairDevice(DEFAULT_API_URL, code, deviceName, platform);
      if (credentials.library !== platform) throw new Error("Wrong bookmark library");
      if (current.userId && current.userId !== credentials.userId) {
        throw new Error("Different account. Use a separate profile.");
      }
      // Legacy cursors, mappings and tombstones belong to the mixed log.
      await saveState({
        ...defaultState(), ...credentials, deviceName, paired: true, merging: true,
      });
      return await cycle({ force: true });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
}
