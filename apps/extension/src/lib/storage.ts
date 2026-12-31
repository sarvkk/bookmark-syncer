import { getBrowserAdapter } from "../adapters";
import { browser } from "#imports";
import type { DeviceRegistration, SyncOperation } from "@syncer/shared";

export type SyncStatus = "unauthenticated" | "idle" | "syncing" | "error";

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
  rootMapping: Record<string, string>;
  lastCursor: number;
  pendingOps: SyncOperation[];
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
    rejectedOps: [],
    deletedIds: {},
    deferredOps: [],
    idToBrowser: {},
    browserToId: {},
    status: "unauthenticated",
  };
}

let cache: SyncState | null = null;

export async function loadState(): Promise<SyncState> {
  if (cache) return cache;
  const result = await browser.storage.local.get(STATE_KEY);
  cache = { ...defaultState(), ...(result[STATE_KEY] as Partial<SyncState> | undefined) };
  return cache!;
}

export async function saveState(state: SyncState): Promise<void> {
  await browser.storage.local.set({ [STATE_KEY]: state });
  cache = state;
}

export async function updateState(
  mutate: (state: SyncState) => SyncState | void | Promise<SyncState | void>,
): Promise<SyncState> {
  const state = await loadState();
  const result = await mutate(state);
  const next = (result ?? state) as SyncState;
  await saveState(next);
  return next;
}

export async function resetState(): Promise<void> {
  cache = defaultState();
  await browser.storage.local.set({ [STATE_KEY]: cache });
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
