# flighty-mcp (Mac mini)

An unofficial MCP server for [Flighty](https://flighty.com), running as a LaunchAgent on the
Mac mini behind the `mini` Cloudflare Tunnel and Cloudflare Access. Forked from
[swiftyspiffy/flighty-mcp](https://github.com/swiftyspiffy/flighty-mcp). It used to run as a
Cloudflare Worker with D1, a Queue and a cron trigger; it moved to the mini to cut Cloudflare
costs, with the same tools and the same account cache, now in local SQLite.

Clients connect to `https://flighty-mcp.odell.io/mcp` and sign in with Cloudflare Access.
There is no static `MCP_TOKEN` bearer. `flightyToken` in the config is the Flighty account
credential. A client may send `X-Flighty-Token` to use a different Flighty account.

Not affiliated with or endorsed by Flighty. **Adding and editing are enabled by
default. Account deletion is disabled.**

## How it runs

| Worker piece | On the Mac mini |
| --- | --- |
| Worker `fetch` on `flighty-mcp.odell.io` | Express on `127.0.0.1:8712`, published through the `mini` tunnel |
| D1 database `flighty-mcp` | SQLite at `~/.flighty-mcp/flighty.db` (better-sqlite3, WAL), same tables and queries |
| `wrangler d1 migrations` | Versioned migrations in `src/db.ts`, applied on start and recorded in `schema_migrations` |
| Queue `flighty-mcp-sync` | In-process queue (`src/local-queue.ts`): one message at a time, 5 retries with backoff |
| Cron `0 * * * *` | Timer at the top of every hour, plus a catch-up sync shortly after start |
| Worker secrets | `~/.flighty-mcp/config.json` (mode 600) or LaunchAgent environment |
| Access JWT check in the Worker | The same check in Express on every `/mcp` request |
| Deploy on push | Release to GitHub Packages; the mini's hourly updater installs it |

## The account cache

A full Flighty sync is several protobuf pages. Reads (`list_flights`, `get_account_records`,
catalog search, `sync_account`) are served from the local cache. A refresh decodes **one
page at a time**, writes the trimmed records, and checkpoints the cursor; the remaining
pages continue through the local queue. The published generation flips only after the last
page, so a crash or restart cannot replace a good snapshot with a partial one. Every hour
the service refreshes the default account.

The cache is only a cache: nothing in it is the source of truth, and deleting
`flighty.db` is safe. The first sync after the move rebuilds it from Flighty, so no data is
copied from D1.

Tracked flights and friends' flights are stored. `list_flights` with
`mine_only=false` returns them, with `owner_name`, `friend_id`, `shared`, and
`relationship`. `mine_only=true` stays limited to this account's My Flights.
`get_flight` serves a cached flight, including a friend's, before calling
Flighty. `get_account_records` for flight categories stays limited to this account.

## Install on the Mac mini

Prerequisites: Homebrew `node@22`, `python3`, and the `mini` tunnel (already running for the
other services). Port **8712** is reserved for this service.

```bash
git clone https://github.com/austinodell/flighty-mcp ~/src/flighty-mcp
cd ~/src/flighty-mcp
./deploy/install.sh --with-updater
```

That builds, writes a localhost-only `~/.flighty-mcp/config.json`, installs
`io.odell.flighty-mcp` (logs: `/usr/local/var/log/mini/flighty-mcp.log`) and the hourly
updater `io.odell.flighty-mcp-update`. The updater needs `~/.npmrc` with a `read:packages`
token:

```
@austinodell:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=<token with read:packages>
```

Then edit `~/.flighty-mcp/config.json` (it reloads on save):

```json
{
  "allowedHosts": ["localhost", "127.0.0.1", "flighty-mcp.odell.io"],
  "cloudflareAccess": { "teamDomain": "aodell.cloudflareaccess.com", "aud": "<AUD tag>" },
  "flightyToken": "<Flighty token>"
}
```

Fill the cache once and check:

```bash
FLIGHTY_MCP_CONFIG=~/.flighty-mcp/config.json node dist/index.js --sync
FLIGHTY_MCP_CONFIG=~/.flighty-mcp/config.json node dist/index.js --self-test
curl -s http://127.0.0.1:8712/health
```

Add `flighty-mcp.odell.io` to `allowedHosts` only after `cloudflareAccess` is set. Without
Access, `/mcp` answers only direct localhost requests and refuses anything that looks
tunneled (a public `Host`, `Cf-Ray` or `Cf-Connecting-Ip`).

### Cloudflare setup

1. **Access application** `flighty-mcp` (self-hosted, `flighty-mcp.odell.io`, Managed OAuth,
   one Allow policy for Austin's emails) stays as it is. Its **AUD tag** goes in
   `cloudflareAccess.aud`.
2. **Cutover:** remove the Worker's custom domain for `flighty-mcp.odell.io`, then add the
   public hostname `flighty-mcp.odell.io` → `http://127.0.0.1:8712` on the `mini` tunnel
   (Zero Trust → Networks → Tunnels → mini → Public hostnames). The tunnel creates the DNS record.
3. **MCP Server Portal:** the portal entry for `https://flighty-mcp.odell.io/mcp` keeps
   working because the URL does not change.
4. **Clean up** once the mini serves traffic: delete the `flighty-mcp` Worker, the
   `flighty-mcp-sync` queue and the `flighty-mcp` D1 database, and the repository secrets
   `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` if nothing else uses them.

## Releases

Releasing is automatic, using [semantic-release](https://semantic-release.gitbook.io) and [Conventional Commits](https://www.conventionalcommits.org) (config in `.releaserc.json`), the same as `photos-mcp`. Pull requests run **Test**. On each push to `main`, **Publish** runs the tests, then semantic-release reads the commits since the latest `vX.Y.Z` tag:

| Commit | Release |
|---|---|
| `feat: …` | minor |
| `fix: …`, `perf: …`, `revert: …`, `deps: …` | patch |
| `feat!: …` (any type with `!`), or `BREAKING CHANGE:` in the body | major |
| `docs:`, `chore:`, `ci:`, `test:`, `refactor:`, anything else | none |

A release publishes `@austinodell/flighty-mcp` to GitHub Packages and creates the `vX.Y.Z` tag and a GitHub Release. Within the hour, `deploy/update.sh` on the mini installs it into `~/services/flighty-mcp`, verifies better-sqlite3, restarts the LaunchAgent and rolls back if `/health` fails. It never downgrades. The committed `package.json` version stays `0.0.0-development`; a git checkout reports `git describe`. **Give PRs a Conventional title**; a squash merge uses it as the commit message.

## Connecting a client

| Setting | Value |
| --- | --- |
| Server URL | `https://flighty-mcp.odell.io/mcp` |
| Auth | Cloudflare Access Managed OAuth. The client discovers Access's OAuth endpoints from the `401` response and the user signs in through Access. |
| Optional header | `X-Flighty-Token: <Flighty token>` overrides `flightyToken` for that request |

Claude Code:

```bash
claude mcp add --transport http --scope user flighty https://flighty-mcp.odell.io/mcp
```

On the mini itself, `node dist/index.js --stdio` serves the default account over stdio.

Then ask **"Use Flighty to show my upcoming flights."** If the cache is empty, ask it
to call `refresh_cache` or wait for the hourly sync.

## Get your Flighty token

On your iPhone:

1. Open a flight and scroll down its details page to **Report Data Issue**.
2. **Press and hold that standalone button for about one second.** Use the button
   on the page, not the item inside the flight’s menu.
3. Choose **Apple Mail** if prompted. Find **CloudKit-Debug-Log.txt** in the draft.
4. Save the attachment to your computer. If you email it to yourself, replace the
   support recipient with your own address first.
5. Open the file in a text editor and find **`Current token:`**. Copy just the long
   value after the colon, without spaces or quotation marks.

[![Six-step illustrated guide to getting your Flighty token](docs/images/flighty-token-guide.png)](docs/images/flighty-token-guide.png)

**Keep this token and the attachment private. They give access to your account.**
The regular Settings → Help email usually includes only app logs. These steps
were verified with Flighty 4.11.1; the shortcut may change.

## Configuration

`~/.flighty-mcp/config.json` (or `FLIGHTY_MCP_CONFIG`). Environment variables override it.

| Key | Env override | Default | Purpose |
| --- | --- | --- | --- |
| `port` | `FLIGHTY_MCP_PORT` | `8712` | Listens on `127.0.0.1` only |
| `allowedHosts` | `FLIGHTY_MCP_ALLOWED_HOSTS` | `[]` | Host header allowlist (DNS-rebinding protection) |
| `cloudflareAccess.teamDomain` / `.aud` | `CF_ACCESS_TEAM_DOMAIN` / `CF_ACCESS_AUD` | none | Verify the Access JWT (signature, issuer, audience, expiry) |
| `flightyToken` | `FLIGHTY_TOKEN` | none | Flighty account credential. `X-Flighty-Token` overrides it |
| `dbPath` | `FLIGHTY_MCP_DB` | `~/.flighty-mcp/flighty.db` | Local SQLite cache |
| `hourlySync` | `FLIGHTY_MCP_HOURLY_SYNC` | `true` | Sync the default account every hour and after start |
| `allowWrites` | `FLIGHTY_ALLOW_WRITES` | `true` | Set to `false` for read-only access |
| `allowAccountDeletion` | `FLIGHTY_ALLOW_ACCOUNT_DELETION` | `false` | Separate account-deletion permission |
| `syncPagesPerRun` | `FLIGHTY_SYNC_PAGES_PER_RUN` | `1` | Pages per queue step before the queue continues |
| `timeout` | `FLIGHTY_TIMEOUT` | `60` | Upstream request timeout in seconds |
| `maxPages` | `FLIGHTY_MAX_PAGES` | `100` | Maximum pages per account sync |
| `cacheTtl` | `FLIGHTY_CACHE_TTL` | `120` | Lifetime in seconds of the in-memory account snapshot |
| `locale` / `userAgent` / `deviceId` | `FLIGHTY_LOCALE` / … | app defaults | Request header overrides |
| `flightyBuildToken` | `FLIGHTY_BUILD_TOKEN` | none | Optional app build token header |
| `logLevel` | `FLIGHTY_MCP_LOG_LEVEL` | `info` | Logs go to stderr (the LaunchAgent log) |

Secrets never belong in tool arguments, the repository, or the plist when the config file can hold them.

## API and tools

| Tools | What they do |
| --- | --- |
| `list_flights`, `sync_account`, `get_account_records`, `refresh_cache` | Read the cached account. Responses include `cache_age_seconds` and `last_refreshed`. `refresh_cache` and `refresh: true` start a sync |
| `search_flights`, `get_flight`, `poll_flight` | Search schedules and check flight details |
| `search_airports`, `search_airlines`, `search_aircraft_types`, `search_metro_areas` | Resolve names and codes from the cache |
| `get_schema`, `get_endpoint_catalog` | Explore supported routes and protobuf fields |
| `get_server_info` | Running version, uptime and where the cache database lives |
| `subscribe_flight`, `delete_flight`, `set_flight_archived`, `set_flight_mine` | Track, remove and organize flights |
| `update_ticket`, `set_flight_note`, `upsert_manual_flight` | Edit bookings, notes and manual flights |
| `apply_changes` | Advanced access to all 43 sync actions |
| `wait_for_sync` | Wait for an update notification |

Additional tools cover airport boards, radar, imports/exports, sharing and friends.
Browse the [full endpoint list](docs/endpoints.md), [sync actions](docs/sync-actions.md)
and [API contracts](docs/api.md).

Resources: `flighty://flights/{when}`, `flighty://account/{kind}` and
`flighty://schema/{name}`. Account resources return up to 200 records; tools support pagination.

## Upstream concerns

- **Unofficial API:** New Flighty versions may require verifying protobuf
  definitions, routes, headers and the token-export shortcut.
- **Writes are experimental:** Live validation is limited. Supervise changes and
  verify saved values. Account deletion has a separate switch.
- **Updates may replace fields:** Omitted fields can clear existing values in generic
  sync actions. `update_ticket` merges current data before changing supplied fields.
- **Ticket timestamps:** Flighty may reset `created` when a ticket is edited.
  `update_ticket` preserves other editable ticket values, not server-owned timestamps.
- **Request pacing:** Manual refreshes reuse a complete snapshot for 60 seconds.
  The hourly timer refreshes the default `flightyToken` account. Writes enqueue a
  refresh for that account. Server quotas are undocumented; writes are never retried
  automatically.
- **Credentials can change:** Account tokens may be rejected or revoked.
  An observed JWT without an expiry claim does not guarantee permanent access.

## Local development

```bash
npm install
npm run typecheck
npm test
npm run dev        # tsx src/index.ts, localhost only
```

Tests use synthetic fixtures with a mocked `fetch` and an in-memory SQLite cache, and never
reach Flighty. `test/deploy.test.ts` exercises `deploy/update.sh` with stubbed `npm` and
`launchctl`. Protobuf messages are built at runtime from `src/data/schema.json` with
[`@bufbuild/protobuf`](https://github.com/bufbuild/protobuf-es).

## License

[MIT](LICENSE) · Copyright (c) 2026 Cole Jelinek.

Inspired by [obeone/parcelapp-mcp](https://github.com/obeone/parcelapp-mcp).
