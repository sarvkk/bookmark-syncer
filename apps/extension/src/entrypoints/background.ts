import { browser, defineBackground } from "#imports";
import { registerBookmarkListeners } from "../lib/listeners";
import {
  connectAccount,
  runSyncCycle,
  setupEncryption,
  unlockEncryption,
} from "../lib/sync-loop";
import {
  TAB_ALARM_NAME,
  registerAutoTabListeners,
  setAutoSyncTabs,
  syncAutoTabs,
} from "../lib/auto-tabs";
import { inviteDevice } from "../lib/api-client";
import { connected, encryptionStage, DEFAULT_API_URL, loadState } from "../lib/storage";
import type { StatusResponse } from "../lib/messages";
import { StatusMessage } from "../lib/messages";

const ALARM_NAME = "periodic-sync";

export default defineBackground(() => {
  registerBookmarkListeners();
  registerAutoTabListeners();

  browser.alarms.create(ALARM_NAME, { periodInMinutes: 1 });
  browser.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === ALARM_NAME) {
      void runSyncCycle();
      void syncAutoTabs();
    } else if (alarm.name === TAB_ALARM_NAME) {
      void syncAutoTabs();
    }
  });

  browser.runtime.onInstalled.addListener(() => {
    browser.alarms.create(ALARM_NAME, { periodInMinutes: 1 });
    void runSyncCycle();
    void syncAutoTabs();
  });

  browser.runtime.onStartup.addListener(() => {
    void runSyncCycle();
    void syncAutoTabs();
  });

  // Serialize wake-up sync with alarms and bookmark events.
  void runSyncCycle().catch((error) => console.warn("startup sync failed:", error));
  void syncAutoTabs().catch((error) => console.warn("startup tab sync failed:", error));

  browser.runtime.onMessage.addListener((message: unknown) => {
    const parsed = StatusMessage.safeParse(message);
    if (!parsed.success) return undefined;

    switch (parsed.data.type) {
      case "GET_STATUS":
        return handleGetStatus();
      case "SYNC_NOW":
        return runSyncCycle({ force: true })
          .then(() => handleGetStatus())
          .catch(() => handleGetStatus());
      case "SYNC_TABS_NOW":
        return syncAutoTabs({ force: true })
          .then(() => handleGetStatus())
          .catch(() => handleGetStatus());
      case "SET_AUTO_TABS":
        return setAutoSyncTabs(parsed.data.enabled)
          .then(() => handleGetStatus())
          .catch(() => handleGetStatus());
      case "INVITE":
        return loadState().then((state) => {
          if (!connected(state)) throw new Error("Not paired");
          return inviteDevice(state);
        });
      case "CONNECT":
        return connectAccount(parsed.data.code, parsed.data.name)
          .then(async (result) => ({
            ...(await handleGetStatus()),
            connectError: result.ok ? undefined : (result.error ?? "connection failed"),
          }))
          .catch(() => handleGetStatus());
      case "SETUP_ENCRYPTION":
        return setupEncryption(parsed.data.passphrase)
          .then(async (result) => {
            if (result.ok) void syncAutoTabs({ force: true });
            return {
              ...(await handleGetStatus()),
              connectError: result.ok ? undefined : (result.error ?? "encryption setup failed"),
            };
          })
          .catch(() => handleGetStatus());
      case "UNLOCK_ENCRYPTION":
        return unlockEncryption(parsed.data.passphrase)
          .then(async (result) => {
            if (result.ok) void syncAutoTabs({ force: true });
            return {
              ...(await handleGetStatus()),
              connectError: result.ok ? undefined : (result.error ?? "unlock failed"),
            };
          })
          .catch(() => handleGetStatus());
    }
  });

  async function handleGetStatus(): Promise<StatusResponse> {
    const state = await loadState();
    return {
      status: state.status,
      lastError: state.lastError,
      connected: connected(state),
      encryption: encryptionStage(state),
      legacy: Boolean(state.userId && !state.library),
      apiUrl: DEFAULT_API_URL,
      deviceName: state.deviceName,
      lastSyncAt: state.lastSyncAt,
      pendingCount: state.pendingOps.length + state.rejectedOps.length + state.deferredOps.length,
      autoSyncTabs: state.autoSyncTabs !== false,
      lastTabSyncAt: state.lastTabSyncAt,
      lastTabError: state.lastTabError,
      tabCount: state.tabCount,
    };
  }
});
