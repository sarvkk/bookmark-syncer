# Architecture

This document explains the synchronization design: identity, the operation
model, conflict handling, loop prevention, and known limitations of the first
milestone.

## 1. Identifier model

Browser bookmark IDs are **profile-local** and never used as global identity.

```text
global entity ID (uuid)
        ├── Zen on Ubuntu local node id
        └── Zen on CachyOS local node id
```

| Identifier | Scope | Lifetime |
| --- | --- | --- |
| `userId` | account | forever |
| `deviceId` | one extension installation | until device removed |
| `entityId` | one bookmark/folder within one library | forever (tombstoned on delete) |
| `operationId` | one synchronization operation | forever (log + idempotency key) |

Root folders are *not* entities because browsers expose different root
structures. The protocol defines three canonical root slots — `toolbar`,
`menu`, `other` — and each adapter resolves them onto real browser nodes:

* **Chromium** (`folderType` when available, title fallback): `toolbar` →
  Bookmarks bar, `other` → Other bookmarks. There is no menu-bar folder, so
  `menu` maps to the bookmarks bar.
* **Firefox/Zen** (stable id suffixes, locale-independent): `toolbar_____`
  / `menu________` / `unfiled_____`.

Adapters live in `apps/extension/src/adapters/`. Supporting a new browser
means writing an adapter; nothing else changes.

## 2. Operations

Changes are represented as operations, never as whole-tree replaces:

```ts
{
  operationId,          // uuid, globally unique → idempotency key
  userId, deviceId,
  entityId,             // global bookmark/folder id
  type,                 // CREATE | UPDATE | MOVE | DELETE
  payload,              // discriminated union per type
  timestamp             // client wall clock, informational
}
```

Lifecycle:

```text
local bookmark event
        ↓ loop-guard check (sync-generated? → ignore)
build operation (needs parent/entity mappings)
        ↓ pendingOps queue (browser.storage.local, survives restarts)
push batch → server appends to sync_operations log
        ↓ ack (applied) or duplicate → dequeue
pull ops after lastCursor → apply through engine → browser mutations
```

## 3. Determinism and conflicts

The server assigns each accepted operation a monotonic `seq` at arrival.
Devices in one library replay the same total order via `/sync/pull?cursor=N`, so the
**last operation in server sequence wins** — a well-defined LWW variant that
requires no clock synchronization between devices.

Deterministic engine rules (`packages/sync/src/engine.ts`, unit-tested):

| Case | Behaviour |
| --- | --- |
| duplicate CREATE / DELETE | no-op, converges |
| UPDATE/MOVE on deleted entity | ignored — deletes are tombstones, never resurrected |
| CREATE for tombstoned entity | ignored |
| folder DELETE | cascades to entire subtree |
| concurrent MOVEs | both applied in seq order; final position = later op's request clamped into range |
| move folder into own descendant | rejected (`cycle`) |
| out-of-order arrival | engine returns `deferred` and the extension retains the ordered remainder of the page |
| positions | dense indices over live siblings; insertion shifts later siblings |

Because application is a pure function of `(tree, op)` and the op order is
total and identical everywhere, all replicas converge without clocks.

## 4. Server-side canonical state

The API applies accepted operations to the materialized `bookmarks` table
using the **same engine package** as devices (`apps/api/src/sync-service.ts`),
loading only the required slice of state (parent chain, sibling sets,
subtree). The operation log is authoritative; the table is a derived view
that serves the development dashboard.

Each push takes a row lock on the account before assigning sequence numbers.
The log and bookmark rows commit in one PostgreSQL transaction per batch.
A database failure rolls back the batch, so clients can retry it unchanged.
Neon pushes use a request-scoped WebSocket connection for interactive
transactions. Other Neon queries continue over HTTP. An exact retry of a
pre-transaction UUID claim can restore a missing row when its parent is
still valid. Retries leave existing rows and tombstones untouched.

The server uses the authenticated device row's platform to scope bookmarks
and operations by `(user_id, library)`. Pairing records the adapter once.
Device names, OS and sync request fields cannot switch libraries. A paired
device can invite either platform, so the split prevents accidental merging
within an account. It provides no protection against a compromised account.

Sequence numbers are global and can have gaps. Pull accepts zero or a
sequence in the caller's library. Push reports that library's maximum.
Each device has one immutable platform and owner, so its ID also scopes its
stored cursor. Legacy devices retain their cursors but cannot sync bookmarks.
The loopback dashboard defaults to the archived tree. Use
`/bookmarks/tree?library=chromium` or `?library=firefox` for a live tree.

Entity and operation UUIDs remain globally unique. A partial unique index
reserves a new entity ID on the first CREATE or delete-before-create log
entry, even if two libraries race before the canonical insert. Only the
original operation in its own library receives a duplicate acknowledgement.

## 5. Initial merge and event handling

A new installation persists its device credentials and a merging flag.
It folds every pull page from cursor zero into an in-memory engine tree.
Missing dependencies or a failed page stop the merge before browser writes.
Only live nodes reach the browser, parent first. Each can claim one
unmapped child with the same kind, title and URL under the resolved parent.
The extension then traverses the full local tree once per physical root and
queues creates for unmatched items, including nested folders. Mappings, queue
and cursor are saved together. A restart before that save repeats matching.

Sync cycles and bookmark handlers share a serial queue. Remote creates and
removals leave mappings that make their events redundant. Updates and moves
register expected events by local ID and changed values before the browser
call. The next cycle clears leftover expectations. A device replays its own
updates and moves in sequence to resolve intervening writes from other devices.
Browser mutation and storage writes are separate operations, so a crash can
still require reconciliation.

## 6. Local state

Extension-local storage contains the API origin, user and device IDs,
device bearer, root and entity mappings, tombstone IDs, cursor, pending local operations,
rejected local operations, deferred remote operations, merge flag, status and retry time. Only local
operations enter push. Alarms retry every minute subject to backoff.

The extension saves each pull page and its cursor together before applying it.
On a failed browser write it rebuilds the mirror and retries once. If that
fails, the next cycle resumes at the failed operation before pulling more.
Later edits cannot overtake that write.

The extension sets aside explicitly rejected uploads and reports their count.
They remain in local storage for manual recovery and do not block other uploads
or downloads. If a remote deletion covers a rejected change, the extension
keeps the local subtree and removes its sync mappings. Back up that copy and
recreate wanted items under a synced folder. Network failures leave the
outgoing batch queued for retry.

## 7. Authentication

See [personal sync](personal-sync.md) for the operator workflow. The configured
email selects one personal account. An operator bearer or a paired device authorizes
creating a pending device. Its unique token hash is prefixed with `invite:`.
One conditional SQL update checks the digest and database creation time and
replaces it with a separate `paired:` digest. Concurrent redemptions compete
for the same row. Expired pending rows are inert and remain until cleaned up.
A paired bearer also requires the matching user and device headers.
Legacy unprefixed hashes and user-bearer endpoints work only in isolated dev mode.

## 8. Hardening in place

* **Rate limiting** — fixed-window per-IP limiter on `/auth/*` (10/min) and
  `/sync/*` (120/min). In-memory and per-isolate: abuse mitigation rather
  than a hard guarantee.
* **Ownership enforcement** — every pushed operation is checked against a
  global ownership lookup. References outside the account or library are
  rejected (`entity-owned-by-other`) and never enter the log.
* **Identity binding** — device tokens are bound to their exact
  `(userId, deviceId)` pair; mismatches are rejected before any state is read.
* **Input validation** — every operation payload passes Zod schemas at the
  network boundary; malformed batches are rejected wholesale (400).

## 9. Known limitations / roadmap

* Pull replays full history from cursor 0 on first sync; fine for personal
  use, snapshot bootstrap is a future optimization.
* No end-to-end encryption yet (roadmap item).
* Simultaneous initial imports may create duplicates. Pair one installation at a time.
* Bookmark separators (Firefox) are ignored rather than synchronized.
* Rate limiter state resets on Worker eviction; move to durable storage if
  strict limits become necessary.


## Manual tab snapshots

The popup saves snapshots. Choosing which saved tabs to open happens on the
extension page `chooser.html`, which uses the same tabs API and local
encryption key. The popup calls the same WXT tabs API on Chromium and Firefox. It stages
one explicit capture in local storage keyed by origin, account and device
until the upload is acknowledged or the user discards it. Bookmark alarms,
startup and shutdown never capture or open tabs.

Paired device authentication protects all tab routes. Development tokens
cannot access snapshots. The API rate limit is 60 requests per IP per minute
per isolate. `POST /tabs` accepts only a bounded nonempty array under
`tabs` and upserts by authenticated device ID with a database timestamp.
The last successful write replaces the previous snapshot. It also upserts
`tab_snapshot_history`, which keeps the fullest capture per device and UTC hour
(the newest wins a tie) and drops that device's entries after 30 days.
`GET /tabs/history` lists dated metadata and `GET /tabs/history/:id` returns one
encrypted snapshot, with the same ownership check. Clients group entries by
local calendar day. `GET /tabs`
lists metadata for the account's 100 most recent sources. `GET /tabs/:source`
checks ownership through the devices table before returning URLs and titles.
`DELETE /tabs` removes only the caller's snapshot and history. No bookmark operations
or cursors are involved.
