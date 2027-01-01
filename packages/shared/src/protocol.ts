import { z } from "zod";
import { EncryptionSaltSchema, SealedVerifierSchema } from "./crypto";
import {
  MAX_OPERATIONS_PER_PUSH,
  MAX_PULL_LIMIT,
  DEFAULT_PULL_LIMIT,
  WireSyncOperationSchema,
  type SyncOperation,
  type WireSyncOperation,
} from "./operations";

export type { SyncOperation, WireSyncOperation };

export const PushRequestSchema = z.object({
  operations: z.array(WireSyncOperationSchema).min(1).max(MAX_OPERATIONS_PER_PUSH),
});

export type PushRequest = z.infer<typeof PushRequestSchema>;

export const PushResultStatus = z.enum(["applied", "duplicate", "rejected"]);
export type PushResultStatus = z.infer<typeof PushResultStatus>;

export const PushResultSchema = z.object({
  operationId: z.uuid(),
  status: PushResultStatus,
  reason: z.string().optional(),
});

export type PushResult = z.infer<typeof PushResultSchema>;

export const PushResponseSchema = z.object({
  results: z.array(PushResultSchema),
  serverCursor: z.number().int().nonnegative(),
});
export type PushResponse = z.infer<typeof PushResponseSchema>;

export const PullQuerySchema = z.object({
  cursor: z.coerce.number().int().nonnegative().default(0),
  limit: z.coerce.number().int().positive().max(MAX_PULL_LIMIT).default(DEFAULT_PULL_LIMIT),
});

export type PullQuery = z.infer<typeof PullQuerySchema>;

export const PullResponseSchema = z.object({
  operations: z.array(WireSyncOperationSchema),
  cursor: z.number().int().nonnegative(),
  hasMore: z.boolean(),
});
export type PullResponse = z.infer<typeof PullResponseSchema>;

export const DeviceRegistrationSchema = z.object({
  name: z.string().trim().min(1).max(128),
  platform: z.enum(["chromium", "firefox"]),
});

export type DeviceRegistration = z.infer<typeof DeviceRegistrationSchema>;

export interface DeviceCredentials {
  deviceId: string;
  deviceToken: string;
}

export interface DeviceInfo {
  id: string;
  name: string;
  platform: string;
  createdAt: number;
  lastSeenAt: number | null;
}

export const DevRegisterSchema = z.object({
  email: z.email().max(320),
});

export type DevRegisterRequest = z.infer<typeof DevRegisterSchema>;

export interface DevRegisterResponse {
  userId: string;
  userToken: string;
}

export interface BookmarkTreeNodeDto {
  id: string;
  kind: "bookmark" | "folder" | "root";
  title: string;
  url: string | null;
  position: number;
  children: BookmarkTreeNodeDto[];
}

export interface BookmarkTreeResponse {
  roots: BookmarkTreeNodeDto[];
}

export const AUTH_HEADERS = {
  userId: "x-user-id",
  deviceId: "x-device-id",
} as const;

export function authHeaders(userId?: string, deviceId?: string, token?: string): Record<string, string> {
  const headers: Record<string, string> = {};
  if (userId) headers[AUTH_HEADERS.userId] = userId;
  if (deviceId) headers[AUTH_HEADERS.deviceId] = deviceId;
  if (token) headers.authorization = `Bearer ${token}`;
  return headers;
}

export const PairCodeSchema = z.string().regex(/^[0-9a-f]{64}$/);
export const PairRequestSchema = DeviceRegistrationSchema.extend({ code: PairCodeSchema });
export const PairResponseSchema = z.object({
  userId: z.uuid(),
  deviceId: z.uuid(),
  deviceToken: PairCodeSchema,
  library: DeviceRegistrationSchema.shape.platform,
  encryptionSalt: EncryptionSaltSchema.nullable(),
  encryptionVerifier: SealedVerifierSchema.nullable(),
});
export const InvitationSchema = z.object({
  code: PairCodeSchema,
  expiresAt: z.number().int().positive(),
});
export type Invitation = z.infer<typeof InvitationSchema>;
