import { describe, expect, test } from "bun:test";
import {
  createKeyVerifier,
  deriveEncryptionKey,
  exportEncryptionKey,
  generateSalt,
  hashTabs,
  importEncryptionKey,
  sealOperation,
  sealTabs,
  unsealOperation,
  unsealTabs,
  verifyEncryptionKey,
  type SyncOperation,
} from "../src";

const userId = "11111111-1111-4111-8111-111111111111";
const otherUserId = "22222222-2222-4222-8222-222222222222";
const deviceId = "33333333-3333-4333-8333-333333333333";
const entityId = "44444444-4444-4444-8444-444444444444";

describe("e2ee crypto helpers", () => {
  test("derives, exports, imports, and verifies keys with AAD binding", async () => {
    const salt = generateSalt();
    const key = await deriveEncryptionKey("correct horse battery staple", salt, 1000);
    const exported = await exportEncryptionKey(key);
    const imported = await importEncryptionKey(exported);
    const verifier = await createKeyVerifier(key, userId);

    expect(await verifyEncryptionKey(imported, userId, verifier)).toBe(true);
    expect(await verifyEncryptionKey(imported, otherUserId, verifier)).toBe(false);

    const wrong = await deriveEncryptionKey("wrong horse battery staple!!", salt, 1000);
    expect(await verifyEncryptionKey(wrong, userId, verifier)).toBe(false);
  });

  test("seals and unseals bookmark operations without leaking title or url", async () => {
    const key = await deriveEncryptionKey("super secret passphrase!", generateSalt(), 1000);
    const ctx = { userId, library: "chromium" };

    const createBookmark: SyncOperation = {
      operationId: crypto.randomUUID(),
      userId,
      deviceId,
      entityId,
      timestamp: Date.now(),
      type: "CREATE",
      payload: {
        kind: "bookmark",
        parentId: "toolbar",
        title: "Private Banking",
        url: "https://bank.example.com/secret?token=abc",
        position: 0,
      },
    };
    const sealedCreate = await sealOperation(key, ctx, createBookmark);
    const wireJson = JSON.stringify(sealedCreate);
    expect(wireJson).not.toContain("Private Banking");
    expect(wireJson).not.toContain("bank.example.com");
    expect(wireJson).not.toContain("token=abc");
    expect(await unsealOperation(key, ctx, sealedCreate)).toEqual(createBookmark);

    // Cross-library AAD mismatch must fail decryption.
    await expect(
      unsealOperation(key, { userId, library: "firefox" }, sealedCreate),
    ).rejects.toThrow();

    // Cross-entity AAD mismatch must fail decryption.
    await expect(
      unsealOperation(key, ctx, { ...sealedCreate, entityId: crypto.randomUUID() }),
    ).rejects.toThrow();

    const updateOp: SyncOperation = {
      operationId: crypto.randomUUID(),
      userId,
      deviceId,
      entityId,
      timestamp: Date.now(),
      type: "UPDATE",
      payload: { title: "Renamed Secret" },
    };
    const sealedUpdate = await sealOperation(key, ctx, updateOp);
    expect(JSON.stringify(sealedUpdate)).not.toContain("Renamed Secret");
    expect(await unsealOperation(key, ctx, sealedUpdate)).toEqual(updateOp);
  });

  test("seals and unseals tab snapshots including large 200-tab payloads", async () => {
    const key = await deriveEncryptionKey("another secret passphrase", generateSalt(), 1000);
    const tabs = Array.from({ length: 200 }, (_, i) => ({
      url: `https://example.org/page/${i}?q=${"x".repeat(40)}`,
      title: `Tab ${i} — Private`,
    }));
    const upload = { tabs };
    const encrypted = await sealTabs(key, { userId, deviceId }, upload);
    expect(encrypted.count).toBe(200);
    expect(JSON.stringify(encrypted)).not.toContain("example.org");
    expect(JSON.stringify(encrypted)).not.toContain("Private");

    const decrypted = await unsealTabs(key, { userId, deviceId }, {
      deviceId,
      savedAt: Date.now(),
      ...encrypted,
    });
    expect(decrypted).toEqual(upload);

    // Cross-device AAD mismatch must fail decryption.
    await expect(
      unsealTabs(key, { userId, deviceId: crypto.randomUUID() }, {
        deviceId,
        savedAt: Date.now(),
        ...encrypted,
      }),
    ).rejects.toThrow();

    expect(await hashTabs(upload)).toBe(await hashTabs({ tabs: [...tabs] }));
  });
});
