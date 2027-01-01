import { z } from "zod";
import type { EncryptionStage } from "./storage";

export const StatusMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("GET_STATUS") }),
  z.object({ type: z.literal("SYNC_NOW") }),
  z.object({ type: z.literal("CONNECT"), code: z.string(), name: z.string().trim().min(1).max(128) }),
  z.object({ type: z.literal("INVITE") }),
  z.object({ type: z.literal("SETUP_ENCRYPTION"), passphrase: z.string() }),
  z.object({ type: z.literal("UNLOCK_ENCRYPTION"), passphrase: z.string() }),
  z.object({ type: z.literal("SET_AUTO_TABS"), enabled: z.boolean() }),
  z.object({ type: z.literal("SYNC_TABS_NOW") }),
]);

export interface StatusResponse {
  apiUrl: string;
  connected: boolean;
  encryption: EncryptionStage;
  legacy: boolean;
  status: string;
  deviceName: string;
  lastSyncAt?: number;
  pendingCount: number;
  lastError?: string;
  connectError?: string;
  autoSyncTabs: boolean;
  lastTabSyncAt?: number;
  lastTabError?: string;
  tabCount?: number;
}
