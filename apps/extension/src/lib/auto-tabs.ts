import { browser } from "#imports";
import type { EncryptedTabUpload, TabUpload } from "@syncer/shared";
import { uploadTabs } from "./api-client";
import {
  recordTabUploadSuccessWith,
  resetAutoTabBackoff,
  setAutoSyncTabsWith,
  syncAutoTabsWith,
  uploadEncryptedTabsWith,
  type AutoTabDeps,
} from "./auto-tabs-core";
import { tabGroupsApi } from "./tab-groups";
import {
  hasPendingTabs,
  loadState,
  unlocked,
  updateState,
  type SyncState,
} from "./storage";

export { resetAutoTabBackoff, type AutoTabDeps };

export const TAB_ALARM_NAME = "auto-tab-sync";
const DEBOUNCE_MS = 5_000;

const defaultDeps: AutoTabDeps = {
  tabsApi: browser.tabs,
  groupsApi: tabGroupsApi(),
  getState: loadState,
  mutateState: updateState,
  hasPendingManual: hasPendingTabs,
  upload: uploadTabs,
  isUnlocked: unlocked,
};

let debounceTimer: ReturnType<typeof setTimeout> | undefined;

export function uploadEncryptedTabs(
  state: SyncState,
  upload: TabUpload,
  send: (state: SyncState, payload: EncryptedTabUpload) => Promise<number> = uploadTabs,
): Promise<number> {
  return uploadEncryptedTabsWith(state, upload, send);
}

export function recordTabUploadSuccess(
  hash: string,
  count: number,
  savedAt: number,
): Promise<void> {
  return recordTabUploadSuccessWith(hash, count, savedAt, updateState);
}

export function clearTabDebounce(): void {
  if (debounceTimer !== undefined) {
    clearTimeout(debounceTimer);
    debounceTimer = undefined;
  }
}

export function scheduleAutoTabSync(): void {
  clearTabDebounce();
  debounceTimer = setTimeout(() => {
    debounceTimer = undefined;
    void syncAutoTabs();
  }, DEBOUNCE_MS);
  void updateState((current) => {
    if (unlocked(current) && current.autoSyncTabs !== false) {
      current.tabsDirty = true;
    }
  }).catch(() => {});
  try {
    browser.alarms?.create?.(TAB_ALARM_NAME, { delayInMinutes: 0.5 });
  } catch {
    // Ignore if alarms API unavailable in test environments.
  }
}

export function registerAutoTabListeners(): void {
  browser.tabs.onCreated.addListener(() => {
    scheduleAutoTabSync();
  });
  browser.tabs.onRemoved.addListener(() => {
    scheduleAutoTabSync();
  });
  browser.tabs.onUpdated.addListener((_tabId, changeInfo) => {
    if (
      changeInfo.url !== undefined ||
      changeInfo.title !== undefined ||
      changeInfo.groupId !== undefined ||
      changeInfo.status === "complete"
    ) {
      scheduleAutoTabSync();
    }
  });
  // Renaming or recoloring a group fires no tab event.
  browser.tabGroups?.onUpdated?.addListener(() => {
    scheduleAutoTabSync();
  });
  browser.tabs.onReplaced?.addListener?.(() => {
    scheduleAutoTabSync();
  });
}

export function setAutoSyncTabs(enabled: boolean): Promise<void> {
  return setAutoSyncTabsWith(defaultDeps, enabled, clearTabDebounce);
}

export function syncAutoTabs(options: { force?: boolean } = {}): Promise<boolean> {
  return syncAutoTabsWith(defaultDeps, options);
}
