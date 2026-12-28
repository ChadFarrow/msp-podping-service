# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

`msp-podping-service` does four related things in two services (the pusher and consumer on Railway, the viewer on Chad's own server since 2026-12-28):

1. **Pusher** (original): receives HTTP podping requests from [MSP 2.0](https://github.com/ChadFarrow/MSP-2.0), validates a shared bearer token, and forwards to hivepinger, which broadcasts `podping` `custom_json` ops to the Hive blockchain. With `GOSSIP_SIGNING_KEY` set, each podping written to Hive is also broadcast on the podping **gossip network** by a bundled `gossip-writer` (see *Gossip Writer* below).
2. **Consumer** (added later): tails the Hive blockchain for `pp_music_*` podpings (from *any* signer, not just MSP), and forwards them to [stablekraft-app](https://github.com/ChadFarrow/stablekraft-app) so it can refresh its music-feed database in near-real-time.
3. **Wavlake relay listener** (in the consumer, since 2026-12-17): Wavlake sends no podpings, so the consumer also reads album releases (kind 34139, `t=album`) from `wss://relay.wavlake.com`. For each changed album it waits 2 h 5 min (Wavlake's cache can serve the old feed for 2 h), then makes stablekraft-app refresh it (by its naddr feed URL) and sends one podping (through hivepinger) for the URL that Podcast Index holds. Every Monday at 08:00 UTC it also compares each album's live payment block with Podcast Index and podpings the wrong ones, at most 30. **Read `docs/wavlake-relay.md` before you change any of it.**
4. **Viewer** (`viewer/`, a separate service with its own Postgres): tails the whole Hive podping firehose into Postgres, enriches feeds via Podcast Index, and serves a search + live-SSE API/UI at `pp.musicsideproject.com`. It keeps a disposable ~30-day rolling cache of podpings. See `viewer/README.md` for its own deploy + tuning docs.

The pusher and consumer share **one container** (the Dockerfile/entrypoint at repo root). The viewer is a **second, independent service** rooted at `viewer/` with its own Postgres — it does not run in the pusher/consumer container.

## Architecture

```
                                                    ┌─► Hive (writes)
MSP (Vercel) ──Bearer──► Caddy :$PORT ──► hivepinger─┤
                                           127.0.0.1:8000
                                                    └─ZMQ 127.0.0.1:9998─► gossip-writer ─► iroh gossip
                                                       (only after a successful Hive write;
                                                        only when GOSSIP_SIGNING_KEY is set;
                                                        GOSSIP_MODE=on-demand: gossip-gate holds
                                                        9998 and runs the writer on 9997 per podping)

consumer (Node) ──reads──► Hive block stream
     │
     └─POST──► stablekraft.app /api/feeds/exists
                            /api/feeds/refresh-by-url   (tracked feed → refresh)
                            /api/feeds                   (MSP-signed untracked → import)

consumer ──reads──► wss://relay.wavlake.com (kind 34139 t=album)
     ├─► stablekraft.app exists → refresh-by-url (naddr URL; never import)
     └─► Podcast Index byguid/byfeedurl → GET 127.0.0.1:8000 (hivepinger) → podping
```

Single container, **three processes** supervised by `entrypoint.sh`, plus an optional fourth:

- **hivepinger** (Python, upstream image `brianoflondon/podping-hivepinger:1.4.1`) — binds to `127.0.0.1:8000`, never public
- **consumer** (Node 24, built from `consumer/` in this repo) — outbound only, no bindings
- **Caddy v2** — binds to Railway's `$PORT`, reverse-proxies `/health` and bearer-auth-gated traffic to hivepinger
- **gossip-writer** (Rust binary from `podcastindexorg/podping-gossipwriter`, optional) — binds ZMQ to `127.0.0.1:9998`, talks outbound to the gossip swarm. Runs in its own restart loop, so its exit never stops the container. With `GOSSIP_MODE=on-demand`, **gossip-gate** (`gossip-gate/gossip_gate.py`, Python) takes 9998 instead and runs the writer on `127.0.0.1:9997` only while a podping is in flight (see *Gossip Writer*).

The first three run in the background under a single bash entrypoint; `wait -n` returns as soon as any one exits so Railway's container supervisor restarts the whole container. There's no silent-hivepinger-death failure mode. The gossip loop (writer or gate) never exits, so it never triggers `wait -n`.

## Repository Layout

```
.
├── .github/workflows/
│   ├── checks.yml          # runs checks.sh on every PR to main and ui-batch
│   ├── viewer-health.yml   # scheduled GET of the viewer's /health (RUNNING.md)
│   └── viewer-image.yml    # builds viewer/Dockerfile, tests it, on main puts it in ghcr.io (RUNNING.md)
├── checks.sh               # the review gate's checks (see *Review gate*)
├── Dockerfile              # Layers Caddy + Node + consumer + gossip-writer onto the hivepinger base image
├── entrypoint.sh           # Renders Caddyfile from template, supervises the processes
├── gossip-gate/            # GOSSIP_MODE=on-demand: starts gossip-writer per podping, stops it when idle
│   ├── gossip_gate.py      # copied into the image as /gossip-gate/gossip_gate.py
│   ├── requirements-test.txt # pyzmq for the tests, the version hivepinger 1.4.1 locks
│   └── test_gossip_gate.py # + fake_writer.py; run: python3 -m unittest discover -s gossip-gate
├── Caddyfile.template      # Caddy config with __PORT__ and __PODPING_SHARED_SECRET__ placeholders
├── compose.yml             # Local-dev wrapper around the Dockerfile
├── consumer/               # Node/TypeScript consumer (built into the Docker image)
│   ├── package.json
│   ├── tsconfig.json
│   ├── src/index.ts        # Hive block stream → classifier → stablekraft-app HTTP poster
│   ├── src/wavlake-*.ts    # Wavlake relay listener → stablekraft refresh + podping; the weekly check (docs/wavlake-relay.md)
│   └── src/hive-history.ts # our own podpings, from the Hive account history
├── viewer/                 # SEPARATE service: Hive firehose → Postgres → search API/UI
│   ├── package.json
│   ├── src/                # collector/enricher/pruner/api workers, backfill.ts, config, db, schema.sql
│   ├── ui/                 # static front-end assets
│   └── README.md           # viewer deploy + Postgres memory/cost tuning
├── .gitignore
├── docs/wavlake-relay.md   # the Wavlake relay listener: trust, URLs, guards, logs
├── README.md               # User-facing deploy instructions
└── CLAUDE.md               # (this file)
```

## Viewer Service & `pp_database` (Postgres memory/cost)

**Since 2026-12-28 Chad's own server serves `pp.musicsideproject.com`** (private repo
`ChadFarrow/chadf-server`), with a database of its own. `viewer-image.yml` publishes
`ghcr.io/chadfarrow/msp-podping-viewer:main` after each merge that changes `viewer/`, and that server
swaps it in within about 2 minutes. **The old viewer and its `pp_database` still run on Railway as the
way back**, at least until 2027-01-11; then Chad decides. Do not stop or change them before that. Railway
still builds its own copy after each merge, so a change to `viewer/Dockerfile` or to an env variable of
the viewer must work in both places.

The old copy on Railway, the `viewer/` service and its `pp_database` Postgres plugin, is a **separate
Railway service** from the pusher/consumer container. The DB is a disposable ~30-day rolling cache
of podpings (re-derivable from Hive), so it can be RAM-capped aggressively. Full detail lives
in `viewer/README.md`; the load-bearing gotchas (only those that name Railway or the container's RAM are about
the old copy; the others are true on both servers):

- **Railway's stock Postgres image ignores bare GUC names set as service Variables.**
  `shared_buffers`, `work_mem`, `maintenance_work_mem`, `effective_cache_size`,
  `max_connections` set as env vars **do nothing** — only `POSTGRES_*` init vars are read.
  To tune the server, pass `-c` flags on the start command or mount a `postgresql.conf`.
  (Setting these as Variables was the original cause of a doubled bill and had zero effect.)
- **The real cost lever is the container's memory cap** (Postgres service → Settings →
  Resource Limits / Scale → Replica Limits), *not* Postgres tuning. A near-idle DB (CPU ~0)
  still climbs toward whatever RAM ceiling it's given, because free RAM becomes OS page cache
  + Postgres buffers, and Railway bills on memory *used*. Capping RAM bounds the cache, which
  bounds the bill. This workload sits comfortably at ~500 MB; 512 MB–1 GB is the right range.
- **`effective_cache_size` allocates zero memory** (planner hint only) — never lower it to
  "save RAM." `shared_buffers` is the only up-front allocation.
- **Bloat reclaim:** the pruner DELETEs old rows; autovacuum reclaims lazily. A one-time
  `VACUUM (FULL, ANALYZE) podpings;` / `... podping_iris;` (run inside `psql`, not the
  container's bash shell) shrinks the on-disk files and the cached working set.
- **Enrichment queue:** a Podcast Index "no such feed" answer (400 for a feed URL, 200 with
  `feed: []` for a guid) must store a `not_found` row, and the queue query must skip a
  `not_found` row inside `ENRICH_NOT_FOUND_RECHECK_DAYS`. The query has no `ORDER BY`, so a feed
  that stays pending comes first on every tick: no feed was stored after 2026-09-30, and on
  2026-11-28 four such feeds held the head of the queue. A 429, 5xx, network error or 401/403 stores nothing. Table:
  `viewer/README.md`, *Feed enrichment*.
- **Enricher pace on a drained queue:** the queue query cannot stop at its `LIMIT` when fewer
  feeds wait than it asks for (`ENRICH_BATCH` × 5 rows), so it scans all of `podping_iris`.
  `irisNeedingEnrichment` returns `drained` (fewer rows than asked), and the enricher then
  waits `ENRICH_IDLE_MS` (default 60 s) instead of `ENRICH_INTERVAL_MS` (default 1 s). From
  2026-11-28 to 2026-12-10 it re-ran the full scan every second: `pp_database` went from 0.001
  to about 0.44 vCPU (about $8 a month). Decide "drained" on the rows, never on the number of
  distinct feeds: one often-pinged feed can fill the overfetch while a backlog waits.
- **Connection budget:** the running server's pool is capped by `PG_POOL_MAX` (default 10).
  The one-shot `viewer/src/backfill.ts` opens its **own** pool of up to 10, so backfilling
  against prod while the server is live needs ~20 connections and can trip *"too many
  connections"* if Postgres `max_connections` is low. Don't backfill concurrently, or lower
  `PG_POOL_MAX` / raise `max_connections` first.

## Why a Template + sed Render?

Caddy's placeholder substitution (`{$VAR}`, `{env.VAR}`) has quirks inside `header` matcher values — depending on syntax position it may not expand, or may expand into invalid CEL. Rather than fight it, `entrypoint.sh` renders `Caddyfile.template` with plain `sed` into `/etc/caddy/Caddyfile` at container start, substituting `__PORT__` and `__PODPING_SHARED_SECRET__` with the real env values before Caddy ever loads. Caddy only ever parses literal values — no placeholder surprises.

The `sed` delimiter is `|`. Safe because `PODPING_SHARED_SECRET` is generated via `openssl rand -hex 32`, which emits only `[0-9a-f]`. If the secret source ever changes to allow arbitrary characters, swap to a delimiter the value can't contain or use `envsubst` (not installed in the base image by default).

## Entrypoint Flow

`entrypoint.sh` (shebang is `#!/bin/bash` — needs bash for `wait -n`):

1. Logs presence + lengths (not values) of the expected env vars. Diagnostic for missing-env issues on Railway.
2. Fails fast with `set -e` and `: "${PODPING_SHARED_SECRET:?...}"` if the secret is unset. Prevents a silent public deploy.
3. Renders `Caddyfile.template` → `/etc/caddy/Caddyfile`.
4. Installs `trap 'kill 0' EXIT INT TERM` so a dying child reaps its siblings when the trap fires on exit.
4a. Gossip: if `GOSSIP_SIGNING_KEY` is 64 hex chars and `GOSSIP_ENABLED` is not `false`, writes the key as 32 raw bytes to `/data/gossip/iroh.key` (mode 600, via stdin so it never shows in `ps`), exports `GOSSIP_WRITER_ENABLED=true` + `GOSSIP_WRITER_ZMQ` for hivepinger, and starts a `set +e` restart loop: `gossip-writer` on 9998 (`GOSSIP_MODE=always`, the default), or `gossip-gate` on 9998 with the writer on 9997 (`GOSSIP_MODE=on-demand`). An unknown mode logs a line and uses `always`. Otherwise it logs `[gossip] disabled: <reason>` and exports `GOSSIP_WRITER_ENABLED=false`. No gossip failure may exit the entrypoint.
5. Starts hivepinger in the background: `(cd /hivepinger && python -m hivepinger.api --host 127.0.0.1 --port 8000) &`. The 1.4.x CLI is flat — no `serve` subcommand; module entry is `hivepinger.api`, not `hivepinger`.
6. Starts the consumer: `node /consumer/dist/index.js &`.
7. Starts Caddy: `caddy run --config /etc/caddy/Caddyfile --adapter caddyfile &`.
8. `wait -n` returns when any child exits; `exit $?` propagates the non-zero code so Railway restarts the container.

None of the processes is PID 1 anymore — bash is. Don't add `exec` to any of the child launches; it breaks the `wait -n` pattern.

## Required Env Vars (Railway Service Variables)

| Name | Required | Purpose |
|---|---|---|
| `HIVE_ACCOUNT_NAME` | Yes | Hive username (no `@`) for signing ops. Also used by the consumer to detect MSP-signed podpings for auto-import. |
| `HIVE_POSTING_KEY` | Yes | Hive posting key (STM… prefix, never owner/active) |
| `PODPING_SHARED_SECRET` | Yes | Bearer token shared with MSP (Vercel stores the same value as `PODPING_BEARER_TOKEN`) |
| `STABLEKRAFT_BASE_URL` | Yes* | e.g. `https://stablekraft.app`. Required when `CONSUMER_ENABLED=true`. |
| `HIVE_RPC_NODES` | No | Comma-separated Hive RPC fallback list. Default: `https://api.hive.blog,https://api.deathwing.me,https://hive-api.arcange.eu`. |
| `CONSUMER_REWIND_BLOCKS` | No | How many irreversible blocks to rewind on boot. Default `200` (~10 min). |
| `CONSUMER_ENABLED` | No | Set to `false` to idle the consumer on boot without a rebuild. Default `true`. |
| `PORT` | No | Railway auto-injects; Caddy defaults to `:8080` if unset |
| `PODCASTINDEX_API_KEY` + `PODCASTINDEX_API_SECRET` | No | The Podcast Index pair (key starts `BHCP6U`; copies listed in vibe-kit `secrets-map.md`). Needed for the Wavlake podpings; without it they stay off. |
| `CONSUMER_WAVLAKE_ENABLED` | No | `false` turns the Wavlake relay listener off (no refreshes, no podpings). Default on. |
| `CONSUMER_WAVLAKE_PODPING` | No | `false` turns only the Wavlake podpings off. Default on. |
| `CONSUMER_WAVLAKE_WEEKLY` | No | `false` turns only the weekly check off (Mondays 08:00 UTC, at most 30 podpings). Default on. A restart during a run ends it until the next Monday. |
| `CONSUMER_WAVLAKE_REWIND_SECONDS` | No | How far back the first relay request after a start reaches. Default `10800`, at most `86400`. Keep it longer than the wait (7500), or a restart loses the waiting albums. |
| `GOSSIP_SIGNING_KEY` | No | 64 hex chars (`openssl rand -hex 32`). The gossip publisher's ed25519 secret key. Unset → gossip off. **Never change it once its pubkey is trusted.** |
| `GOSSIP_ENABLED` | No | Set to `false` to turn gossip off without removing the key. Default `true`. |
| `GOSSIP_MODE` | No | `always` (default): the writer runs all the time. `on-demand`: gossip-gate starts the writer for each podping and stops it when idle (saves about $7.50 a month of egress and memory; adds a few seconds to the gossip copy). |
| `GOSSIP_IDLE_SECONDS` | No | On demand only: stop the writer this long after the last podping, its last reply or its first neighbor. Default `120`. The gate's other timers (`GOSSIP_PEER_WAIT_SECONDS` 60, `GOSSIP_BIND_WAIT_SECONDS` 60, `GOSSIP_NO_PEER_MAX_SECONDS` 600, `GOSSIP_RESTART_BACKOFF_SECONDS` 10, `GOSSIP_STOP_GRACE_SECONDS` 10) are for tests. |
| `GOSSIP_FRIENDLY_NAME` | No | Peer name shown to the swarm. Default `MSP2.0-podping`. |
| `GOSSIP_KEY_SEED` + `GOSSIP_KEY_DISCRIMINATOR` | No | Passed straight to gossip-writer: derive a stable iroh *node* key. Without them the node key is new each boot, which is fine — trust uses only the signing key. |

Debug-only:

| Name | Purpose |
|---|---|
| `CONSUMER_SMOKE_ANY_PP` | If `true`, broadens the consumer's filter from `pp_music_` to any `pp_` podping. Useful for smoke tests — music podpings are rare and might not show up in a short window. Never set this in production. |

## Gossip Writer

Why it exists: some indexers (musicindex.org, the podping-gossipwatcher archives) read the
podping **iroh gossip network** (topic `gossipping/v1/all`), not Hive. podping.cloud writes
to both; hivepinger writes to Hive only. Before this, MSP's podpings were on Hive but those
indexers never saw them (found 2026-11-05: five `chadf` podpings for headstarts.uk feeds
were on Hive and missing from gossip).

- **Trust decides who sees us.** A gossip watcher with an *empty* `trusted_publishers.txt`
  accepts every signer (the default). A watcher *with* a list checks each notification's
  ed25519 signature against it and drops the rest, so it ignores MSP until our pubkey is on
  its list. A watcher also auto-adds every key that an already-trusted sender endorses
  (`PeerEndorse`); each gossip-writer endorses the keys in its own trust list every 600 s.
  So one entry in the podping.cloud writers' lists would spread our key to every watcher
  that trusts podping.cloud. Nobody keeps a shared list.
- **Production identity:** `Sender pubkey: 0f9516b8034bf448ec1f15e705fcd072e05ca5c405357d5e4a92b171c1af5d24`,
  peer name `MSP2.0-podping` (since 2026-11-05). The signing key must stay fixed: it lives
  only in the `GOSSIP_SIGNING_KEY` Railway secret, not in a container file. A new key means
  asking for trust again.
- **What triggers a gossip send:** hivepinger calls the writer only after a *successful Hive
  write* (`api.py`, `if result.success:` → `gossip_client.send_podping_writes`). A failed
  Hive write sends nothing to gossip.
- **Plumbing:** ZMQ PAIR socket on `127.0.0.1:9998`; one Cap'n Proto `PodpingWrite` per IRI;
  the writer batches them about every 3 s. hivepinger 1.4.1 already ships `pycapnp` and
  `pyzmq`. The Rust binary has ZMQ built in; beyond libc it links only `libstdc++6` and
  `libgcc_s` (checked with `ldd`), which the Dockerfile installs explicitly.
- **On demand (`GOSSIP_MODE=on-demand`):** an always-on writer is a full gossip node: about
  3.8 GB a day of egress and 200 MB of memory on Railway, about $7.50 a month, for a couple
  dozen podpings a month. gossip-gate binds 9998 (hivepinger does not change), and:
  - holds each podping until the writer it started has printed `ZMQ PAIR socket bound on`
    and its first `[EVENT] NeighborUp:` (or `GOSSIP_PEER_WAIT_SECONDS` passed; iroh-gossip
    then queues the broadcast until a first connection), then hands them over; podpings that
    come during the start go in the same hand-over, so in one batch;
  - forwards later podpings at once, and reads and drops the writer's replies (one per IRI,
    sent after the batch is signed and queued for broadcast);
  - stops the writer with **SIGINT** (its only clean shutdown, `signal::ctrl_c()`; SIGTERM
    skips the final flush) after `GOSSIP_IDLE_SECONDS`, SIGKILL after 10 s. It resets SIGINT
    to default for the writer (bash starts background jobs with SIGINT ignored) and sets
    `PR_SET_PDEATHSIG`, so a dead gate leaves no writer holding 9997.
  - The signing key, so the sender pubkey, is the same on each start; the iroh node id and
    `seq` (from 1) are new, as after any restart. Watchers accept that (seen 27-28 Nov).
  - Tested 2026-11-28 in the sandbox with a private two-node swarm (writer behind the gate,
    a watcher with `BOOTSTRAP_PEER_IDS=` empty, a throwaway key): first neighbor 0.6 s after
    the start, the podping in the watcher `sig_status: VALID` about 4 s after the send, a clean
    `ZMQ thread: shutdown signal received.` exit 0 on idle, and after a restart a burst of 3
    IRIs in one batch with `seq` 1, VALID. The container with the gate alone used 12.6 MiB.
  - **Production runs on demand since 2026-11-28 19:45 UTC** (`GOSSIP_MODE=on-demand` on
    Railway, Chad's choice of option B2). First production podping, for
    `chadf-musicl-playlists/docs/HGH-music-playlist.xml` (medium `musicL`, which the consumer
    ignores): request 19:45:54, Hive write 19:46:05 (hivepinger's queue), writer started, first
    neighbor 0.2 s later and 5 within seconds, gossip copy signed 19:46:08, in the ChadF watcher
    as `0f9516b8…` seq 1 `VALID`; `writer stopped (idle 120s) after 123s, … exit code 0`.
    To go back: `GOSSIP_MODE=always` on Railway.
- **Memory:** about 70–130 MB (the podping.cloud writers' figure). The writer's own memwatch
  re-execs it in place if iroh leaks; that is not a container exit.
- **Logs:** `[gossip] enabled|disabled: …`, then the writer's own startup block (`Sender pubkey`,
  `Iroh Node ID`, `Subscribed to gossip topic.`). hivepinger logs
  `Gossip writer enabled, connected to tcp://127.0.0.1:9998`. On demand, the gate logs
  `[gossip-gate] listening on …`, then per run `writer started (pid N) for N podping(s)`,
  `handing N podping(s) to the writer after X.Xs (first neighbor)` and
  `writer stopped (idle 120s) after Ns, N podping(s), N confirmed, exit code 0`; the
  writer's startup block appears at each start.
- **Expected boot warning:** hivepinger also logs `Gossip client could not verify TCP
  connection … will retry on send`. Ignore it. In local tests it appeared even when the writer
  was already listening, and the link still came up (an ESTABLISHED `127.0.0.1:9998` pair in
  `/proc/net/tcp`; the writer acknowledged the sends). ZMQ also reconnects by itself after a
  writer restart.
- **Railway:** the pusher is project `podping`, service `msp-podping-service`. The *other*
  service called `msp-podping-service` (project `pp.musicsideproject.com`) is
  the old viewer, which visitors no longer reach.
- **Production test (2026-11-05, passed):** run a local accept-all watcher
  (`podcastindexorg/podping-gossipwatcher:0.15.0` with an empty `TRUSTED_PUBLISHERS_FILE`;
  amd64 only, so on the Mac mini start Colima with `--vz-rosetta`), then send one podping for
  a feed you own through the pusher with the bearer token
  (`/?url=…&reason=update&medium=…&detailed_response=true`). Expect `enqueued`, a `PODPING:`
  line from the sender pubkey above with `sig_status: VALID` about 12 s later, and the
  matching `chadf` op on Hive.

## Caddy Auth Gate

`Caddyfile.template`:

```
:__PORT__ {
    # Public, unauthenticated: proxied to hivepinger's /health so a dead
    # Python process turns Railway's probe red.
    handle /health {
        reverse_proxy 127.0.0.1:8000
    }

    # Bearer-authenticated: reverse-proxy everything else to hivepinger.
    @authorized header Authorization "Bearer __PODPING_SHARED_SECRET__"
    handle @authorized {
        reverse_proxy 127.0.0.1:8000
    }

    respond "Unauthorized" 401
}
```

After rendering, the `__PLACEHOLDER__` tokens are replaced with literal values. The `@authorized` matcher does exact-value header match (case-insensitive name, case-sensitive value). `/health` is unauthenticated by design so Railway can probe without the bearer; it proxies to hivepinger's own `/health` endpoint so a dead backend surfaces as a 502 rather than a lying `ok`.

## Read before you edit

| Files | Read first |
|---|---|
| `consumer/src/wavlake-*.ts`, `weekly-dry-run.ts`, `hive-history.ts`, `nostr-event.ts`, `podcast-index.ts`, the Wavlake parts of `index.ts` | `docs/wavlake-relay.md` |

## Consumer Design

The Hive path is `consumer/src/index.ts`. Runtime deps: `@hiveio/dhive`, and `@noble/curves` (exact pin; BIP-340 signature checks for the Wavlake relay path only).

- **Boot**: reads `HIVE_ACCOUNT_NAME` (the MSP signer), `STABLEKRAFT_BASE_URL`, optional RPC/rewind config. Constructs a dhive `Client` with multi-node failover.
- **Graceful degradation on missing env**: if `CONSUMER_ENABLED !== 'true'`, or `STABLEKRAFT_BASE_URL` is missing, or `HIVE_ACCOUNT_NAME` is missing → consumer logs `[consumer] idling: <reason>` and sits in a `setInterval` loop. It does **not** exit. This is important because `entrypoint.sh` supervises with `wait -n` — any child exit terminates the container. Before this change, a missing consumer env var took down the pusher and Caddy too, creating a restart loop. The idle path keeps pusher healthy regardless of consumer config. Required for any future child process added under the same supervisor.
- **Block stream**: `client.blockchain.getBlocks({ from, mode: Irreversible })` — irreversible mode lags head by ~45 seconds but eliminates fork/reorg handling. Music-feed refresh tolerates a minute of latency fine.
- **Rewind**: on boot, reads `last_irreversible_block_num` from `get_dynamic_global_properties`, subtracts `CONSUMER_REWIND_BLOCKS`, starts streaming from there. Processed `tx id`s are kept in an in-memory bounded LRU (`MAX_DEDUP_SIZE = 5000`) so replays during the rewind window are no-ops.
- **Persistence: none.** If the container is down more than the rewind window (~10 min by default), podpings in the gap are lost. Acceptable for a music cache. Bump `CONSUMER_REWIND_BLOCKS` or add a Railway Volume + checkpoint file if that changes.
- **Filter**: `op[0] === 'custom_json'` and an id that starts with `pp_music_` or `pp_podcast_`. Accepts future variants like `pp_music_liveitem` — do not narrow to exact-string match.
- **Classification per tx**: decode `op[1].json` into `{ iris: string[] }`. For each iri (URL or `podcast:guid:<guid>`):
  - If stablekraft-app already tracks it (`GET /api/feeds/exists`) → `POST /api/feeds/refresh-by-url` with the podping's URL, or for a guid iri the `url` that `exists` returned (no `url` → logged skip)
  - Else if the podping's `required_posting_auths[0]` (lowercased) === `HIVE_ACCOUNT_NAME.toLowerCase()` → `POST /api/feeds` with `type: 'album'`
  - Else → skip silently. Don't log one line per skipped iri; it's too chatty.
- **Error policy**: per-URL retry ×2 with 2s/8s backoff on 5xx or network error; log-and-skip on 4xx (and on stablekraft's `202 { queued }`, which means the feed was refreshed in the last 5 minutes and one more refresh is already scheduled there); `setTimeout(reconnect, 5000)` on stream drop. Bad JSON in a podping: log tx id and skip. Never halt the stream.
- **User-Agent**: every consumer request (the stablekraft calls, the Podcast Index lookups, the Wavlake feed reads of the weekly check, the hivepinger GET of the Wavlake podpings, and the WebSocket upgrade to `wss://relay.wavlake.com`) sends `USER_AGENT` from `consumer/src/user-agent.ts`: `msp-podping-service/<version> (+https://github.com/ChadFarrow/msp-podping-service)`. The viewer has its own `viewer/src/user-agent.ts` (`msp-podping-viewer/<version> (+https://pp.musicsideproject.com)`, the default behind `PI_USER_AGENT`), because its Railway service builds from `viewer/` alone. Both pin the version and a test keeps it equal to their package.json. dhive sends its own `dhive/<version>` to the Hive nodes. Never write a User-Agent literal in `consumer/src` (a test scans for one).
- **Observability**: `[consumer] streaming from block N` on connect; `[consumer] processed N blocks, head=X` every 100 blocks; `[txid] pp_music_update signer=... iris=N` per matched op; `[txid] refresh 200 <url>` or `[txid] import(msp) 201 <url>` on success.

## stablekraft-app Dependency

The consumer depends on three HTTP endpoints on stablekraft-app:

- `GET  /api/feeds/exists?url=<URL>` or `?guid=<GUID>` — returns `{ exists: boolean }`; a `?guid=` hit also returns `url` (the feed URL stablekraft stores), which the consumer uses to refresh a feed that a podping named only as `podcast:guid:` (`consumer/src/refresh-target.ts`). Blacklisted URLs always return `exists: false`.
- `POST /api/feeds/refresh-by-url` — body `{ originalUrl: string }` — refresh a tracked feed.
- `POST /api/feeds` — body `{ originalUrl: string, type: string }` — import a new feed.

All three are currently unauthenticated. If that changes, the consumer will need matching credentials added as env vars. The consumer does **not** share stablekraft-app's database credentials by design — it stays stateless and interacts only through HTTP.

## Upstream Dependencies

- **hivepinger**: `brianoflondon/podping-hivepinger` on Docker Hub. Current pin: `1.4.1`. Check [tags](https://hub.docker.com/r/brianoflondon/podping-hivepinger/tags) before bumping. Never `:latest`. CLI invocation changes between minor versions (`1.3 → 1.4` required dropping the `serve` subcommand); revalidate the `python -m hivepinger.api` line after any bump.
- **Caddy**: v2.11.3, downloaded as a binary from the official GitHub release in the Dockerfile with a pinned SHA-256 (`CADDY_VERSION` / `CADDY_SHA256` ARGs). To bump, fetch the new checksum with `curl -sfL https://github.com/caddyserver/caddy/releases/download/vX.Y.Z/caddy_X.Y.Z_linux_amd64.tar.gz | shasum -a 256`.
- **Node.js**: currently Node 24 via NodeSource apt repo. Bump by changing `NODE_MAJOR` in the Dockerfile ARG.
- **gossip-writer**: binary copied from `podcastindexorg/podping-gossipwriter:0.15.0`, pinned by digest in the Dockerfile's first `FROM`. amd64 only. Source: [Podcastindex-org/podping-gossipwriter](https://github.com/Podcastindex-org/podping-gossipwriter). To bump, read the new tag's digest from `https://hub.docker.com/v2/repositories/podcastindexorg/podping-gossipwriter/tags/<tag>` (`.digest`), and check the binary still lives at `/opt/gossip-writer/gossip-writer` and that `docker run --rm --platform linux/amd64 --entrypoint ldd <image> /usr/local/bin/gossip-writer` shows no `not found`.
- **@noble/curves**: pinned exact (2.5.0, SLSA provenance) in `consumer/package.json`. ESM-only; the CommonJS build loads it through Node 24's `require(esm)` (TypeScript 5.9 `module: NodeNext` allows it). Check the signature tests after a bump.
- **@hiveio/dhive**: runtime dep of the Hive path. Official TypeScript Hive client. Check `consumer/package.json` for the pinned range.

## Hive / Podping Notes

- Podping is permissionless — no notifier whitelist required. Any funded Hive account (~20 HP for Resource Credits) can broadcast.
- Account setup: `v4v.app` (Lightning-funded) or `hiveonboard.com?ref=podping` are both fine.
- On-chain proof: check `https://api.hive.blog` RPC or any Hive block explorer (`peakd.com/@<account>`, `hivescan.io/@<account>`) for `custom_json` ops with `id` like `pp_music_update`, `pp_podcast_update`.
- Podcast Index runs high-volume aggregator accounts (`podping.aaa` through `podping.eee`) that re-emit podpings from their own watchers. The consumer should see their ops frequently during a smoke test with `CONSUMER_SMOKE_ANY_PP=true`.

## Rotating the Bearer Token

1. Generate a new secret: `openssl rand -hex 32`
2. Update `PODPING_SHARED_SECRET` on Railway (auto-redeploys).
3. Update `PODPING_BEARER_TOKEN` on the MSP Vercel project to the same value, then redeploy MSP (Vercel doesn't auto-apply env changes to existing deployments).

If MSP still has the old token during the redeploy window, its podping calls will return 401 until it picks up the new env — that's expected.

## Rollback

**Pusher only** (MSP stops podping): unset `PODPING_ENDPOINT_URL` or `PODPING_BEARER_TOKEN` on MSP's Vercel project. MSP's `notifyPodping()` silently no-ops. No redeploy on this side.

**Consumer only** (stop reacting to Hive): set `CONSUMER_ENABLED=false` on Railway. The consumer boots idle. Pusher and Caddy keep working.

**Wavlake only**: `CONSUMER_WAVLAKE_WEEKLY=false` stops the weekly check; `CONSUMER_WAVLAKE_PODPING=false` stops all Wavlake podpings; `CONSUMER_WAVLAKE_ENABLED=false` stops the whole relay listener. The Hive path keeps working.

**On-demand gossip only** (back to an always-on writer): set `GOSSIP_MODE=always`, or delete `GOSSIP_MODE`, on Railway.

**Gossip only** (stop broadcasting on gossip): set `GOSSIP_ENABLED=false` on Railway. Hive writes continue. Keep `GOSSIP_SIGNING_KEY` so the trusted identity survives.

**Full**: pause or delete the Railway service. MSP's podping calls error out but its primary flow continues (podping is best-effort).

## Git Workflow

- Main branch: `main`. Railway watches it: every push to `main` deploys **both** services (the pusher/consumer in project `podping` and the old viewer in project `pp.musicsideproject.com`), a docs-only push too. A push that changes a file in `viewer/`, also its README, goes live on Chad's own server within minutes, with a short restart of the viewer. So merge none from Wednesday 16:00 to Thursday 03:00 (New York; the show).
- Work goes through a PR from a feature branch. `.github/workflows/checks.yml` runs `checks.sh` on each PR to `main` or `ui-batch`, and an agent merges its own PR only after the review gate says APPROVE (see *Review gate*).
- Commit style: imperative tense, ending with the `Co-Authored-By:` line that Claude Code gives for Claude-assisted commits
- Do not commit the bearer token or posting key; they live only on Railway
- `dist/` and `node_modules/` of `consumer/`, `viewer/` and `viewer/ui/`, and the root `.venv/`, are gitignored — never commit them

## Review gate

**`checks.sh` gates every agent merge** (vibe-kit skill `review-gate`; the gate runs the copy on `main`). Ten steps, about 20 s (the gossip-gate suite takes 14 s). On macOS every step runs under `sandbox-exec`: outbound traffic is denied except to localhost, and DNS is denied too (the mDNSResponder socket, a rule that must come before the localhost allow; an IP rule alone lets every lookup out). No test needs DNS: they reach only `127.0.0.1` and get `fetch` injected, and `localhost` still resolves from `/etc/hosts`. The steps: `node_modules` of `consumer/`, `viewer/` and `viewer/ui/` against their lockfiles, plus a Python with pyzmq and `caddy` on PATH (a missing piece fails with the fix; no step is skipped for a missing tool); `net`, only where the sandbox applies: a lookup of `example.com` must fail, a connect to `192.0.2.1` must get EPERM, and one to a `127.0.0.1` server must work; the consumer's `tsc` and `node --test`; the viewer's `tsc --noEmit` and `vitest run`; the UI's `tsc --noEmit` and `vite build` into a temp folder; the gossip-gate unittest suite; `Caddyfile.template` rendered with `entrypoint.sh`'s sed, `caddy validate`, and in the `caddy adapt` JSON: `/health` open, every other route behind the exact bearer header, a catch-all 401 last; `bash -n` on `entrypoint.sh` and `checks.sh`; the `FROM` pins and `COPY` sources of both Dockerfiles. It unsets `TEST_DATABASE_URL`, the `PODCASTINDEX_*`, `HIVE_*`, `GOSSIP_*` and other service variables first.

It leaves out the Postgres suites (`viewer/src/db.test.ts` and one test of `backfill.test.ts` skip without `TEST_DATABASE_URL`; the step lists each skipped test and fails on any other skip), `docker build`, hadolint and shellcheck (not installed), and everything that needs Hive, gossip, stablekraft-app, Podcast Index or Railway. On macOS the `PR_SET_PDEATHSIG` test skips (Linux only). `checks.yml` runs the same file on Linux, where that test runs, with the Caddy version that the Dockerfile pins (the Mac mini had 2.10.0 on 2026-11-28). Linux has no `sandbox-exec`, so there the network and DNS are not blocked, the `net` step does not run, and the summary says `network: NOT blocked on Linux`.

A new worktree needs this once, before the first run (it downloads, so `checks.sh` never does it):

```bash
(cd consumer && npm ci) && (cd viewer && npm ci) && (cd viewer/ui && npm ci)
python3 -m venv .venv && .venv/bin/pip install -r gossip-gate/requirements-test.txt
# and caddy on PATH (macOS: brew install caddy)
```

**Every merge to `main` deploys both Railway services**, so a deploy change is on the approver's escalate list. Of this repo's files, the route's `deploy` flag catches only the two `Dockerfile`s and `.github/workflows/`. Treat these as deploy changes too: `entrypoint.sh`, `Caddyfile.template`, `gossip-gate/gossip_gate.py` (copied into the image), `viewer/.dockerignore`, `viewer/src/schema.sql` (applied at the viewer's start; flag `schema`), and any change that needs a Railway variable or setting. A merge with no app change still restarts both services.

`route.mjs` reads this block from `main` only, on top of vibe-kit's path-word defaults. The defaults already send `viewer/src/api.ts`, `viewer/ui/src/api.ts`, every `*podping*` and `*feed*` path (`consumer/src/check-podping.ts`, `resolve-feed.ts`, `viewer/src/podping.ts`, `PodpingRow.tsx`, which renders on-chain IRIs as `href`, also the plans in `docs/superpowers/`), both Dockerfiles, `.github/workflows/` and the lockfiles to security, and every file under `viewer/ui/` (the folder name `ui`) to ui and ux. `notUi` takes the UI's build config and its fetch layer out of that, so a change there does not wait in `ui-batch`. `ui`/`ux` send a PR to `ui-batch`, so keep them narrow.

The block adds the security paths that no default word catches: the Caddy bearer gate (`Caddyfile.template`); `entrypoint.sh` (the env check that logs lengths only, the `GOSSIP_SIGNING_KEY` file, the supervision; hivepinger reads `HIVE_ACCOUNT_NAME` and `HIVE_POSTING_KEY` from the environment it starts); the env names of local dev (`compose.yml`); `gossip-gate/**` (it starts the signing writer); `consumer/src/**` (the unauthenticated forward to stablekraft-app); `viewer/src/**` (the Podcast Index key and the sha1 auth in `pi.ts` and `config.ts`, the SQL in `db.ts`, the public search and SSE API, the static files); `viewer/ui/index.html`; every `.gitignore` and `.dockerignore` (what stays out of git and out of the image); and `checks.sh` (the network block and the env scrub). A Podcast Index key or secret in a diff is a finding whatever its pair; the key of the current pair starts with `BHCP6U` (name only those 6 characters). Its variables are `PODCASTINDEX_API_KEY` and `PODCASTINDEX_API_SECRET`.

```review-routes
{
  "security": [
    "Caddyfile.template",
    "entrypoint.sh",
    "compose.yml",
    "checks.sh",
    ".gitignore",
    ".dockerignore",
    "gossip-gate/**",
    "consumer/src/**",
    "viewer/src/**",
    "viewer/ui/index.html"
  ],
  "notUi": [
    "viewer/ui/{package.json,package-lock.json,tsconfig.json,vite.config.ts,.gitignore}",
    "viewer/ui/src/{api.ts,vite-env.d.ts}"
  ]
}
```

**Hot spots: a fixed bug that came back.** A diff that touches one keeps its pin, or adds one where there is none.
- Podcast Index answers sorted into the wrong bucket, so the enrichment queue stalls or caches a wrong "not found": 0d927e0 (a rate limit cached as not found), 37a5648 (no fetch timeout, the enricher hung), 3842ab7 (no backoff when PI throttles), #12 (a "no such feed" answer stored nothing: no feed was stored from 2026-09-30 to 2026-11-28, while four such feeds held the head of the queue). Pins: `viewer/src/pi.test.ts`, `viewer/src/enricher.test.ts`; the queue query's `not_found` skip is pinned only in `db.test.ts`, which needs Postgres, so `checks.sh` does not run it.
- The enricher re-runs its full-table queue query at the 1 s pace on a drained queue, so `pp_database` burns CPU: after #12 drained the queue on 2026-11-28, about 0.44 vCPU until 2026-12-10. Pins: `viewer/src/enricher.test.ts` (`nextDelay`, `enricherTimings`); the `drained` flag of the query is pinned only in `db.test.ts` (Postgres).
- The viewer process dies or stops moving with nothing to say so: e4a1acc (a DB blip), #7 (a dropped connection killed the process; down 2026-10-10 to 2026-10-23), #4 (`/health` and the collector's resume read the whole table). Pins: `viewer/src/db.connection.test.ts`, `viewer/src/health.test.ts`, and `viewer-health.yml` in production.
- One child of `entrypoint.sh` exits and `wait -n` takes the pusher down: db49760 (the consumer exited on a missing env var, a restart loop), then the gossip loop in #8 and #13 (`set +e`, never exits). No pin: `checks.sh` only parses `entrypoint.sh`. Check by reading that each new child idles or loops instead of exiting.
- A hivepinger bump changes its CLI: aad108c (module path), 1abd1de (`serve` dropped in 1.4.1). No pin offline: the next deploy shows it.

**UI job screenshots** (`UI: yes`): serve the UI with the production API behind the dev proxy (GET and SSE only): `cd viewer/ui && VITE_API_TARGET=https://pp.musicsideproject.com ./node_modules/.bin/vite --host 127.0.0.1 --port <5100–5199> --strictPort` (sandbox: 4000–4099). Then follow step 3 of the skill. Stop the server after.

## Local Development

```bash
# container
export HIVE_ACCOUNT_NAME=youraccount
export HIVE_POSTING_KEY=STM...
export PODPING_SHARED_SECRET=$(openssl rand -hex 32)
export STABLEKRAFT_BASE_URL=http://host.docker.internal:3000
docker compose up --build
# Test pusher: curl -H "Authorization: Bearer $PODPING_SHARED_SECRET" \
#   "http://localhost:8080/?url=https://example.com/feed.xml&reason=update&no_broadcast=true&detailed_response=true"
# Test health: curl http://localhost:8080/health  (proxied from hivepinger)

# consumer only (faster iteration)
cd consumer
npm install
npm run build
CONSUMER_ENABLED=true \
CONSUMER_SMOKE_ANY_PP=true \
HIVE_ACCOUNT_NAME=youraccount \
STABLEKRAFT_BASE_URL=http://localhost:3000 \
CONSUMER_REWIND_BLOCKS=2000 \
node dist/index.js
# Expect: "[consumer] streaming from block N" within ~1s, periodic "processed N blocks",
# and "[txid] pp_* signer=... iris=..." lines as podpings appear.
```

Use `no_broadcast=true` on pusher requests to exercise the auth + queue path without actually posting to Hive. **With gossip on, it is not private:** hivepinger 1.4.1 sends the gossip copy after any successful write, and a no-broadcast write counts (`api.py` 463-472, read, not tested). Turn gossip off (`GOSSIP_ENABLED=false`) for such a test, or point `BOOTSTRAP_PEER_IDS` at a private watcher.
