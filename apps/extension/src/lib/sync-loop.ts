import { buildMirrorTree } from "./tree-mirror";
import {
  pullOperations,
  pushOperations,
  pairDevice,
  getEncryption,
  setupEncryptionConfig,
  ApiError,
} from "./api-client";
import { mergeLiveTree, adoptExistingBookmarks, applyRemoteOperation } from "./applier";
import { getBrowserAdapter } from "../adapters";
import { serialize, resetAppliedTracking } from "./loop-guard";
import {
  hasPendingTabs,
  loadState,
  defaultState,
  DEFAULT_API_URL,
  connected,
  unlocked,
  saveState,
  updateState,
  type SyncState,
} from "./storage";
import { applyOperation, createEmptyTree } from "@syncer/sync";
import {
  MIN_PASSPHRASE_LENGTH,
  createKeyVerifier,
  deriveEncryptionKey,
  exportEncryptionKey,
  generateSalt,
  importEncryptionKey,
  sealOperation,
  unsealOperation,
  verifyEncryptionKey,
} from "@syncer/shared";

const PULL_PAGE_LIMIT = 200;
const PULL_PAGE_SAFETY = 25;

// Bound the size of each server transaction.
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

async function initialMerge(state: SyncState, key: CryptoKey): Promise<void> {
  const tree = createEmptyTree();
  const ctx = { userId: state.userId!, library: state.library! };
  let cursor = 0;
  for (;;) {
    const page = await pullOperations(state, cursor, PULL_PAGE_LIMIT);
    for (const wireOp of page.operations) {
      const op = await unsealOperation(key, ctx, wireOp);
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
    if (!unlocked(initialState)) {
      return { ok: false, error: "encryption locked", pushed: 0, pulled: 0 };
    }

    const key = await importEncryptionKey(initialState.encryptionKey!);

    await updateState((current) => {
      current.status = "syncing";
      current.lastError = undefined;
    });

    if (initialState.merging) await initialMerge(initialState, key);
    pushed = await pushPending(key);

    pulled = await pullAndApply(key);
    const rejected = (await loadState()).rejectedOps.length;
    const error = rejected ? `${rejected} rejected changes kept locally. Review and back up your bookmarks.` : undefined;
    await updateState((current) => {
      current.status = error ? "error" : "idle";
      current.lastSyncAt = Date.now();
      current.nextAttemptAt = undefined;
      current.lastError = error;
    });
    return { ok: !error, error, pushed, pulled };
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
async function pushPending(key: CryptoKey): Promise<number> {
  let totalPushed = 0;

  while (true) {
    const state = await loadState();
    const batch = state.pendingOps.slice(0, PUSH_BATCH);
    if (batch.length === 0) break;

    const ctx = { userId: state.userId!, library: state.library! };
    state.pendingSealedOps = state.pendingSealedOps ?? {};
    const sealedBatch = [];
    let sealedNew = false;
    for (const op of batch) {
      let wireOp = state.pendingSealedOps[op.operationId];
      if (!wireOp) {
        wireOp = await sealOperation(key, ctx, op);
        state.pendingSealedOps[op.operationId] = wireOp;
        sealedNew = true;
      }
      sealedBatch.push(wireOp);
    }
    // Persist ciphertext before sending so retries reuse the exact IV/payload.
    if (sealedNew) {
      await saveState(state);
    }

    const response = await pushOperations(
      {
        apiUrl: state.apiUrl,
        userId: state.userId!,
        deviceId: state.deviceId!,
        deviceToken: state.deviceToken!,
      },
      sealedBatch,
    );
    const expected = new Set(batch.map(op => op.operationId));
    if (response.results.some(result => !expected.delete(result.operationId)) || expected.size) {
      throw new Error("Invalid upload acknowledgement");
    }
    // Rejections are terminal validation failures. Keep them for recovery
    // without blocking subsequent batches or the pull phase.
    const rejected = new Set(response.results.filter(r => r.status === "rejected").map(r => r.operationId));
    state.rejectedOps.push(...batch.filter(op => rejected.has(op.operationId)));
    for (const op of batch) {
      delete state.pendingSealedOps[op.operationId];
    }
    state.pendingOps = state.pendingOps.slice(batch.length);
    totalPushed += batch.length - rejected.size;
    await saveState(state);
  }

  return totalPushed;
}

async function pullAndApply(key: CryptoKey): Promise<number> {
  await drainDeferred();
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
    const ctx = { userId: state.userId!, library: state.library! };
    const plainOps = [];
    for (const wireOp of response.operations) {
      plainOps.push(await unsealOperation(key, ctx, wireOp));
    }
    // Checkpoint the cursor with the entire ordered page. A browser failure
    // leaves the failed operation and its successors together across restarts.
    state.deferredOps = plainOps.map(operation => ({ operation, attempts: 0 }));
    state.lastCursor = cursor = response.cursor;
    await saveState(state);
    await drainDeferred();
    pulledTotal += response.operations.length;
    if (!response.hasMore) break;
    cursorState = await loadState();
  }
  return pulledTotal;
}

async function drainDeferred(): Promise<void> {
  const state = await loadState();
  if (!state.deferredOps.length) return;
  let { tree } = await buildMirrorTree(state);
  while (state.deferredOps.length) {
    const entry = state.deferredOps[0]!;
    const op = entry.operation;
    const own = op.deviceId === state.deviceId;
    if (!own || (op.type !== "CREATE" && state.idToBrowser[op.entityId])) {
      try {
        if (await applyRemoteOperation(state, tree, op) === "deferred") {
          throw new Error("Missing bookmark dependency");
        }
      } catch {
        // The engine mutates its mirror before browser writes complete.
        // Retry once against the real tree, without exposing private URLs.
        entry.attempts++;
        await saveState(state);
        if (entry.attempts > 1) throw new Error("Bookmark apply failed. Changes retained for retry.");
        tree = (await buildMirrorTree(state)).tree;
        continue;
      }
    }
    state.deferredOps.shift();
  }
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
      if (current.pendingOps.length || current.rejectedOps.length || current.deferredOps.length) {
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
        ...defaultState(),
        apiUrl: DEFAULT_API_URL,
        userId: credentials.userId,
        deviceId: credentials.deviceId,
        deviceToken: credentials.deviceToken,
        library: credentials.library,
        encryptionSalt: credentials.encryptionSalt ?? undefined,
        encryptionVerifier: credentials.encryptionVerifier ?? undefined,
        deviceName,
        paired: true,
        merging: true,
        autoSyncTabs: true,
      });
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
}

export function setupEncryption(passphrase: string): Promise<ConnectResult> {
  return serialize(async () => {
    try {
      if (passphrase.length < MIN_PASSPHRASE_LENGTH) {
        throw new Error(`Passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters.`);
      }
      const state = await loadState();
      if (!connected(state)) throw new Error("Not paired.");
      const remote = await getEncryption(state);
      if (remote.encryptionSalt && remote.encryptionVerifier) {
        await updateState((current) => {
          current.encryptionSalt = remote.encryptionSalt!;
          current.encryptionVerifier = remote.encryptionVerifier!;
        });
        return {
          ok: false,
          error: "Encryption is already set up on another device. Enter that passphrase to unlock.",
        };
      }
      const salt = generateSalt();
      const key = await deriveEncryptionKey(passphrase, salt);
      const verifier = await createKeyVerifier(key, state.userId!);
      const stored = await setupEncryptionConfig(state, { salt, verifier });
      if (stored.encryptionSalt !== salt || JSON.stringify(stored.encryptionVerifier) !== JSON.stringify(verifier)) {
        await updateState((current) => {
          current.encryptionSalt = stored.encryptionSalt ?? undefined;
          current.encryptionVerifier = stored.encryptionVerifier ?? undefined;
        });
        return { ok: false, error: "Encryption was configured on another device. Enter that passphrase to unlock." };
      }
      const exported = await exportEncryptionKey(key);
      await updateState((current) => {
        current.encryptionSalt = salt;
        current.encryptionVerifier = verifier;
        current.encryptionKey = exported;
      });
      return await cycle({ force: true });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
}

export function unlockEncryption(passphrase: string): Promise<ConnectResult> {
  return serialize(async () => {
    try {
      if (!passphrase) throw new Error("Enter your encryption passphrase.");
      const state = await loadState();
      if (!connected(state)) throw new Error("Not paired.");
      let salt = state.encryptionSalt;
      let verifier = state.encryptionVerifier;
      if (!salt || !verifier) {
        const remote = await getEncryption(state);
        if (!remote.encryptionSalt || !remote.encryptionVerifier) {
          throw new Error("Encryption is not configured yet.");
        }
        salt = remote.encryptionSalt;
        verifier = remote.encryptionVerifier;
        await updateState((current) => {
          current.encryptionSalt = salt;
          current.encryptionVerifier = verifier;
        });
      }
      const key = await deriveEncryptionKey(passphrase, salt);
      if (!(await verifyEncryptionKey(key, state.userId!, verifier))) {
        return { ok: false, error: "Incorrect passphrase." };
      }
      const exported = await exportEncryptionKey(key);
      await updateState((current) => {
        current.encryptionKey = exported;
      });
      return await cycle({ force: true });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
}
