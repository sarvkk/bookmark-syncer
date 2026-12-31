import { z } from "zod";

export const StatusMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("GET_STATUS") }),
  z.object({ type: z.literal("SYNC_NOW") }),
  z.object({ type: z.literal("CONNECT"), code: z.string(), name: z.string().trim().min(1).max(128) }),
  z.object({ type: z.literal("INVITE") }),
]);

export interface StatusResponse {
  apiUrl: string;
  connected: boolean;
  legacy: boolean;
  status: string;
  deviceName: string;
  lastSyncAt?: number;
  pendingCount: number;
  lastError?: string;
  connectError?: string;
}
