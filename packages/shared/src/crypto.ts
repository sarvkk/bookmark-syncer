import { z } from "zod";
import { MAX_TABS } from "./tab-policy";

export const PBKDF2_ITERATIONS = 600_000;
export const MIN_PASSPHRASE_LENGTH = 12;
export const MAX_SEALED_OP_CHARS = 16_384;
export const MAX_SEALED_TAB_CHARS = 360_000;
export const MAX_SEALED_TAB_REQUEST_BYTES = 384 * 1024;
const KEY_CHECK_SENTINEL = "bookmark-sync-e2ee-v1";

export const EncryptionSaltSchema = z.string().regex(/^[0-9a-f]{32}$/);

function sealedBoxSchema(maxCtChars: number) {
  return z.strictObject({
    v: z.literal(1),
    alg: z.literal("A256GCM"),
    iv: z.string().regex(/^[A-Za-z0-9_-]{16}$/),
    ct: z.string().regex(/^[A-Za-z0-9_-]+$/).max(maxCtChars),
  });
}

export const SealedOpBoxSchema = sealedBoxSchema(MAX_SEALED_OP_CHARS);
export const SealedTabBoxSchema = sealedBoxSchema(MAX_SEALED_TAB_CHARS);
export const SealedVerifierSchema = sealedBoxSchema(256);

export type SealedBox = z.infer<typeof SealedTabBoxSchema>;

export const EncryptionConfigSchema = z.strictObject({
  salt: EncryptionSaltSchema,
  verifier: SealedVerifierSchema,
});
export type EncryptionConfig = z.infer<typeof EncryptionConfigSchema>;

export const EncryptionStatusSchema = z.object({
  encryptionSalt: EncryptionSaltSchema.nullable(),
  encryptionVerifier: SealedVerifierSchema.nullable(),
});
export type EncryptionStatus = z.infer<typeof EncryptionStatusSchema>;

export const EncryptedTabUploadSchema = z.strictObject({
  sealed: SealedTabBoxSchema,
  count: z.number().int().min(1).max(MAX_TABS),
});
export type EncryptedTabUpload = z.infer<typeof EncryptedTabUploadSchema>;

export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function base64UrlToBytes(input: string): Uint8Array<ArrayBuffer> {
  const padded = input.replaceAll("-", "+").replaceAll("_", "/").padEnd(
    Math.ceil(input.length / 4) * 4,
    "=",
  );
  const binary = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  if (!/^[0-9a-f]+$/i.test(hex) || hex.length % 2 !== 0) {
    throw new Error("Invalid hex encoding");
  }
  const out = new Uint8Array(new ArrayBuffer(hex.length / 2));
  for (let i = 0; i < out.length; i += 1) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function utf8Bytes(input: string): Uint8Array<ArrayBuffer> {
  const encoded = new TextEncoder().encode(input);
  const out = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  out.set(encoded);
  return out;
}

export function generateSalt(): string {
  const bytes = new Uint8Array(new ArrayBuffer(16));
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

export async function deriveEncryptionKey(
  passphrase: string,
  saltHex: string,
  iterations = PBKDF2_ITERATIONS,
): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    "raw",
    utf8Bytes(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: hexToBytes(saltHex),
      iterations,
      hash: "SHA-256",
    },
    material,
    { name: "AES-GCM", length: 256 },
    true,
    ["encrypt", "decrypt"],
  );
}

export async function exportEncryptionKey(key: CryptoKey): Promise<string> {
  const raw = await crypto.subtle.exportKey("raw", key);
  return bytesToBase64Url(new Uint8Array(raw as ArrayBuffer));
}

export async function importEncryptionKey(rawBase64Url: string): Promise<CryptoKey> {
  const raw = base64UrlToBytes(rawBase64Url);
  if (raw.byteLength !== 32) {
    throw new Error("Invalid encryption key length");
  }
  return crypto.subtle.importKey(
    "raw",
    raw,
    { name: "AES-GCM", length: 256 },
    true,
    ["encrypt", "decrypt"],
  );
}

export async function sealJson(key: CryptoKey, value: unknown, aad: string): Promise<SealedBox> {
  const iv = new Uint8Array(new ArrayBuffer(12));
  crypto.getRandomValues(iv);
  const plaintext = utf8Bytes(JSON.stringify(value));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: utf8Bytes(aad) },
    key,
    plaintext,
  );
  return {
    v: 1,
    alg: "A256GCM",
    iv: bytesToBase64Url(iv),
    ct: bytesToBase64Url(new Uint8Array(ciphertext)),
  };
}

export async function unsealJson(key: CryptoKey, box: SealedBox, aad: string): Promise<unknown> {
  const iv = base64UrlToBytes(box.iv);
  if (iv.byteLength !== 12) {
    throw new Error("Invalid IV length");
  }
  const ciphertext = base64UrlToBytes(box.ct);
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv, additionalData: utf8Bytes(aad) },
    key,
    ciphertext,
  );
  return JSON.parse(new TextDecoder().decode(plaintext)) as unknown;
}

export function keyCheckAad(userId: string): string {
  return `key-check:v1:${userId}`;
}

export function operationAad(
  userId: string,
  library: string,
  entityId: string,
  type: "CREATE" | "UPDATE",
): string {
  return `op:v1:${userId}:${library}:${entityId}:${type}`;
}

export function tabsAad(userId: string, deviceId: string): string {
  return `tabs:v1:${userId}:${deviceId}`;
}

export async function createKeyVerifier(key: CryptoKey, userId: string): Promise<SealedBox> {
  return SealedVerifierSchema.parse(
    await sealJson(key, { check: KEY_CHECK_SENTINEL }, keyCheckAad(userId)),
  );
}

export async function verifyEncryptionKey(
  key: CryptoKey,
  userId: string,
  verifier: SealedBox,
): Promise<boolean> {
  try {
    const data = await unsealJson(key, verifier, keyCheckAad(userId));
    return (
      typeof data === "object" &&
      data !== null &&
      "check" in data &&
      (data as { check?: unknown }).check === KEY_CHECK_SENTINEL
    );
  } catch {
    return false;
  }
}

export async function digestTextHex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", utf8Bytes(input));
  return bytesToHex(new Uint8Array(digest));
}
