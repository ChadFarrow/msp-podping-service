# Podping Viewer (backend)

Standalone service: tails the Hive podping firehose into Postgres,
enriches feeds via Podcast Index, and serves a search + live-SSE API.

It serves the UI at **pp.musicsideproject.com**. Since 2026-12-28 it runs on Chad's own server (private repo
`chadf-server`). The old copy on Railway stays as the way back until at least 2027-01-11.

## Railway setup (the old copy)
1. New service in the existing project, **root directory = `viewer/`**.
2. Add the **Postgres** plugin; Railway injects `DATABASE_URL`.
3. Set service variables:
   - `PODCASTINDEX_API_KEY`, `PODCASTINDEX_API_SECRET`
   - `RETENTION_DAYS` (optional, default 30; empty = keep forever)
   - `CORS_ORIGINS=https://pp.musicsideproject.com,https://musicsideproject.com`
   - `PG_POOL_MAX` (optional, default 10) — caps this service's Postgres connection pool.
   - `MAX_CATCHUP_BLOCKS` (optional, default 28800 ≈ 24 h) — after a restart, a stored block
     further behind the chain than this is not replayed: the collector skips to the head and
     logs the skipped range. `0` = always replay in full. A podping's `ts` is its block's time,
     so a replayed podping keeps its real age.
   - `HEALTH_MAX_LAG_SECONDS` (optional, default 600) — `/health` answers 503 when the last
     stored block is older than this.
   - `ENRICH_NOT_FOUND_RECHECK_DAYS` (optional, default 7) — a feed that Podcast Index does not
     know is stored as `not_found` and is looked up again only after this many days. See
     *Feed enrichment* below.
   - `ENRICH_INTERVAL_MS` (optional, default 1000) and `ENRICH_IDLE_MS` (optional, default
     60000) — the wait between enricher batches while feeds wait, and after a batch that
     drained the queue. See *Feed enrichment* below.
4. In the service's Settings → Deploy, set **Restart Policy** to **Always**. Under On Failure
   with 10 retries, this service stayed down after 10 restarts spread over 3 days in
   October 2026.
5. Deploy. Check logs for `[collector] streaming from block N` and `[viewer] API listening`.

## Feed enrichment

The enricher takes the feeds with no `feeds` row (or a `not_found` row older than
`ENRICH_NOT_FOUND_RECHECK_DAYS`) from `podping_iris`, 4 at a time (`ENRICH_BATCH`), every
second (`ENRICH_INTERVAL_MS`) while feeds wait, and asks Podcast Index for each one (`src/pi.ts`).
When the queue query returns fewer rows than it asked for, the queue is drained, and the next
query waits `ENRICH_IDLE_MS` (default 60 s, never less than `ENRICH_INTERVAL_MS`). A query on a
drained queue cannot stop at its `LIMIT`: it scans all of `podping_iris`. From 2026-11-28 (the
queue drained after #12) to 2026-12-10 the enricher ran it every second, and `pp_database` used
about 0.44 vCPU (about $8 a month) instead of 0.001. Do not decide "drained" on the number of
distinct feeds: one often-pinged feed can fill the whole overfetch.

| Podcast Index answer | Result |
|---|---|
| 200 with a feed | stored (title, author, image, medium) |
| 200 with no feed (unknown guid), 400 (unknown feed URL: `{"description":"Feed url not found."}`), any other 4xx except 401/403/408/429 | stored as `not_found`; the queue goes on |
| 429, 408, 5xx, timeout, network error | tried 3 times (waits 2 s, 8 s), then left queued; nothing stored |
| 401, 403 (our key, secret or clock) | left queued at once; nothing stored |

When every lookup of a batch fails without an answer, the enricher backs off exponentially, to
`ENRICH_MAX_BACKOFF_MS` (default 5 min). One stored answer, found or not found, resets it to
full speed.

The queue query has no `ORDER BY`, so the same feeds come first on each tick until each one has
a row. Before 2026-11-28 a not-found answer was retried on every tick: the enricher stored no
feed after 2026-09-30, and on 2026-11-28 the head of the queue was four feeds that Podcast Index
answers with 400.

## Staying up

`.github/workflows/viewer-health.yml` reads `/health` about every 6 hours (its plan says twice an hour, but
GitHub starts it less often), and GitHub emails a failed
run to whoever last changed its schedule. A new process answers 200 until its grace period
(`HEALTH_MAX_LAG_SECONDS`) runs out. It can answer 503 for a while after an outage, until the
collector has caught up.

A connection to Postgres can drop at any time, so nothing here may rely on it staying up. A
`pool.connect()` client needs `guardCheckedOutClient()`, or a drop during a query kills the
process. `pool.query()` needs nothing.

## A new, empty database

Start the viewer first (it follows Hive from now on), then fill the days before with
`node dist/backfill.js` in a second process with the same `DATABASE_URL` (`BACKFILL_DAYS`, default 30).
It skips what is there, so it can run again after a stop; `BACKFILL_FROM` starts at a given block.

For 30 days (864,000 blocks, 1.17 million podpings, 382,000 feeds), from a 3-day fill and the production
database on 2026-12-19:

| What | How long or how much |
|---|---|
| The podpings, from Hive | about 25 minutes (650 blocks a second from `api.hive.blog`; a slower node: up to 2 hours) |
| Titles and pictures, from Podcast Index | about 39 hours more (9,750 lookups an hour). Search, `/api/live` and the stream work before that |
| Disk | 1.8 GB (the production database after a month), and up to 1 GB for Postgres's own log files |

## Postgres memory & cost (the `pp_database` plugin on Railway)

This DB is a disposable rolling ~30-day cache of podpings (re-derivable from Hive), so it
can be RAM-capped aggressively. If its Railway memory/cost climbs, note:

- **The DB is near-idle (CPU ~0).** Its memory is mostly OS page cache + Postgres buffers
  expanding to fill whatever RAM the container has ("free RAM is used as cache"). Railway
  bills on memory *used*, so a big container = a big bill even when the DB does nothing.
- **The real lever is capping the container's memory** (Postgres service → Settings →
  Resource Limits), not Postgres tuning. Start ~1 GB, then try 512 MB, watching Deployments
  for OOM restarts. This bounds the page cache, which bounds the bill.
- **Do NOT set `shared_buffers` / `work_mem` / `effective_cache_size` as service Variables.**
  Railway's stock Postgres image ignores bare GUC names from the environment (only `POSTGRES_*`
  init vars are read), so they take no effect. To tune the server itself, pass `-c` flags on
  the start command or mount a `postgresql.conf`. Note `effective_cache_size` allocates *zero*
  memory — it's only a planner hint, so don't lower it to save RAM.
- **Bloat reclaim:** the pruner DELETEs old rows; autovacuum reclaims lazily. A one-time
  `VACUUM (FULL, ANALYZE) podpings;` / `... podping_iris;` shrinks the on-disk files (and thus
  the cached working set).
- **Connection budget:** the running server uses `PG_POOL_MAX` (default 10). The one-shot
  `backfill.ts` opens its **own** pool of up to 10, so running backfill against prod while the
  server is live needs ~20 connections and can hit *"too many connections"* if Postgres
  `max_connections` is low (e.g. 20 minus ~3 reserved). Don't backfill concurrently, or raise
  `max_connections`/lower `PG_POOL_MAX` first.

> If `pp.musicsideproject.com` is pointed directly at this Railway service
> (custom domain) and also serves the UI, the API is same-origin and CORS is
> unnecessary.

## Endpoints
- `GET /api/podpings?feed=&signer=&type=&limit=&before=`
- `GET /api/live?hours=24` — feeds whose newest `live`/`liveEnd` podping in the window is `live` (max 48 h, 200 rows)
- `GET /api/podpings/stream` (SSE)
- `GET /health` — `{ ok, lastBlock, lagSeconds }`; 503 when `lagSeconds` is past `HEALTH_MAX_LAG_SECONDS`

## Local dev
```bash
createdb podping_viewer   # local Postgres (Homebrew)
export DATABASE_URL=postgres://$(whoami)@localhost:5432/podping_viewer
export PODCASTINDEX_API_KEY=... PODCASTINDEX_API_SECRET=...
npm install && npm run dev
```

## Tests
```bash
npm test                                   # unit tests
createdb podping_viewer_test
export TEST_DATABASE_URL=postgres://$(whoami)@localhost:5432/podping_viewer_test
npm test                                   # includes db integration tests
```
