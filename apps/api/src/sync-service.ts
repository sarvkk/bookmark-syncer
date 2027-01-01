import { and, eq, inArray, isNull, max } from "drizzle-orm";
import {
  bookmarks,
  syncOperations,
  type ActiveLibrary,
  type BookmarkRow,
  type PushDatabase,
  users,
} from "@syncer/db";
import {
  isRootId,
  isSealedPayload,
  type PushResult,
  type SyncOperation,
  type WireSyncOperation,
} from "@syncer/shared";
import {
  applyOperation,
  collectSubtreeIds,
  createEmptyTree,
  getLiveChildren,
  type Tree,
  type TreeNode,
} from "@syncer/sync";

type Database = Pick<PushDatabase, "select" | "insert" | "update">;

interface Scope {
  userId: string;
  library: ActiveLibrary;
}

function inLibrary(scope: Scope) {
  return and(eq(bookmarks.userId, scope.userId), eq(bookmarks.library, scope.library));
}

export function inLog(scope: Scope) {
  return and(eq(syncOperations.userId, scope.userId), eq(syncOperations.library, scope.library));
}

interface LoadedState {
  tree: Tree;
  loadedPositions: Map<string, number>;
  touchedParents: Set<string>;
}

function rowToNode(row: BookmarkRow): TreeNode {
  return {
    id: row.id,
    kind: row.kind,
    parentId: row.rootId !== null ? row.rootId : row.parentId,
    title: row.title,
    url: row.url,
    position: Number(row.position),
    deleted: row.deletedAt !== null,
  };
}

function putRow(tree: Tree, row: BookmarkRow, state: LoadedState): void {
  if (!tree.has(row.id)) {
    tree.set(row.id, rowToNode(row));
    state.loadedPositions.set(row.id, Number(row.position));
  }
}

async function loadEntityRow(
  db: Database,
  scope: Scope,
  entityId: string,
): Promise<BookmarkRow | null> {
  const rows = await db
    .select()
    .from(bookmarks)
    .where(and(eq(bookmarks.id, entityId), inLibrary(scope)))
    .limit(1);
  return rows[0] ?? null;
}

async function loadLiveChildrenOf(
  db: Database,
  scope: Scope,
  parentId: string,
  state: LoadedState,
): Promise<void> {
  const condition = isRootId(parentId)
    ? and(inLibrary(scope), eq(bookmarks.rootId, parentId), isNull(bookmarks.deletedAt))
    : and(inLibrary(scope), eq(bookmarks.parentId, parentId), isNull(bookmarks.deletedAt));
  const rows = await db.select().from(bookmarks).where(condition);
  for (const row of rows) {
    putRow(state.tree, row, state);
  }
  state.touchedParents.add(parentId);
}

async function loadParentChain(
  db: Database,
  scope: Scope,
  startId: string,
  state: LoadedState,
): Promise<void> {
  let currentId: string | null = isRootId(startId) ? null : startId;
  let depth = 0;
  while (currentId && depth < 100) {
    const row = await loadEntityRow(db, scope, currentId);
    if (!row) break;
    putRow(state.tree, row, state);
    currentId = row.rootId !== null ? null : row.parentId;
    depth += 1;
  }
}

async function loadSubtree(
  db: Database,
  scope: Scope,
  rootEntityId: string,
  state: LoadedState,
): Promise<void> {
  let frontier = [rootEntityId];
  let depth = 0;
  while (frontier.length > 0 && depth < 500) {
    const rows = await db
      .select()
      .from(bookmarks)
      .where(
        and(
          inLibrary(scope),
          inArray(bookmarks.parentId, frontier),
          isNull(bookmarks.deletedAt),
        ),
      );
    frontier = [];
    for (const row of rows) {
      putRow(state.tree, row, state);
      frontier.push(row.id);
    }
    depth += 1;
  }
}

/**
 * Loads the minimal slice of canonical state required to run the engine for
 * `op`: the entity itself (live or tombstoned), its ancestor chain for cycle
 * detection, the target parent plus its live children for position
 * arithmetic, or the full subtree for deletions.
 */
async function buildState(
  db: Database,
  scope: Scope,
  op: WireSyncOperation,
): Promise<LoadedState> {
  const state: LoadedState = {
    tree: createEmptyTree(),
    loadedPositions: new Map(),
    touchedParents: new Set(),
  };

  const entity = await loadEntityRow(db, scope, op.entityId);
  if (entity) {
    putRow(state.tree, entity, state);
  }

  if (op.type === "DELETE") {
    if (entity && !entity.deletedAt) {
      await loadSubtree(db, scope, op.entityId, state);
      const parent = entity.rootId ?? entity.parentId;
      if (parent) await loadLiveChildrenOf(db, scope, parent, state);
    }
    return state;
  }

  if (op.type === "UPDATE") {
    return state;
  }

  const parentId = op.payload.parentId;
  await loadParentChain(db, scope, parentId, state);
  await loadLiveChildrenOf(db, scope, parentId, state);

  if (op.type === "MOVE" && entity && !entity.deletedAt) {
    const oldParentId = entity.rootId ?? entity.parentId;
    if (oldParentId) {
      await loadLiveChildrenOf(db, scope, oldParentId, state);
    }
  }

  return state;
}

export interface PushOutcome {
  results: PushResult[];
  serverCursor: number;
}

// Serialize writers for this account before allocating sequence numbers.
// An aborted batch leaves neither a visible log entry nor a partial tree.
export async function processPush(
  db: PushDatabase,
  ctx: Scope & { deviceId: string },
  operations: WireSyncOperation[],
): Promise<PushOutcome> {
  return db.transaction(async tx => {
    await tx.select({ id: users.id }).from(users).where(eq(users.id, ctx.userId)).for("update");
    return applyBatch(tx, ctx, operations);
  });
}

async function applyBatch(
  db: Database,
  ctx: Scope & { deviceId: string },
  operations: WireSyncOperation[],
): Promise<PushOutcome> {
  const results: PushResult[] = [];

  for (const op of operations) {
    if (op.userId !== ctx.userId || op.deviceId !== ctx.deviceId) {
      results.push({ operationId: op.operationId, status: "rejected", reason: "identity-mismatch" });
      continue;
    }

    const validation = await validateOwnershipAndParents(db, ctx, op);
    if (typeof validation === "string") {
      // An acknowledged CREATE may be retried after its parent was deleted.
      results.push(await retryOrReject(db, ctx, op, validation));
      continue;
    }

    const inserted = await db
      .insert(syncOperations)
      .values({
        operationId: op.operationId,
        userId: ctx.userId,
        library: ctx.library,
        claimsEntity: validation.claimsEntity,
        deviceId: op.deviceId,
        entityId: op.entityId,
        type: op.type,
        payload: op.payload,
        clientTimestamp: op.timestamp,
      })
      .onConflictDoNothing()
      .returning();

    if (inserted.length === 0) {
      results.push(await retryOrReject(db, ctx, op, "uuid-conflict"));
      continue;
    }

    await applyToCanonical(db, ctx, op);
    results.push({ operationId: op.operationId, status: "applied" });
  }

  const cursorRows = await db
    .select({ value: max(syncOperations.seq) })
    .from(syncOperations)
    .where(inLog(ctx));
  const serverCursor = Number(cursorRows[0]?.value ?? 0);

  return { results, serverCursor };
}

async function retryOrReject(
  db: Database,
  scope: Scope,
  op: WireSyncOperation,
  reason: string,
): Promise<PushResult> {
  const [retry] = await db.select({ claimsEntity: syncOperations.claimsEntity }).from(syncOperations)
    .where(and(
      inLog(scope), eq(syncOperations.operationId, op.operationId),
      eq(syncOperations.deviceId, op.deviceId), eq(syncOperations.entityId, op.entityId),
      eq(syncOperations.type, op.type), eq(syncOperations.payload, op.payload),
      eq(syncOperations.clientTimestamp, op.timestamp),
    ));
  if (!retry) return { operationId: op.operationId, status: "rejected", reason };
  // Older builds could persist the initial UUID claim without its row.
  // Never replay an old edit over a newer value or an existing tombstone.
  if (retry.claimsEntity && !(await loadEntityRow(db, scope, op.entityId))) {
    if (reason !== "uuid-conflict") return { operationId: op.operationId, status: "rejected", reason };
    await applyToCanonical(db, scope, op);
  }
  return { operationId: op.operationId, status: "duplicate" };
}

async function validateOwnershipAndParents(
  db: Database,
  scope: Scope,
  op: WireSyncOperation,
): Promise<string | { claimsEntity: boolean }> {
  // Check global UUID ownership even for CREATE and delete-before-create.
  const [owner] = await db.select({ userId: bookmarks.userId, library: bookmarks.library })
    .from(bookmarks).where(eq(bookmarks.id, op.entityId));
  if (owner && (owner.userId !== scope.userId || owner.library !== scope.library)) {
    return "entity-owned-by-other";
  }
  if (!owner && (op.type === "MOVE" || op.type === "UPDATE")) return "unknown-entity";

  if (op.type === "CREATE" || op.type === "MOVE") {
    const parentId = op.payload.parentId;
    if (!isRootId(parentId)) {
      const parent = await loadEntityRow(db, scope, parentId);
      if (!parent || parent.kind !== "folder" || parent.deletedAt) return "invalid-parent";
    }
  }
  return { claimsEntity: !owner };
}

function toStructuralOp(op: WireSyncOperation): SyncOperation {
  if (op.type === "CREATE" && isSealedPayload(op.payload)) {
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
        title: "",
        ...(op.payload.kind === "bookmark" ? { url: "https://encrypted.invalid/" } : {}),
      },
    };
  }
  if (op.type === "UPDATE" && isSealedPayload(op.payload)) {
    return {
      operationId: op.operationId,
      userId: op.userId,
      deviceId: op.deviceId,
      entityId: op.entityId,
      timestamp: op.timestamp,
      type: "UPDATE",
      payload: { title: "" },
    };
  }
  return op as SyncOperation;
}

async function applyToCanonical(
  db: Database,
  scope: Scope,
  op: WireSyncOperation,
): Promise<void> {
  const state = await buildState(db, scope, op);

  const preDeleteSubtree =
    op.type === "DELETE" ? collectSubtreeIds(state.tree, op.entityId) : [];

  const sealed = isSealedPayload(op.payload) ? op.payload.sealed : undefined;
  const result = applyOperation(state.tree, toStructuralOp(op));
  if (result.status === "deferred") {
    throw new Error(`canonical apply deferred unexpectedly: ${result.reason}`);
  }
  if (result.status === "noop") {
    if (result.reason === "missing" && op.type === "DELETE") {
      // Unknown entity was deleted before its CREATE reached us: persist a
      // placeholder tombstone so a later CREATE cannot resurrect it
      // (mirrors device-side engine behaviour).
      await db
        .insert(bookmarks)
        .values({
          id: op.entityId,
          userId: scope.userId,
          library: scope.library,
          kind: "bookmark",
          title: "",
          deletedAt: new Date(),
        })
        .onConflictDoNothing({ target: bookmarks.id });
    }
    return;
  }

  const now = new Date();
  for (const effect of result.effects) {
    switch (effect.type) {
      case "create": {
        const node = effect.node;
        const rootId = isRootId(node.parentId ?? "") ? node.parentId! : null;
        await db
          .insert(bookmarks)
          .values({
            id: node.id,
            userId: scope.userId,
            library: scope.library,
            kind: node.kind,
            title: sealed ? "" : node.title,
            url: sealed ? null : node.url,
            sealed: sealed ?? null,
            rootId,
            parentId: rootId === null ? node.parentId : null,
            position: node.position,
          })
          .onConflictDoNothing({ target: bookmarks.id });
        break;
      }
      case "update": {
        await db
          .update(bookmarks)
          .set(
            sealed
              ? { title: "", url: null, sealed, updatedAt: now }
              : { title: effect.title, url: effect.url, updatedAt: now },
          )
          .where(and(eq(bookmarks.id, effect.nodeId), inLibrary(scope)));
        break;
      }
      case "move": {
        const rootId = isRootId(effect.parentId) ? effect.parentId : null;
        await db
          .update(bookmarks)
          .set({
            rootId,
            parentId: rootId === null ? effect.parentId : null,
            position: effect.position,
            updatedAt: now,
          })
          .where(and(eq(bookmarks.id, effect.nodeId), inLibrary(scope)));
        break;
      }
      case "delete": {
        const ids = preDeleteSubtree.length > 0 ? preDeleteSubtree : [effect.nodeId];
        await db
          .update(bookmarks)
          .set({ deletedAt: now, updatedAt: now })
          .where(
            and(
              inLibrary(scope),
              inArray(bookmarks.id, ids),
              isNull(bookmarks.deletedAt),
            ),
          );
        break;
      }
    }
  }

  await resyncPositions(db, scope, state);
}

/**
 * The engine keeps sibling positions dense among live siblings; mirror any
 * position drift for parents whose child lists were involved.
 */
async function resyncPositions(
  db: Database,
  scope: Scope,
  state: LoadedState,
): Promise<void> {
  for (const parentId of state.touchedParents) {
    const children = getLiveChildren(state.tree, parentId);
    for (const child of children) {
      const before = state.loadedPositions.get(child.id);
      if (before === undefined || before !== child.position) {
        await db
          .update(bookmarks)
          .set({ position: child.position, updatedAt: new Date() })
          .where(and(eq(bookmarks.id, child.id), inLibrary(scope)));
      }
    }
  }
}
