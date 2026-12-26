# The Wavlake relay listener (consumer)

Wavlake sends no podpings (0 of 656,523 podping URLs on Hive, 10–17 Dec 2026), while it
moves its albums from one keysend node to Lightning-address splits. So stablekraft-app and
Podcast Index kept old data for moved albums. Since 2026-12-17 (Chad: "WL-relay: yes",
"wl-podping: yes") the consumer also listens to Wavlake's own Nostr relay, and for each
changed album it (1) makes stablekraft-app read the album again and (2) sends one podping, so
Podcast Index and every podping listener read it again.

Code: `consumer/src/wavlake-relay.ts` (the subscription), `wavlake-album.ts` (the filter and the
feed URL), `nostr-event.ts` (id and signature), `wavlake-refresher.ts` (stablekraft),
`wavlake-delay.ts` (the wait before both), `wavlake-podping.ts` (Podcast Index lookup and podping), `wavlake-config.ts` (switches),
`wavlake-weekly.ts` (the weekly check, with `wavlake-list.ts`, `wavlake-value.ts` and `hive-history.ts`),
wired in `index.ts`. Each rule below has a test in the matching `*.test.ts`.

## What Wavlake publishes

- `wss://relay.wavlake.com` (strfry; NIP-11: `restricted_writes: true`, `max_limit: 100`,
  `created_at_lower_limit: 900`). A release is an addressable kind **34139** event with
  `["t","album"]`; a 34139 without that tag is a listener playlist, kind 36787 is a track
  (wavlake/NIPs README, https://wavlake.com/nostr-kinds.json).
- Music reaches the relay only through Wavlake's publish API, which issues the release's `d`
  UUID to the signer (dev.wavlake.com, publishing-music guide and relay page). A moved release
  keeps its OLD album id as `d` (the UUID in `https://wavlake.com/feed/music/<uuid>`); a new
  release gets a fresh UUID and has no old URL (404).
- **Each release is signed by its artist's own key**, not by one Wavlake key: 15 different
  pubkeys in 7 days of album events (2026-12-17). So there is no key to pin. The trust anchor is
  the pinned relay URL; the consumer re-checks every event itself (shape, kind, `t=album`, a
  strict lowercase-UUID `d`, the NIP-01 id, the BIP-340 signature). A forged event can at worst
  cause one extra refresh of an album that stablekraft already tracks (the refresh reads the
  row's own stored URL) and one podping for a Wavlake URL that Podcast Index already holds.
- The event's `created_at` is the moment the feed changed: "Ganglio" has created_at
  2026-12-16T20:04:02Z, the same second as its feed's `lastBuildDate`.
- The release carries its feed's podcast:guid as `["i","podcast:guid:<guid>"]`.

## The feed URL

`https://feeds.wavlake.com/v1/album/<naddr>`, the naddr encoded from the event (NIP-19 TLVs:
0 identifier = `d`, 2 author = pubkey, 3 kind = 34139, no relay hint). That is exactly the
target of Wavlake's redirect from the old URL; a test pins two real redirects (Ganglio and
"MAKE MY DAY"). Do not send `https://wavlake.com/feed/music/<uuid>`: stablekraft rows store
three old forms, and that one finds only about 2,364 of them (stablekraft-app agent,
2026-12-17). stablekraft's lookup ladder (rung `wavlake-naddr`) decodes the naddr and matches
any Wavlake row whose URL holds the UUID; a row stored under the naddr URL itself matches
exactly.

## The wait (wavlake-delay.ts)

The refresh and the podping go out **2 h 5 min after the event**, not at once (Chad,
2026-12-18: "wait 2 hours"). Wavlake answers a feed URL with `cache-control: public,
max-age=3600, stale-while-revalidate=3600`, so for up to two hours after a change a reader
can get the old XML. We first acted one second after the event. On 2026-12-17 at 21:11 UTC,
five albums moved: Podcast Index read all five 19 s after our podping (its lastUpdate moved),
and three still had the old keysend split. **A moved lastUpdate does not prove new data:
compare the value block.**

- The wait counts from the event's `created_at`; an event older than that is due at once.
- An edit during the wait replaces the waiting version and starts the wait again, so a series
  of edits is one refresh and one podping.
- The waiting albums are in memory only. The boot rewind (default 3 h) is longer than the
  wait, so a restart of less than 55 minutes loses none.

## stablekraft (wavlake-refresher.ts)

`GET /api/feeds/exists?url=<naddr URL>` first; untracked: skip, never import. Tracked: `POST
/api/feeds/refresh-by-url {originalUrl: <naddr URL>}`. refresh-by-url allows 30 requests a
minute per IP, shared with the Hive path; its limiter counts before the lookup, so a 404 costs
budget too, hence exists first. Wavlake moves albums in bursts (72 events in 6 s on
2026-12-14), so refreshes go out one at a time, at most one per 6 s. A 429 pauses the queue for
its Retry-After (60 s without one), three times at most. A 202 means stablekraft refreshed the
feed in its last 5 minutes and queued one more: done.

## The podping (wavlake-podping.ts)

The URL must be the one Podcast Index holds, or the podping is ignored there. Podcast Index
keeps old forms (`wavlake.com/feed/<uuid>`, `wavlake.com/feed/music/<uuid>`, the naddr URL for
new releases). Lookup: `podcasts/byguid` with the `i` tag's guid, then `podcasts/byfeedurl`
for each form. A URL is used only when it is printable ASCII (no space, no control character),
in its own parsed form (`new URL(u).href === u`, so no `\` or `..`) with no user name, is on wavlake.com (or a subdomain) and names the album (a path segment equal to its UUID, or
an naddr with its kind, author and `d`, in any order: one feed has the kind first). No match: no podping, one log line. Results are cached (hit 6 h, miss
1 h). The lookups go out one a second at most; a 429 waits its Retry-After (60 s without one),
and after three 429s the lookup fails (no podping, nothing cached).

The podping is a GET to hivepinger on `127.0.0.1:8000` (reason `update`, medium `music`), so
it is signed by `HIVE_ACCOUNT_NAME` and also goes to gossip, as MSP's podpings do (on demand,
each podping starts the gossip writer for about 2 minutes). Guards: one per album per hour, at most
30 in any hour (more wait, up to 1,000 albums), none while the account has less than 50 % of
its Resource Credits, and the switch `CONSUMER_WAVLAKE_PODPING=false`.

**Resource Credits:** MSP's own podpings use the same account. On 2026-12-17 `chadf` had 21.2
billion RC at most, and one `custom_json` cost about 0.18 billion on average
(`rc_api.get_rc_stats`): about 120 ops on a full bar, and about 24 a day of regeneration (a
full bar takes 5 days). hivepinger puts every `update` of one 10-second window into one op (up
to 120 IRIs), so a burst of albums costs a few ops; a steady trickle costs one op each. So the
consumer reads the account's RC (`rc.getRCMana`) before each podping and sends none below 50
%; a failed read does not block the podping (hivepinger refuses by itself when RC is empty). It needs `PODCASTINDEX_API_KEY` and
`PODCASTINDEX_API_SECRET` on the pusher service (copied from the Keychain on 2026-12-17; the
copies are in vibe-kit `secrets-map.md`). Without them the podpings stay off and the boot log
says why. Every process of the container sees the pair, as hivepinger sees the posting key:
they all run as root in one container, so a per-process environment would not keep it apart
(each can read `/proc/<pid>/environ`).

**No loop, no double refresh:** our podping comes back through the Hive tail about a minute
later, signed by the MSP account. `handleIri` skips every podping from the MSP account for a
wavlake.com URL (`isOwnWavlakePodping`): MSP never publishes a Wavlake feed, the relay path
already refreshed the album, and the Hive path must not import it. **Not covered:** the weekly check
sends only the podping and does not refresh stablekraft-app, so an address that changed with no relay
event stays old there until stablekraft reads the feed for another reason.

## The weekly check (wavlake-weekly.ts)

A feed can change with no new relay event: an artist's new Lightning address, or an album that
moved before the listener existed. On 2026-12-26, 212 of the 757 moved albums were wrong in
Podcast Index (211 old keysend nodes, 1 old address). One podping each made all 212 right. So the
consumer looks by itself once a week (Chad, 2026-12-26).

**When:** Monday 08:00 UTC, about 2 h 45 min of reading, then up to three groups of podpings an hour
apart. Never from Wednesday 16:00 to Thursday 01:00 in New York. A run starts only when the slot
passes while the process runs: a start or a restart waits for the next Monday. So a deploy cannot start
a second run, and **a restart during a run ends that run**, until the next week.

1. **The list** is Wavlake's relay: every kind 34139 album (1,026 in 11 requests), each with its
   podcast:guid. All 757 moved feeds of the Mac mini's nightly feed check were in it, and an
   album that moves later is in the next list. A list that did not come whole ends the run.
2. **Podcast Index:** `POST podcasts/batch/byguid`, 20 guids a call, 30 s apart: 52 calls. The answer
   holds at most 26 feeds, however many guids you send. Its block is `valueBlock`, a JSON text. A batch
   with no known guid answers 200 with `found: 0` and no `feeds`. The calls for one feed give `value`,
   with an extra 1 % row (podcastindex@getalby.com) that no feed has: it is left out, or every old
   block looks like it has a Lightning address. On 2026-12-26 the API answered 429 (Retry-After 59
   min) after about 830 single calls from one address, so do not go back to one call an album.
3. **The live feeds,** 10 s apart, by their naddr URL (no redirect).
   The first dry run (2026-12-26) found 754 right and 53 wrong. 52 of the 53 stand in Podcast Index as
   `www.wavlake.com/feed/<uuid>`, last read in 2023 or 2024, 45 of them with no block at all; the nightly
   check of the Mac mini did not know them. A podping works there: Podcast Index reads the feed within a
   minute and then stores it as `wavlake.com/feed/<uuid>` (33 sent on 2026-12-18, 3 of them looked at).
4. **Wrong** = the live channel block has Lightning addresses and no node, and its types, addresses and
   splits are not those of Podcast Index. A gone or unreadable feed is never wrong.
5. **At most 30 podpings a run,** 10 an hour. Before each group, both sides are read again; an album
   that fails this second look takes no place of the 30. The log says how many wait for the next week.

**Two tries.** An album with two podpings from our account since its last relay event gets no more, only
`still wrong in Podcast Index after 2 podpings; no more`. The container keeps no state, so the count
comes from the account's Hive history (`hive-history.ts`); the podpings of the listener count too, and those
for every URL of the album. If the history cannot be read, nothing is sent. An address that changes
again with no new event after two podpings is therefore only a log line.

**A 429 (or a 503 from Wavlake) ends the run at once.** Another failure of a Podcast Index call gets one more try.

**The normal podpings go first.** The weekly ones do not use the listener's queue or its 30 an hour
(`WavlakePodpinger.sendKnown`), and stop below 60 % Resource Credits, where the listener goes on to 50 %. An
album that waits in the listener, or changed in the last 3 hours, is left to it.

**Dry run:** `npm run weekly-dry-run` in `consumer/` (after `npm run build`, with the Podcast Index pair in the
environment) does one run on live data and prints what it would send. It has no path to hivepinger.

## Catch-up and liveness (wavlake-relay.ts)

- The consumer keeps no state on disk. The first REQ after a start reaches
  `CONSUMER_WAVLAKE_REWIND_SECONDS` back (default 10800: the wait and 55 minutes). After a
  restart, an album podpinged in those last 55 minutes can get a second podping (the
  one-per-hour memory is per process).
- `since` moves forward only on proof: the EOSE that ends a full catch-up (to the main REQ's
  time), a heartbeat's EOSE, or a verified live event, each minus 900 s (the relay accepts a
  created_at up to 900 s old) and never past now. A reconnect asks from there, at most 24 h
  back. Replays are dropped by event id, older versions by address (pubkey + `d`) and
  created_at. An event more than 900 s in the future (the relay's own limit) is dropped, so it
  cannot hide the real versions after it.
- A full page (100 events) pages back with `until` until `since` (at most 50 pages).
- No open in 30 s, no EOSE 60 s after a REQ, or no answer to the 5-minute heartbeat (a REQ for
  an id that cannot exist): close and reconnect, backoff 1 s doubling to 5 minutes.
- Never exits: every socket callback and timer is wrapped; an error is a log line. A child that
  exits would take the whole container down (`entrypoint.sh`, `wait -n`).

## Logs

```
[wavlake] connecting to wss://relay.wavlake.com (attempt 1, since …)
[wavlake] connected; reading album events since …
[wavlake] album <uuid> "<title>" by <pubkey8> created … (event <id8>)
[wavlake] <uuid>: waits for Wavlake's cache until 2026-12-18T14:05:00Z
[wavlake] caught up (N stored, N extra page(s)); live
[wavlake] <uuid> refresh 200 https://feeds.wavlake.com/v1/album/naddr1…
[wavlake] <uuid>: not in stablekraft; skip
[wavlake] <uuid> podping 200 https://wavlake.com/feed/<uuid>
[wavlake] <uuid>: not in Podcast Index; no podping
[wavlake] <uuid>: Resource Credits at 42.0 % (floor 50 %); no podping
[wavlake] relay closed (code 1006); reconnect #1 in 1s
[wavlake-weekly] on; next run 2026-12-28T08:00:00.000Z (Mondays; at most 30 podpings a run)
[wavlake-weekly] 700 right, 2 wrong, 60 not moved, 9 gone, 0 not readable
[wavlake-weekly] <uuid> "<title>": podpinged https://wavlake.com/feed/<uuid>
[wavlake-weekly] stopped: Podcast Index answered HTTP 429; the rest waits for the next week
[wavlake-weekly] done: 2 wrong, 2 sent
[<txid>] own wavlake podping, skip: https://wavlake.com/feed/<uuid>
```

## Switches (Railway, service msp-podping-service in project podping)

| Variable | Effect |
|---|---|
| `CONSUMER_WAVLAKE_ENABLED=false` | No relay listener: no refreshes, no podpings. |
| `CONSUMER_WAVLAKE_PODPING=false` | Refreshes go on; no podpings. |
| `CONSUMER_WAVLAKE_WEEKLY=false` | No weekly check. It is also off when the listener or its podpings are off. |
| `CONSUMER_WAVLAKE_REWIND_SECONDS` | Boot rewind, 0 to 86400 (default 10800). Keep it longer than the wait (7500), or a restart loses the waiting albums. |

A change restarts the container with the same image; no code deploy.

## Tested

- 2026-12-17, live from the Mac mini (stubs for the refresh POST and hivepinger): 8 album events
  in 24 h, 6 tracked by stablekraft and refreshed by their naddr URL, 2 untracked skipped; 7 of
  8 found in Podcast Index (Mokili, a new release, under exactly our naddr URL; Ganglio under
  `wavlake.com/feed/<uuid>`), 1 not in Podcast Index, no podping.
