# msp-podping-service

Self-hosted [podping-hivepinger](https://github.com/brianoflondon/podping-hivepinger) deployment for [MSP 2.0](https://github.com/ChadFarrow/MSP-2.0), fronted by Caddy for bearer-token auth, plus a **podping consumer** that watches Hive and forwards music podpings into [stablekraft-app](https://github.com/ChadFarrow/stablekraft-app).

## What it does

Two directions:

- **Out** (pusher): receives HTTP podping requests from MSP, validates a shared bearer token, and forwards to hivepinger which queues, dedups, and broadcasts `podping` `custom_json` ops to the Hive blockchain. Optionally (`GOSSIP_SIGNING_KEY`), each podping written to Hive is also broadcast on the podping gossip network, which some indexers watch instead of Hive.
- **Wavlake** (consumer): Wavlake sends no podpings, so the consumer reads album releases from Wavlake's Nostr relay (`wss://relay.wavlake.com`), makes stablekraft-app refresh each changed album, and sends one podping for it (the URL that Podcast Index holds). See `docs/wavlake-relay.md`.
- **In** (consumer): tails the Hive blockchain for any `pp_music_*` or `pp_podcast_*` podping (from any signer, not just MSP), and calls stablekraft-app's public feed endpoints. Tracked feeds get refreshed; untracked feeds get imported only when the podping was signed by our MSP Hive account. Music-content podcasts hosted on platforms that emit `pp_podcast_*` (e.g. Podhome for UpBeats, Boo Bury's "Before the Schemes") refresh within ~1 minute of publish instead of waiting for stablekraft-app's 4 AM cron.

## Architecture

Single container, three processes (plus an optional gossip-writer) supervised by `entrypoint.sh`:

```
MSP (Vercel) ──Bearer──► Caddy :$PORT ──► hivepinger 127.0.0.1:8000 ──► Hive
                                              │                          │
                                              └─ZMQ─► gossip-writer ─► podping gossip network (optional)
                                                                         │
                                                                         ▼
                                             consumer (Node) ──► stablekraft.app
                                                ▲                  /api/feeds/exists
                                                │                  /api/feeds/refresh-by-url
                                           Hive block stream       /api/feeds
```

All three processes are supervised via `wait -n` + `trap 'kill 0'`: any crash terminates the container so Railway restarts it. `/health` is reverse-proxied to hivepinger's own health endpoint so a dead Python process turns Railway's probe red instead of silently returning `ok`.

## Prerequisites

- A funded Hive account (minimum ~20 HP so the account has Resource Credits to post; `hiveonboard.com?ref=podping` delegates enough to start). Any Hive account can send podpings — no notifier approval is required anymore.
- The account's **posting key** (STM… prefix, never the owner or active key).

## Deploy to Railway

1. Create a new Railway project pointing at this repo. Railway detects the `Dockerfile` and builds from it.
2. Set the following service variables:
   - `HIVE_ACCOUNT_NAME` — your Hive username (no `@`). Also used by the consumer as the "MSP signer" account for auto-imports.
   - `HIVE_POSTING_KEY` — posting key
   - `PODPING_SHARED_SECRET` — random 32+ char string. Generate with `openssl rand -hex 32`.
   - `STABLEKRAFT_BASE_URL` — e.g. `https://stablekraft.app`. Required for the consumer.
   - `HIVE_RPC_NODES` (optional) — comma-separated fallback list. Default: `https://api.hive.blog,https://api.deathwing.me,https://hive-api.arcange.eu`.
   - `CONSUMER_REWIND_BLOCKS` (optional) — how many blocks to rewind on boot. Default `200` (~10 min).
   - `CONSUMER_ENABLED` (optional) — set to `false` to keep the consumer idle on boot without a rebuild. Default `true`.
   - `PODCASTINDEX_API_KEY` + `PODCASTINDEX_API_SECRET` (optional) — the Podcast Index pair; the Wavlake podpings need it to find the URL that Podcast Index holds.
   - `CONSUMER_WAVLAKE_ENABLED` / `CONSUMER_WAVLAKE_PODPING` (optional) — set to `false` to turn off the Wavlake relay listener, or only its podpings. Default on. See `docs/wavlake-relay.md`.
   - `CONSUMER_WAVLAKE_WEEKLY` (optional) — set to `false` to turn off the weekly check that podpings Wavlake albums whose payment block is out of date in Podcast Index (Mondays 08:00 UTC, at most 30 podpings). Default on. See `docs/wavlake-relay.md`.
   - `GOSSIP_SIGNING_KEY` (optional) — turns on the gossip broadcast. Generate once with `openssl rand -hex 32` and never change it (see *Gossip* below).
   - `GOSSIP_ENABLED` (optional) — set to `false` to turn gossip off but keep the key. Default `true`.
   - `GOSSIP_MODE` (optional) — `always` (default) or `on-demand`: the writer runs only while a podping is in flight (see *Gossip* below).
   - `GOSSIP_IDLE_SECONDS` (optional) — on demand: stop the writer this long after the last podping. Default `120`.
3. Deploy. Railway will build the Dockerfile, start the container, and expose it on the `$PORT` it injects.
4. Verify health: `curl https://<railway-url>/health` → JSON from hivepinger (200 when healthy).
5. Verify auth gate: `curl -i https://<railway-url>/` → `401 Unauthorized`
6. Verify pusher (no broadcast): `curl -H "Authorization: Bearer $SECRET" "https://<railway-url>/?url=https://example.com/feed.xml&reason=update&no_broadcast=true&detailed_response=true"` → 200 JSON. With gossip on, hivepinger still sends the gossip copy of this podping, so use a feed you own or turn gossip off first.
7. Verify consumer: check Railway logs for `[consumer] streaming from block …` within a few seconds of boot.
8. Verify gossip (when the key is set): check Railway logs for `[gossip] enabled`, `Sender pubkey: <hex>` and `Subscribed to gossip topic.` On demand, the writer's lines appear only after a podping; at boot look for `[gossip-gate] listening on tcp://127.0.0.1:9998`.

## Gossip

hivepinger writes to Hive only. Some indexers (musicindex.org, podping gossip watchers) read the podping **gossip network** instead, so without this they never see MSP's podpings. With `GOSSIP_SIGNING_KEY` set, the container also runs Podcast Index's [`gossip-writer`](https://github.com/Podcastindex-org/podping-gossipwriter); hivepinger forwards every podping it wrote to Hive to it, and the writer signs it and broadcasts it.

With `GOSSIP_MODE=on-demand`, `gossip-gate/gossip_gate.py` takes the writer's ZMQ address. It starts the writer when a podping comes, hands the podping over once the writer has a gossip neighbor (a few seconds), and stops the writer after `GOSSIP_IDLE_SECONDS` with no podping. An always-on writer is a full gossip node (about 4 GB a day of egress); MSP sends a couple dozen podpings a month. Test it with `python3 -m unittest discover -s gossip-gate` (needs `pyzmq`).

A gossip watcher with an empty trusted-publishers list accepts every signer. A watcher with a list drops our podpings until our key is on it, so ask its operator to add the `Sender pubkey: <hex>` line from the Railway logs. The key is the identity they trust, so keep `GOSSIP_SIGNING_KEY` fixed.

## Local development

```bash
export HIVE_ACCOUNT_NAME=youraccount
export HIVE_POSTING_KEY=STM...
export PODPING_SHARED_SECRET=$(openssl rand -hex 32)
export STABLEKRAFT_BASE_URL=http://host.docker.internal:3000  # your local stablekraft-app
docker compose up --build
# or: docker build -t msp-podping . && docker run -p 8080:8080 \
#       -e HIVE_ACCOUNT_NAME -e HIVE_POSTING_KEY -e PODPING_SHARED_SECRET -e STABLEKRAFT_BASE_URL msp-podping
```

To iterate on just the consumer without rebuilding Docker, run it directly:

```bash
cd consumer
npm install
npm run build
CONSUMER_ENABLED=true \
HIVE_ACCOUNT_NAME=youraccount \
STABLEKRAFT_BASE_URL=http://localhost:3000 \
CONSUMER_REWIND_BLOCKS=1000 \
node dist/index.js
```

Debug flag: setting `CONSUMER_SMOKE_ANY_PP=true` widens the filter from `pp_music_`/`pp_podcast_` to any `pp_` podping so you can see classification working when matching podpings are too rare to catch during a short test. Keep this off in production — the Podping Index re-broadcast relays would flood `/api/feeds/exists` with the full Hive podping firehose.

## MSP environment variables

On the MSP Vercel project, set:
- `PODPING_ENDPOINT_URL` — Railway URL with trailing slash (e.g. `https://msp-podping-abc.up.railway.app/`)
- `PODPING_BEARER_TOKEN` — same value as `PODPING_SHARED_SECRET`

## Rollback

**Pusher only** (MSP stops podping): unset `PODPING_BEARER_TOKEN` or `PODPING_ENDPOINT_URL` on the MSP Vercel project. MSP's `notifyPodping()` silently no-ops. No redeploy needed.

**Consumer only** (stop reacting to Hive podpings): set `CONSUMER_ENABLED=false` on Railway. The consumer boots idle; pusher and Caddy keep working.

**On-demand gossip**: set `GOSSIP_MODE=always` (or delete it) on Railway; the writer runs all the time again.

**Gossip only**: set `GOSSIP_ENABLED=false` on Railway. Hive writes continue.

## Implementation notes

- **Base image**: `brianoflondon/podping-hivepinger:1.4.1` on Docker Hub. Pinned to a specific tag — never `:latest`. Check [Docker Hub tags](https://hub.docker.com/r/brianoflondon/podping-hivepinger/tags) before bumping.
- **Caddy binary**: installed in the Dockerfile from the official v2.11.3 tarball with a pinned SHA-256. Keeps the Debian base from `python:3.13-slim` under `brianoflondon/podping-hivepinger`.
- **Node.js**: installed via NodeSource's apt repo in the Dockerfile (currently Node 24) so the consumer has a runtime.
- **gossip-writer**: binary copied from `podcastindexorg/podping-gossipwriter:0.15.0` (pinned by digest); its ZMQ is built in, and it needs only `libstdc++6` beyond libc. It runs in its own restart loop, so a crash restarts only the writer, never the pusher. With `GOSSIP_MODE=on-demand` the loop runs `gossip-gate` (Python, the `pyzmq` that hivepinger ships), which starts and stops the writer.
- **Config rendering**: `entrypoint.sh` renders `Caddyfile.template` → `/etc/caddy/Caddyfile` via `sed` at container start, substituting `__PORT__` and `__PODPING_SHARED_SECRET__`. Avoids Caddy's placeholder quirks inside `header` matcher values.
- **Hivepinger invocation**: `python -m hivepinger.api --host 127.0.0.1 --port 8000` (the 1.4.x CLI is flat — no `serve` subcommand, and the module entry is `hivepinger.api`, not `hivepinger`).
- **Consumer Hive client**: `@hiveio/dhive` with multi-RPC failover. Streams blocks in `Irreversible` mode (~45s lag, no fork handling). Rewinds `CONSUMER_REWIND_BLOCKS` (default 200) on boot, uses an in-memory LRU of 5000 tx ids for dedup during the rewind window. No persistence — trade-off: downtime > 10 min loses podpings in the gap.
- **Consumer filter**: only `custom_json` ops with `id` starting `pp_music_` or `pp_podcast_`. For each URL in the podping's `iris` array: if stablekraft-app already tracks it (via `GET /api/feeds/exists?url=…`), refresh it; else if the podping was signed by our `HIVE_ACCOUNT_NAME` (the MSP account), import it as an album (stablekraft-app's `/api/feeds` auto-upgrades `type` to `'podcast'` when the RSS declares `<podcast:medium>podcast</podcast:medium>`); else skip.
- **Health check**: `/health` proxies to hivepinger's own `/health` endpoint. Dead hivepinger → Caddy 502 → Railway restarts. No longer a static `ok`.
- **Process supervision**: `entrypoint.sh` uses `wait -n` + `trap 'kill 0'` so any child process exit terminates the container and triggers a Railway restart. No silent leaks.
- **Rotation**: to rotate the bearer token, update both `PODPING_SHARED_SECRET` on Railway and `PODPING_BEARER_TOKEN` on Vercel. Railway auto-redeploys on env change; Vercel needs an explicit redeploy for env changes to take effect.

## stablekraft-app dependency

The consumer calls three endpoints, all currently unauthenticated:

- `GET  /api/feeds/exists?url=<URL>` or `?guid=<GUID>` — returns `{ exists: boolean }`; a `?guid=` hit also returns `url` (the feed URL stablekraft stores), which the consumer uses to refresh a feed that a podping named only as `podcast:guid:` (`consumer/src/refresh-target.ts`). Blacklisted URLs always return `exists: false`.
- `POST /api/feeds/refresh-by-url` with body `{ originalUrl }` — refreshes a tracked feed.
- `POST /api/feeds` with body `{ originalUrl, type: "album" }` — imports a new feed (MSP-signed podpings only).

If any of those endpoint shapes changes, update `consumer/src/index.ts` accordingly.
