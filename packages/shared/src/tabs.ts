import { z } from "zod";
import {
  EncryptedTabUploadSchema,
  SealedTabBoxSchema,
  digestTextHex,
  sealJson,
  tabsAad,
  unsealJson,
  type EncryptedTabUpload,
} from "./crypto";
import { MAX_TABS, MAX_TITLE, safeTabUrl } from "./tab-policy";

export const TAB_GROUP_COLORS = [
  "grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange",
] as const;
export const TabGroupSchema = z.strictObject({
  title: z.string().max(MAX_TITLE).regex(/^[^\0]*$/),
  color: z.enum(TAB_GROUP_COLORS),
});
export type TabGroup = z.infer<typeof TabGroupSchema>;

const TabFieldsSchema = z.strictObject({
  tabs: z.array(z.strictObject({
    url: z.string().refine(safeTabUrl),
    title: z.string().max(MAX_TITLE).regex(/^[^\0]*$/),
    /** Index into `groups`. Browser-local group IDs never leave the device. */
    group: z.number().int().nonnegative().optional(),
  })).min(1).max(MAX_TABS),
  groups: z.array(TabGroupSchema).min(1).max(MAX_TABS).optional(),
});
export const TabUploadSchema = TabFieldsSchema.refine(
  ({ tabs, groups }) => tabs.every(tab => tab.group === undefined || tab.group < (groups?.length ?? 0)),
  "Unknown tab group",
);
export type TabUpload = z.infer<typeof TabUploadSchema>;

export const TabReceiptSchema = z.object({
  deviceId: z.uuid(),
  savedAt: z.number().int().positive(),
});
export const TabSourcesSchema = z.array(TabReceiptSchema.extend({
  name: z.string().min(1).max(128),
  count: z.number().int().min(1).max(MAX_TABS),
  encrypted: z.boolean().optional(),
})).max(100);
export type TabSource = z.infer<typeof TabSourcesSchema>[number];
/** Days of dated snapshots the API keeps for each device. */
export const TAB_HISTORY_DAYS = 30;
/** At most one history entry per device and hour. */
export const MAX_TAB_HISTORY = 3_000;
export const TabHistorySchema = z.array(TabReceiptSchema.extend({
  id: z.uuid(),
  name: z.string().min(1).max(128),
  count: z.number().int().min(1).max(MAX_TABS),
})).max(MAX_TAB_HISTORY);
export type TabHistoryEntry = z.infer<typeof TabHistorySchema>[number];
export const TabSnapshotSchema = TabFieldsSchema.extend(TabReceiptSchema.shape);
export const EncryptedTabSnapshotSchema = TabReceiptSchema.extend({
  sealed: SealedTabBoxSchema,
  count: z.number().int().min(1).max(MAX_TABS),
});
export type EncryptedTabSnapshot = z.infer<typeof EncryptedTabSnapshotSchema>;

export const TabSnapshotResponseSchema = z.union([
  EncryptedTabSnapshotSchema,
  TabSnapshotSchema,
]);
export type TabSnapshotResponse = z.infer<typeof TabSnapshotResponseSchema>;

export async function hashTabs(upload: TabUpload): Promise<string> {
  return digestTextHex(JSON.stringify(upload.groups ? [upload.tabs, upload.groups] : upload.tabs));
}

export async function sealTabs(
  key: CryptoKey,
  ctx: { userId: string; deviceId: string },
  upload: TabUpload,
): Promise<EncryptedTabUpload> {
  const validated = TabUploadSchema.parse(upload);
  const sealed = SealedTabBoxSchema.parse(
    await sealJson(key, validated, tabsAad(ctx.userId, ctx.deviceId)),
  );
  return EncryptedTabUploadSchema.parse({ sealed, count: validated.tabs.length });
}

export async function unsealTabs(
  key: CryptoKey,
  ctx: { userId: string; deviceId: string },
  snapshot: EncryptedTabSnapshot,
): Promise<TabUpload> {
  const raw = await unsealJson(key, snapshot.sealed, tabsAad(ctx.userId, ctx.deviceId));
  return TabUploadSchema.parse(raw);
}
