import { z } from "zod";
import { SealedOpBoxSchema, operationAad, sealJson, unsealJson, type SealedBox } from "./crypto";

export const EntityKind = z.enum(["bookmark", "folder"]);
export type EntityKind = z.infer<typeof EntityKind>;

export type OperationType = "CREATE" | "UPDATE" | "MOVE" | "DELETE";
export type { OperationType as SyncOperationType };

export const MAX_TITLE_LENGTH = 512;
export const MAX_URL_LENGTH = 2048;
export const MAX_OPERATIONS_PER_PUSH = 500;
export const DEFAULT_PULL_LIMIT = 200;
export const MAX_PULL_LIMIT = 1000;

export const CreatePayloadSchema = z
  .object({
    kind: EntityKind,
    parentId: z.string().min(1),
    title: z.string().max(MAX_TITLE_LENGTH),
    url: z.url().max(MAX_URL_LENGTH).optional(),
    position: z.number().int().nonnegative(),
  })
  .superRefine((payload, ctx) => {
    if (payload.kind === "bookmark" && !payload.url) {
      ctx.addIssue({
        code: "custom",
        message: "bookmarks require a url",
        path: ["url"],
      });
    }
    if (payload.kind === "folder" && payload.url !== undefined) {
      ctx.addIssue({
        code: "custom",
        message: "folders cannot have a url",
        path: ["url"],
      });
    }
  });

export type CreatePayload = z.infer<typeof CreatePayloadSchema>;

export const UpdatePayloadSchema = z
  .object({
    title: z.string().max(MAX_TITLE_LENGTH).optional(),
    url: z.string().max(MAX_URL_LENGTH).optional(),
  })
  .refine((payload) => payload.title !== undefined || payload.url !== undefined, {
    message: "update must change at least one field",
  });

export type UpdatePayload = z.infer<typeof UpdatePayloadSchema>;

export const EncryptedCreatePayloadSchema = z.strictObject({
  kind: EntityKind,
  parentId: z.string().min(1),
  position: z.number().int().nonnegative(),
  sealed: SealedOpBoxSchema,
});
export type EncryptedCreatePayload = z.infer<typeof EncryptedCreatePayloadSchema>;

export const EncryptedUpdatePayloadSchema = z.strictObject({
  sealed: SealedOpBoxSchema,
});
export type EncryptedUpdatePayload = z.infer<typeof EncryptedUpdatePayloadSchema>;

export const DecryptedCreateFieldsSchema = z.strictObject({
  title: z.string().max(MAX_TITLE_LENGTH),
  url: z.url().max(MAX_URL_LENGTH).optional(),
});

export const MovePayloadSchema = z.object({
  parentId: z.string().min(1),
  position: z.number().int().nonnegative(),
});

export type MovePayload = z.infer<typeof MovePayloadSchema>;

export const DeletePayloadSchema = z.object({}).strict();

export type DeletePayload = z.infer<typeof DeletePayloadSchema>;

const BaseOperationSchema = {
  operationId: z.uuid(),
  userId: z.uuid(),
  deviceId: z.uuid(),
  entityId: z.uuid(),
  timestamp: z.number().int().positive(),
};

export const SyncOperationSchema = z.discriminatedUnion("type", [
  z.object({
    ...BaseOperationSchema,
    type: z.literal("CREATE"),
    payload: CreatePayloadSchema,
  }),
  z.object({
    ...BaseOperationSchema,
    type: z.literal("UPDATE"),
    payload: UpdatePayloadSchema,
  }),
  z.object({
    ...BaseOperationSchema,
    type: z.literal("MOVE"),
    payload: MovePayloadSchema,
  }),
  z.object({
    ...BaseOperationSchema,
    type: z.literal("DELETE"),
    payload: DeletePayloadSchema,
  }),
]);

export type SyncOperation = z.infer<typeof SyncOperationSchema>;

export const EncryptedSyncOperationSchema = z.discriminatedUnion("type", [
  z.object({
    ...BaseOperationSchema,
    type: z.literal("CREATE"),
    payload: EncryptedCreatePayloadSchema,
  }),
  z.object({
    ...BaseOperationSchema,
    type: z.literal("UPDATE"),
    payload: EncryptedUpdatePayloadSchema,
  }),
  z.object({
    ...BaseOperationSchema,
    type: z.literal("MOVE"),
    payload: MovePayloadSchema,
  }),
  z.object({
    ...BaseOperationSchema,
    type: z.literal("DELETE"),
    payload: DeletePayloadSchema,
  }),
]);

export type EncryptedSyncOperation = z.infer<typeof EncryptedSyncOperationSchema>;

export const WireSyncOperationSchema = z.union([
  EncryptedSyncOperationSchema,
  SyncOperationSchema,
]);

export type WireSyncOperation = z.infer<typeof WireSyncOperationSchema>;

export function isSealedPayload(payload: unknown): payload is { sealed: SealedBox } {
  return typeof payload === "object" && payload !== null && "sealed" in payload;
}

export async function sealOperation(
  key: CryptoKey,
  ctx: { userId: string; library: string },
  op: SyncOperation,
): Promise<EncryptedSyncOperation> {
  if (op.type === "CREATE") {
    const secret =
      op.payload.kind === "bookmark"
        ? { title: op.payload.title, url: op.payload.url }
        : { title: op.payload.title };
    const sealed = SealedOpBoxSchema.parse(
      await sealJson(key, secret, operationAad(ctx.userId, ctx.library, op.entityId, "CREATE")),
    );
    return {
      operationId: op.operationId,
      userId: op.userId,
      deviceId: op.deviceId,
      entityId: op.entityId,
      timestamp: op.timestamp,
      type: "CREATE",
      payload: {
        kind: op.payload.kind,
        parentId: op.payload.parentId,
        position: op.payload.position,
        sealed,
      },
    };
  }
  if (op.type === "UPDATE") {
    const sealed = SealedOpBoxSchema.parse(
      await sealJson(key, op.payload, operationAad(ctx.userId, ctx.library, op.entityId, "UPDATE")),
    );
    return {
      operationId: op.operationId,
      userId: op.userId,
      deviceId: op.deviceId,
      entityId: op.entityId,
      timestamp: op.timestamp,
      type: "UPDATE",
      payload: { sealed },
    };
  }
  return op;
}

export async function unsealOperation(
  key: CryptoKey,
  ctx: { userId: string; library: string },
  op: WireSyncOperation,
): Promise<SyncOperation> {
  if (op.type === "CREATE" && isSealedPayload(op.payload)) {
    const raw = await unsealJson(
      key,
      op.payload.sealed,
      operationAad(ctx.userId, ctx.library, op.entityId, "CREATE"),
    );
    const fields = DecryptedCreateFieldsSchema.parse(raw);
    const payload = CreatePayloadSchema.parse({
      kind: op.payload.kind,
      parentId: op.payload.parentId,
      position: op.payload.position,
      title: fields.title,
      ...(fields.url !== undefined ? { url: fields.url } : {}),
    });
    return {
      operationId: op.operationId,
      userId: op.userId,
      deviceId: op.deviceId,
      entityId: op.entityId,
      timestamp: op.timestamp,
      type: "CREATE",
      payload,
    };
  }
  if (op.type === "UPDATE" && isSealedPayload(op.payload)) {
    const raw = await unsealJson(
      key,
      op.payload.sealed,
      operationAad(ctx.userId, ctx.library, op.entityId, "UPDATE"),
    );
    const payload = UpdatePayloadSchema.parse(raw);
    return {
      operationId: op.operationId,
      userId: op.userId,
      deviceId: op.deviceId,
      entityId: op.entityId,
      timestamp: op.timestamp,
      type: "UPDATE",
      payload,
    };
  }
  return SyncOperationSchema.parse(op);
}
