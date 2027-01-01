import {
  hashTabs,
  importEncryptionKey,
  sealTabs,
  type EncryptedTabUpload,
  type TabUpload,
} from "@syncer/shared";
import type { SyncState } from "./storage";
import { dayKey } from "./tab-compare";
import { CaptureError, captureTabs, type TabGroupsApi } from "./tabs";

const TAB_BACKOFF_MS = 60_000;

export interface AutoTabDeps {
  tabsApi: { query(filter: {}): Promise<Array<{ incognito?: boolean; url?: string; title?: string; groupId?: number }>> };
  groupsApi?: TabGroupsApi;
  getState: () => Promise<SyncState>;
  mutateState: (mutate: (state: SyncState) => SyncState | void | Promise<SyncState | void>) => Promise<SyncState>;
  hasPendingManual: (state: SyncState) => Promise<boolean>;
  upload: (state: SyncState, payload: EncryptedTabUpload) => Promise<number>;
  isUnlocked: (state: SyncState) => boolean;
}

let inFlight: Promise<boolean> | null = null;
let rerunRequested = false;
let backoffUntil = 0;

export function resetAutoTabBackoff(): void {
  backoffUntil = 0;
}

export async function uploadEncryptedTabsWith(
  state: SyncState,
  upload: TabUpload,
  send: (state: SyncState, payload: EncryptedTabUpload) => Promise<number>,
): Promise<number> {
  if (!state.encryptionKey || !state.userId || !state.deviceId) {
    throw new Error("Encryption is locked.");
  }
  const key = await importEncryptionKey(state.encryptionKey);
  const encrypted = await sealTabs(
    key,
    { userId: state.userId, deviceId: state.deviceId },
    upload,
  );
  return send(state, encrypted);
}

export async function recordTabUploadSuccessWith(
  hash: string,
  count: number,
  savedAt: number,
  mutateState: AutoTabDeps["mutateState"],
): Promise<void> {
  backoffUntil = 0;
  await mutateState((current) => {
    current.lastTabHash = hash;
    current.tabCount = count;
    current.lastTabSyncAt = savedAt;
    current.lastTabError = undefined;
    current.tabsDirty = false;
  });
}

export function syncAutoTabsWith(
  deps: AutoTabDeps,
  options: { force?: boolean } = {},
): Promise<boolean> {
  if (inFlight) {
    rerunRequested = true;
    return inFlight;
  }
  inFlight = runAutoTabSync(deps, options).finally(() => {
    const again = rerunRequested;
    rerunRequested = false;
    inFlight = null;
    if (again) {
      void syncAutoTabsWith(deps, {});
    }
  });
  return inFlight;
}

export async function setAutoSyncTabsWith(
  deps: AutoTabDeps,
  enabled: boolean,
  onDisable?: () => void,
): Promise<void> {
  await deps.mutateState((current) => {
    current.autoSyncTabs = enabled;
    if (!enabled) {
      current.tabsDirty = false;
      current.lastTabError = undefined;
    }
  });
  if (!enabled) {
    onDisable?.();
    return;
  }
  await syncAutoTabsWith(deps, { force: true });
}

function errorStatus(error: unknown): number | undefined {
  if (typeof error === "object" && error !== null && "status" in error) {
    const value = (error as { status?: unknown }).status;
    return typeof value === "number" ? value : undefined;
  }
  return undefined;
}

async function runAutoTabSync(
  deps: AutoTabDeps,
  options: { force?: boolean },
): Promise<boolean> {
  if (!options.force && Date.now() < backoffUntil) {
    return false;
  }
  const state = await deps.getState();
  if (!deps.isUnlocked(state)) return false;
  if (!options.force && state.autoSyncTabs === false) return false;
  // Never overwrite an unconfirmed manual snapshot awaiting retry.
  if (await deps.hasPendingManual(state)) return false;

  let upload: TabUpload;
  try {
    upload = await captureTabs(deps.tabsApi, deps.groupsApi);
  } catch (error) {
    if (error instanceof CaptureError) {
      // No eligible tabs leaves the previous snapshot intact.
      if (error.message.includes("No eligible")) {
        await deps.mutateState((current) => {
          current.tabsDirty = false;
        });
        return false;
      }
      await deps.mutateState((current) => {
        current.lastTabError = error.message;
        current.tabsDirty = false;
      });
    }
    return false;
  }

  const hash = await hashTabs(upload);
  // Unchanged tabs still upload once per day so each day appears in history.
  const savedToday = state.lastTabSyncAt !== undefined && dayKey(state.lastTabSyncAt) === dayKey(Date.now());
  if (!options.force && savedToday && state.lastTabHash === hash) {
    await deps.mutateState((current) => {
      current.tabsDirty = false;
    });
    return false;
  }

  try {
    const savedAt = await uploadEncryptedTabsWith(state, upload, deps.upload);
    await recordTabUploadSuccessWith(hash, upload.tabs.length, savedAt, deps.mutateState);
    return true;
  } catch (error) {
    const status = errorStatus(error);
    if (status === 0 || (status !== undefined && status >= 500)) {
      backoffUntil = Date.now() + TAB_BACKOFF_MS;
    }
    const message = status
      ? `Tab sync failed (HTTP ${status}).`
      : "Tab sync offline — will retry automatically.";
    await deps.mutateState((current) => {
      current.lastTabError = message;
    });
    return false;
  }
}
