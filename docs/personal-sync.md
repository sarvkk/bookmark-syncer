# Pair Ubuntu and CachyOS

Use a disposable PostgreSQL database and clean browser profiles with native
bookmark sync disabled. Populate them only with synthetic links. Back up both
libraries before any later use with real profiles. Do not copy browser profile
files, extension storage or credentials between installations.

Use one account for all four installations. Helium on Ubuntu and Helium on
CachyOS sync the Chromium library (also used by Brave). Zen on both systems
syncs the Firefox library. Only manual tab snapshots span both libraries.
To copy bookmarks across engines once, review a browser-native HTML export
and import selected links into the destination. They become independent copies.

## Upgrade from a shared library

1. Pause edits. Export each profile’s bookmarks separately using the browser
   bookmark manager. Back up PostgreSQL and verify the backups. Record pending
   edits and deletions separately. An HTML export captures only live links.
2. Before upgrading, finish any pending tab upload or explicitly discard its
   local copy. Delete unwanted server snapshots from their original source.
   Check the old bookmark queue on every installation. Only finish syncing
   against the old API if you intend those changes to reach the old shared
   tree. Otherwise keep the old profile and queue intact and reconcile edits
   manually in a fresh profile. Never clear storage or uninstall with pending
   changes. Re-pairing is blocked with pending or deferred bookmark operations.
3. Stop old API instances and disable old extension builds. Apply migrations
   through `0004_tab_history` and upgrade all API instances before
   pairing with the new builds. Never run the old API against the upgraded
   database. It cannot distinguish the new libraries or encrypted envelopes.
4. Keep the same personal email. The migration archives existing bookmarks,
   tombstones and operations under `legacy`. It preserves devices, cursors and
   tab snapshots. Old tokens cannot sync bookmarks. Re-pairing issues a new
   installation ID. Existing snapshots remain readable under their original
   sources. Revoke unused credentials without deleting device rows.
5. Prepare one reviewed starting tree per engine. A previously mixed profile
   still contains both browsers’ links. Prefer a clean profile and import only
   the desired items. If reusing a profile with empty queues, remove unwanted
   copies **while sync is disabled** after verifying backups. Connect resets
   extension mappings, tombstones and cursor and merges all live local items
   into that engine’s library. No legacy operations replay. Check the result
   before pairing its peer, then repeat for the other engine.

## Choose a backend before pairing

For dual boot, both systems need access to **the same persistent database**.
Use a private HTTPS API on a reachable host or run the local API on each OS
with the same remote PostgreSQL database and personal email. In the latter
case use the same loopback origin on both installations. Run migrations
once against that database, through `0002_bookmark_libraries`.
Keep database credentials on the API side. Ubuntu-only localhost and an
SSH tunnel to a powered-off Ubuntu installation cannot serve CachyOS.

## Local API on Ubuntu

Run from the repository root on a machine with Bun and the workspace
dependencies installed (`bun install --frozen-lockfile` on a build host).
Use a private Bash shell with tracing off. Supply a PostgreSQL URL for an
existing disposable database when prompted. The commands below create a new
local config and refuse to overwrite an existing one.

```bash
umask 077
read -rsp 'PostgreSQL URL: ' DATABASE_URL
echo
export DATABASE_URL
bun run --cwd packages/db migrate
(
  set -C
  printf 'DATABASE_URL=%s\nPERSONAL_EMAIL=owner@example.org\nBOOTSTRAP_SECRET=%s\n' \
    "$DATABASE_URL" "$(openssl rand -hex 32)" > apps/api/.dev.vars
)
bun run --cwd apps/api dev
```

For an existing config, edit the three unquoted values in
`apps/api/.dev.vars` directly. Environment variables override the file.
The Bun server listens on 127.0.0.1 port 8787. Check
`curl -fsS http://localhost:8787/health`. The email is a server-selected
account key. No verification email is sent. For an upgrade, use the existing
lowercase email and database. The original migration remains unchanged.

For separate machines, keep the API running. From CachyOS, forward the
same loopback port over an existing trusted SSH connection to Ubuntu.
Replace the SSH destination with your own.

```bash
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:8787:127.0.0.1:8787 user@ubuntu-host
```

Verify the same health URL on CachyOS. For dual boot use an always-reachable
HTTPS API or run the same local API against the same reachable database on
both systems. A stopped Ubuntu installation cannot serve CachyOS.

## Optional HTTPS deployment

Use an existing Cloudflare Worker environment and Neon PostgreSQL database.
Set `DATABASE_URL` in the migration shell and run the migration above.
With Wrangler authenticated and Node 22 available, use these commands
from the repository root. Enter values at the secret prompts. Use a fresh
`openssl rand -hex 32` value in a private terminal for the bootstrap secret.
Keep it available to the operator until the first pairing.

```bash
cd apps/api
bun run deploy
bun run wrangler secret put DATABASE_URL
bun run wrangler secret put PERSONAL_EMAIL
bun run wrangler secret put BOOTSTRAP_SECRET
cd ../..
```

Use the resulting HTTPS origin with no path or credentials. Keep dev auth
off. An unconfigured bootstrap returns 404. After pairing, run
`bun run wrangler secret delete BOOTSTRAP_SECRET` in `apps/api`.
Locally remove that line and restart the Bun server. Existing device tokens
and outstanding five-minute invitations continue to work. Configure a new
secret temporarily for recovery. The deployment path here targets Workers.

## Build and pair

1. In a separate build shell, set the public origin and build both bundles.
   For Workers replace the local origin with the exact HTTPS origin. Copy
   only the resulting extension directories to the test machines.

   ```bash
   export SYNC_API_URL=http://localhost:8787
   bun run --cwd apps/extension build
   bun run --cwd apps/extension build:firefox
   ```

2. On Ubuntu, open a disposable Brave or Helium profile. Visit
   `chrome://extensions`, enable Developer mode, select **Load unpacked**
   and choose `apps/extension/.output/chrome-mv3`. For Zen, visit
   `about:debugging#/runtime/this-hub`, choose **Load Temporary Add-on**
   and select `apps/extension/.output/firefox-mv2/manifest.json`. Temporary
   add-ons need reloading after restart. Check the origin in the popup.
3. In a private operator shell at the repo root, set `SYNC_API_URL` as above.
   For local use read the secret from the ignored config. For Workers replace
   the first command with `read -rsp 'Bootstrap secret: ' secret`.
   The bearer goes to curl on stdin. Do not share the terminal output.

   ```bash
   secret=$(sed -n 's/^BOOTSTRAP_SECRET=//p' apps/api/.dev.vars)
   printf 'Authorization: Bearer %s\n' "$secret" |
     curl -fsS -X POST -H @- "$SYNC_API_URL/auth/bootstrap"
   unset secret
   ```

4. Name the installation **Helium on Ubuntu** or **Zen on Ubuntu**.
   Paste only the returned `code` into the popup and press **Connect**.
   Wait for a successful last sync and zero pending operations. Keep the
   profile open and avoid editing during import. Disable bootstrap as above.
5. On CachyOS load the matching bundle by the same steps. Use a distinct
   name such as **Helium on CachyOS** or **Zen on CachyOS**. In Ubuntu's
   paired popup choose **Pair another browser**. Transfer the code privately
   and use it on CachyOS within five minutes. Repeat with a fresh code for
   each additional Brave, Helium or Zen profile. In dual boot, issue the
   code just before reboot or use operator recovery on the destination.
6. Expand **Helium bookmarks** or **Zen bookmarks** and press **Sync now** on CachyOS, then Ubuntu. Routine reconnects use the
   saved credentials and queue. After an interrupted pull use **Sync now**.
   A lost pairing response may require a fresh code. Never clear extension
   storage with pending changes. For old installations follow
   [the upgrade steps](#upgrade-from-a-shared-library) first.

## Transfer tabs across a reboot

1. Pair each installation once and set up (first device) or enter (subsequent
   devices) your account’s end-to-end encryption passphrase (12+ characters).
   Use the Chromium build for Helium on both systems and the Firefox build for
   Zen on both. All paired installations can read and decrypt each other's
   snapshots across engines. Pairing merges bookmarks only within the same
   engine.
2. **Auto-sync open tabs** is enabled by default. After you open, close, or
   navigate tabs, the extension waits briefly, encrypts your eligible open tabs
   in the browser with AES-256-GCM, and updates this installation's snapshot
   automatically (skipping unchanged snapshots and empty captures). You can also
   click **Save open tabs now** right before rebooting for immediate
   confirmation, or uncheck **Auto-sync open tabs** to pause automatic uploads.
3. Shut down the source. On the other OS, start the API if running it
   locally. Open the popup and choose the source name (the list auto-refreshes
   while the popup is open, or click **Refresh**). The extension decrypts the
   snapshot locally. Check one page or **Select all**, then **Open selected**.
   Verify the original tabs stay open. Repeat in reverse and across engines.
4. To test offline recovery, disconnect the source from the API and save.
   An unconfirmed manual upload stays in local extension storage. Reconnect and
   **Retry upload** to send that same capture, even if the tabs changed.
   **Discard local copy** cancels a retry. Auto-sync retries automatically on
   the next alarm cycle when connectivity returns. A lost reply can mean the API
   already stored the snapshot. Refresh to check. The destination cannot
   retrieve a local-only copy while the source is off.
5. On the source, choose **Delete my snapshots** and confirm. This deletes the
   latest snapshot and its dated history from the API and pauses auto-sync for this device so it is not
   immediately re-uploaded. This leaves opened tabs and bookmarks alone.

### Tab groups, dates and comparison

Snapshots include the name and color of each tab group, encrypted with the tabs.
**Open selected** puts tabs back in their group, joining an open group with the
same name and color in that window. Browsers without the tab groups API
open the same tabs ungrouped. Update every installation together: older builds
cannot read snapshots that contain groups.

Choose a **Day** to list that day's snapshots from every device. The API keeps
the fullest capture of each hour for 30 days, so a tab opened and closed between
captures can be missing. Each link shows **Open now** if this browser has the
page open, and **Checked** if you opened it from a snapshot here or chose **Mark
checked**. **Select all new** skips both. Page anchors are ignored when
comparing; query strings are not. Checked marks are stored as hashes on this
installation only, limited to the latest 5,000, and do not sync.

Saving replaces only this installation's latest snapshot. Empty captures leave the
previous save intact. The extension skips private tabs, internal pages, files,
non-HTTP(S) links, URLs with embedded login credentials and URLs over 4096
characters. It limits titles to 512 characters and rejects uploads over 200
eligible tabs or 256 KiB plaintext. Titles and URLs are encrypted client-side
with AES-256-GCM before upload; the API and database store only ciphertext and
metadata (`deviceId`, `count`, `savedAt`). The latest snapshot persists until
replaced or deleted; dated history expires after 30 days. Only links transfer, without cookies, login sessions, window layout
or form contents.

## Bookmark smoke test

* Run the following checks once per engine. Use a distinct test URL per
  engine and verify it never appears on either installation of the other.
* Before pairing, create toolbar folder Work on both sides. Add the same
  title and URL `https://example.org/common` in each. Add a nested folder
  with `/ubuntu` on Ubuntu and a separate `/cachy` link on CachyOS.
* After Ubuntu syncs, create, sync, delete and sync a disposable link.
  Put an identical link on CachyOS before pairing it. After both sync,
  check for one common link, both unique links and the preserved local
  copy of the historical deletion. Repeat sync twice and check counts.
* Rename and move a test link on Ubuntu. Sync both ways. Take one profile
  offline, edit the same title on both, sync the online installation,
  then reconnect and push the offline edit last. Verify that title wins.
  Delete one synthetic link after pairing and verify removal propagates.
* Retry a spent code in a fresh profile and try a code after five minutes.
  Both must fail. Check that the original device still syncs.

## Boundaries and limitations

Bookmark titles, bookmark URLs, tab titles, and tab URLs are encrypted
client-side with AES-256-GCM (using a key derived from your passphrase via
PBKDF2-SHA256, 600,000 iterations, random 16-byte salt, and AAD bound to user,
library/device, entity, and operation type). The API and database never receive
the passphrase or encryption key and cannot read bookmark/tab titles or URLs.
Structural metadata remains visible to the server: account email, device names,
library (`chromium`/`firefox`), bookmark kind/order/parent UUIDs, operation
timestamps/types, and tab counts/snapshot timestamps. If you forget your
encryption passphrase, encrypted data cannot be recovered.

The extension stores the derived encryption key and reusable device bearer in
local profile storage. Anyone with access to your browser profile storage can
decrypt your synced data and invite more devices. Protect backups and disable
request-body and authorization logging. Never put secrets in build variables,
URLs, screenshots, source control or chat.
The database stores SHA-256 digests of random credentials. To revoke a
compromised device, invalidate its token hash in PostgreSQL using
`UPDATE devices SET token_hash = 'revoked:' || id::text WHERE id = '<device UUID>';`
with the exact device UUID. Review other paired and pending installations.
Deleting device rows cascades into operation history.

Matching is one-to-one by parent, kind, title and exact URL. Different
titles or paths remain separate. Chromium maps the Firefox menu onto
the toolbar. Separators and mobile roots are outside sync. Large histories,
deep trees, unsupported URLs and service limits may interrupt a cycle.
Check popup errors and queue counts. Uploads are batched and first sync
reads the entire log. Pair sequentially to avoid concurrent imports.

For legacy dashboard/API tests only, use a separate disposable local database,
unset both personal settings and set `ENABLE_DEV_AUTH=1` for the Bun server.
`DISABLE_DEV_AUTH=1` overrides it. Registration accepts an unverified new email
and rejects repeats with 409. Never enable it against a personal database.
