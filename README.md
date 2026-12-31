# Open tabs and bookmark sync

Save tabs in Helium or Zen on Ubuntu and reopen selected pages on CachyOS,
or go the other way. Each paired installation keeps one manual snapshot
in PostgreSQL. The source can shut down after upload. The destination
opens new tabs only when you select them and click **Open selected**.

One personal account has two bookmark libraries. Helium syncs with Helium
across Ubuntu and CachyOS. Zen syncs with Zen. Brave shares the Chromium
library with Helium. Manual tab snapshots work across both libraries.

Supported browsers:

| Browser | Engine target | Adapter |
| --- | --- | --- |
| Brave | Chromium (MV3) | `chromiumAdapter` |
| Helium | Chromium (MV3) | `chromiumAdapter` |
| Zen | Firefox (WebExtensions) | `firefoxAdapter` |

Chrome, Edge, Arc and other WebExtensions browsers can be added by writing a new
adapter only — the sync protocol, engine, and database model are browser-agnostic.

## Repository layout

```text
apps/
  extension/   WXT + React browser extension (background service worker + popup)
  api/         Hono API deployed to Cloudflare Workers
  web/         Minimal dashboard (Vite + React, Cloudflare Pages)
packages/
  shared/      Zod schemas and types: operations, protocol contracts, IDs
  sync/        Deterministic sync engine (pure functions, fully unit-tested)
  db/          Drizzle ORM schema, migrations, Neon PostgreSQL client
docs/
  architecture.md   ID model, conflict strategy, loop prevention, limitations
```

## Personal sync on Ubuntu and CachyOS

Follow the [setup and smoke test](docs/personal-sync.md) for a local API,
a two-machine SSH tunnel or an HTTPS Worker. Use disposable profiles first.
**Connect uploads and merges bookmarks.** The API and database can read
titles and URLs, including private links and query parameters.

The operator issues a five-minute, single-use invitation. Each paired
installation can invite the next one. Email registration and the dashboard
are restricted to explicit local development. Before migrating to
`0002_bookmark_libraries`, [back up and review legacy installations](docs/personal-sync.md#upgrade-from-a-shared-library).
Old history stays archived and each installation must pair again.

## Development commands

```bash
bun run typecheck        # strict TypeScript across all workspaces
bun test                 # engine unit tests + API smoke/integration tests

# DANGER: API tests drop and recreate the public schema. Use a disposable DB only.
docker run -d --name syncer-pg -e POSTGRES_PASSWORD=postgres -p 127.0.0.1:54329:5432 postgres:16-alpine
TEST_DATABASE_URL="postgres://postgres:postgres@localhost:54329/postgres" bun test apps/api
```

See [architecture](docs/architecture.md) for ordering, retries, root mappings
and known limitations.
