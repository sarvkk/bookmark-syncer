import { getBrowserAdapter } from "../adapters";
import { browser } from "#imports";
import type {
  DeviceRegistration,
  SealedBox,
  SyncOperation,
  WireSyncOperation,
} from "@syncer/shared";

export type SyncStatus = "unauthenticated" | "idle" | "syncing" | "error";
export type EncryptionStage = "none" | "setup" | "locked" | "unlocked";

export interface SyncState {
  apiUrl: string;
  userId?: string;
  userToken?: string; // Legacy state only.
  paired?: boolean;
  library?: DeviceRegistration["platform"];
  merging?: boolean;
  deviceId?: string;
  deviceToken?: string;
  deviceName: string;
  encryptionSalt?: string;
  encryptionVerifier?: SealedBox;
  /** Raw AES-256-GCM key (base64url). Stored locally only; never sent to the API. */
  encryptionKey?: string;
  rootMapping: Record<string, string>;
  lastCursor: number;
  pendingOps: SyncOperation[];
  /** Exact sealed envelopes keyed by operationId so retries remain idempotent. */
  pendingSealedOps: Record<string, WireSyncOperation>;
  rejectedOps: SyncOperation[];
  deletedIds: Record<string, true>;
  deferredOps: DeferredOperation[];
  idToBrowser: Record<string, string>;
  browserToId: Record<string, string>;
  status: SyncStatus;
  lastSyncAt?: number;
  lastError?: string;
  /** Earliest timestamp at which automatic sync cycles may run again. */
  nextAttemptAt?: number;
  autoSyncTabs: boolean;
  lastTabSyncAt?: number;
  lastTabHash?: string;
  lastTabError?: string;
  tabCount?: number;
  tabsDirty?: boolean;
}

export interface DeferredOperation {
  operation: SyncOperation;
  attempts: number;
}

declare const __SYNC_API_URL__: string;
export const DEFAULT_API_URL = typeof __SYNC_API_URL__ === "undefined" ? "http://localhost:8787" : __SYNC_API_URL__;

const STATE_KEY = "syncState";

export function defaultState(): SyncState {
  return {
    apiUrl: DEFAULT_API_URL,
    deviceName: "Unknown device",
    rootMapping: {},
    lastCursor: 0,
    pendingOps: [],
    pendingSealedOps: {},
    rejectedOps: [],
    deletedIds: {},
    deferredOps: [],
    idToBrowser: {},
    browserToId: {},
    status: "unauthenticated",
    autoSyncTabs: true,
  };
}

let cache: SyncState | null = null;
let writeQueue: Promise<unknown> = Promise.resolve();

if (browser.storage?.onChanged?.addListener) {
  browser.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === "local" && changes[STATE_KEY]) {
      cache = null;
    }
  });
}

export async function loadState(): Promise<SyncState> {
  if (cache) return cache;
  const result = await browser.storage.local.get(STATE_KEY);
  cache = { ...defaultState(), ...(result[STATE_KEY] as Partial<SyncState> | undefined) };
  return cache!;
}

export async function loadFreshState(): Promise<SyncState> {
  cache = null;
  return loadState();
}

export async function saveState(state: SyncState): Promise<void> {
  const run = writeQueue.then(async () => {
    await browser.storage.local.set({ [STATE_KEY]: state });
    cache = state;
  });
  writeQueue = run.then(() => {}, () => {});
  return run;
}

export async function updateState(
  mutate: (state: SyncState) => SyncState | void | Promise<SyncState | void>,
): Promise<SyncState> {
  const run = writeQueue.then(async () => {
    const state = await loadState();
    const result = await mutate(state);
    const next = (result ?? state) as SyncState;
    await browser.storage.local.set({ [STATE_KEY]: next });
    cache = next;
    return next;
  });
  writeQueue = run.then(() => {}, () => {});
  return run;
}

export async function resetState(): Promise<void> {
  const next = defaultState();
  await saveState(next);
}

export function pendingTabKey(state: SyncState) {
  return ["pendingTabs", state.apiUrl, state.userId, state.deviceId].join(":");
}

export async function hasPendingTabs(state: SyncState): Promise<boolean> {
  const key = pendingTabKey(state);
  return Boolean((await browser.storage.local.get(key))[key]);
}

export function connected(state: SyncState): boolean {
  return Boolean(state.paired && state.library === getBrowserAdapter().id && state.apiUrl === DEFAULT_API_URL &&
    state.userId && state.deviceId && state.deviceToken);
}

export function encryptionStage(state: SyncState): EncryptionStage {
  if (!connected(state)) return "none";
  if (!state.encryptionSalt || !state.encryptionVerifier) return "setup";
  if (!state.encryptionKey) return "locked";
  return "unlocked";
}

export function unlocked(state: SyncState): boolean {
  return encryptionStage(state) === "unlocked";
}
