import { expect, test } from "bun:test";
import {
  createKeyVerifier,
  deriveEncryptionKey,
  exportEncryptionKey,
  generateSalt,
  unsealTabs,
  type EncryptedTabUpload,
} from "@syncer/shared";
import type { AutoTabDeps } from "../src/lib/auto-tabs-core";
import { resetAutoTabBackoff, setAutoSyncTabsWith, syncAutoTabsWith } from "../src/lib/auto-tabs-core";
import type { SyncState } from "../src/lib/storage";

async function createFixture() {
  resetAutoTabBackoff();
  const userId = crypto.randomUUID();
  const deviceId = crypto.randomUUID();
  const salt = generateSalt();
  const key = await deriveEncryptionKey("super secret tab passphrase", salt, 1000);
  const verifier = await createKeyVerifier(key, userId);

  let state: SyncState = {
    apiUrl: "http://localhost:8787",
    deviceName: "Test",
    userId,
    deviceId,
    deviceToken: crypto.randomUUID(),
    library: "chromium",
    paired: true,
    encryptionSalt: salt,
    encryptionVerifier: verifier,
    encryptionKey: await exportEncryptionKey(key),
    rootMapping: {},
    lastCursor: 0,
    pendingOps: [],
    pendingSealedOps: {},
    rejectedOps: [],
    deletedIds: {},
    deferredOps: [],
    idToBrowser: {},
    browserToId: {},
    status: "idle",
    autoSyncTabs: true,
  };

  const liveTabs: Array<{ url?: string; title?: string; incognito?: boolean }> = [];
  const uploaded: EncryptedTabUpload[] = [];
  let hasManualPending = false;
  let uploadShouldFail = false;

  const deps: AutoTabDeps = {
    tabsApi: { query: async () => liveTabs },
    getState: async () => state,
    mutateState: async (mutate) => {
      const result = await mutate(state);
      state = (result ?? state) as SyncState;
      return state;
    },
    hasPendingManual: async () => hasManualPending,
    upload: async (_s, payload) => {
      if (uploadShouldFail) throw new Error("offline");
      uploaded.push(payload);
      return Date.now();
    },
    isUnlocked: (s) => Boolean(s.paired && s.encryptionKey && s.encryptionSalt && s.encryptionVerifier),
  };

  return {
    deps,
    key,
    userId,
    deviceId,
    liveTabs,
    uploaded,
    getState: () => state,
    setManualPending: (v: boolean) => { hasManualPending = v; },
    setFail: (v: boolean) => { uploadShouldFail = v; },
  };
}

test("auto-sync encrypts tabs, deduplicates unchanged captures, and updates on change", async () => {
  const f = await createFixture();
  f.liveTabs.push(
    { url: "https://example.org/docs", title: "Secret Docs", incognito: false },
    { url: "https://example.org/private", title: "Incognito", incognito: true },
  );

  expect(await syncAutoTabsWith(f.deps)).toBe(true);
  expect(f.uploaded).toHaveLength(1);
  expect(JSON.stringify(f.uploaded[0])).not.toContain("example.org");
  expect(JSON.stringify(f.uploaded[0])).not.toContain("Secret Docs");
  expect(f.uploaded[0]!.count).toBe(1);

  const decrypted = await unsealTabs(
    f.key,
    { userId: f.userId, deviceId: f.deviceId },
    { deviceId: f.deviceId, savedAt: Date.now(), ...f.uploaded[0]! },
  );
  expect(decrypted.tabs).toEqual([{ url: "https://example.org/docs", title: "Secret Docs" }]);

  // Unchanged tabs are not re-uploaded.
  expect(await syncAutoTabsWith(f.deps)).toBe(false);
  expect(f.uploaded).toHaveLength(1);

  // A new day records the same tabs again, so the date shows up in history.
  f.getState().lastTabSyncAt = Date.now() - 24 * 60 * 60 * 1000;
  expect(await syncAutoTabsWith(f.deps)).toBe(true);
  expect(await syncAutoTabsWith(f.deps)).toBe(false);
  f.uploaded.pop();

  // Changed tabs trigger a fresh encrypted upload.
  f.liveTabs.push({ url: "https://example.org/new", title: "New Tab", incognito: false });
  expect(await syncAutoTabsWith(f.deps)).toBe(true);
  expect(f.uploaded).toHaveLength(2);
  expect(f.uploaded[1]!.count).toBe(2);
});

test("auto-sync skips empty captures, manual pending uploads, and paused state", async () => {
  const f = await createFixture();
  f.liveTabs.push({ url: "chrome://newtab/", title: "New Tab", incognito: false });
  expect(await syncAutoTabsWith(f.deps)).toBe(false);
  expect(f.uploaded).toHaveLength(0);

  f.liveTabs.push({ url: "https://example.org/a", title: "A", incognito: false });
  f.setManualPending(true);
  expect(await syncAutoTabsWith(f.deps)).toBe(false);
  expect(f.uploaded).toHaveLength(0);

  f.setManualPending(false);
  await setAutoSyncTabsWith(f.deps, false);
  expect(f.getState().autoSyncTabs).toBe(false);
  expect(await syncAutoTabsWith(f.deps)).toBe(false);
  expect(f.uploaded).toHaveLength(0);

  f.setFail(true);
  await setAutoSyncTabsWith(f.deps, true);
  expect(f.getState().lastTabError).toContain("offline");
});
