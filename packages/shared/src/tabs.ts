import { z } from "zod";
import { MAX_TABS, MAX_TITLE, safeTabUrl } from "./tab-policy";

export const TabUploadSchema = z.strictObject({
  tabs: z.array(z.strictObject({
    url: z.string().refine(safeTabUrl),
    title: z.string().max(MAX_TITLE).regex(/^[^\0]*$/),
  })).min(1).max(MAX_TABS),
});
export type TabUpload = z.infer<typeof TabUploadSchema>;

export const TabReceiptSchema = z.object({
  deviceId: z.uuid(),
  savedAt: z.number().int().positive(),
});
export const TabSourcesSchema = z.array(TabReceiptSchema.extend({
  name: z.string().min(1).max(128),
  count: z.number().int().min(1).max(MAX_TABS),
})).max(100);
export type TabSource = z.infer<typeof TabSourcesSchema>[number];
export const TabSnapshotSchema = TabUploadSchema.extend(TabReceiptSchema.shape);
