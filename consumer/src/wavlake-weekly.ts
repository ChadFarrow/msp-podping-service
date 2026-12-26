/**
 * Once a week: does Podcast Index hold the payment block that each moved Wavlake album has now?
 * One podping for each album where it does not (Chad, 2026-12-26: "Yes").
 *
 * Why: the relay listener podpings an album when its Nostr event changes, but a feed can change
 * with no new event (the artist's Lightning address, for example), and 211 albums that moved
 * before the listener existed still had the old keysend node in Podcast Index.
 *
 * One run, all of it slow and one request at a time:
 * 1. The list: every album on Wavlake's relay (wavlake-list.ts), so also those that moved later.
 * 2. Podcast Index: podcasts/batch/byguid, PI_BATCH guids a call, about 52 calls.
 * 3. The live feed of each album that Podcast Index has, one every 10 s: about 2 h 15 min.
 * 4. Wrong = the live block pays Lightning addresses and no node, and Podcast Index has another
 *    block. A block of an old kind, a gone feed or an unreadable answer is never "wrong".
 * 5. A podping for at most MAX_PER_RUN of them, in groups of GROUP an hour; right before a group,
 *    both sides are read again. The rest waits for the next week.
 *
 * Rules, each one tested in wavlake-weekly.test.ts:
 * - A 429 from either side ends the run. Nothing is tried again that week.
 * - Two tries: an album with MAX_TRIES podpings from our account since its last relay event gets no
 *   more, only a log line. The count comes from the Hive history (hive-history.ts); when that cannot
 *   be read, no podping goes out.
 * - No second run in a week, and no state on disk: a run starts only when the slot (RUN_DAY, RUN_HOUR
 *   UTC) passes while this process runs. A start or a restart waits for the NEXT slot. So a restart
 *   during a run ends it, and its albums wait a week.
 * - Never from Wednesday 16:00 to Thursday 01:00 in New York (the live show): no start, and a run
 *   that is still busy then stops.
 * - The podpings go through WavlakePodpinger.sendKnown: one per album an hour, none below its credit
 *   floor, reason update, medium music, and no place taken from the listener's queue. An album that
 *   waits in the listener (changed in the last 3 hours) is left to it.
 * - Never throws, never exits.
 */
import { WAVLAKE_DELAY_SEC } from './wavlake-delay.js';
import { PI_API_BASE, piAuthHeaders } from './podcast-index.js';
import { isCleanUrl, isWavlakeHost, namesAlbum, type WavlakePodpinger } from './wavlake-podping.js';
import { blockKey, feedRecipients, indexRecipients, isMoved, type Recipient } from './wavlake-value.js';
import type { WavlakeAlbum } from './wavlake-album.js';
import { logText } from './log-text.js';
import { USER_AGENT } from './user-agent.js';

/** Monday 08:00 UTC: 03:00 or 04:00 in New York, two days before the live show. */
export const RUN_DAY = 1;
export const RUN_HOUR = 8;
const WEEK_MS = 7 * 24 * 60 * 60_000;
/** A timer that fires later than this (a frozen container) skips the week. */
const LATE_MS = 30 * 60_000;
const TICK_MS = 60 * 60_000;

/** The call gives at most 26 feeds (seen 2026-12-26), so 20 leaves room for a guid that two feeds share. */
export const PI_BATCH = 20;
export const MAX_PER_RUN = 30;
export const GROUP = 10;
export const MAX_TRIES = 2;
const GROUP_GAP_MS = 61 * 60_000;
const PI_GAP_MS = 30_000;
const FEED_GAP_MS = 10_000;
const FETCH_TIMEOUT_MS = 30_000;
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const MAX_HOPS = 4;
/** This many failed feed reads in a row: Wavlake or the network is down. */
const FAIL_STREAK = 10;
/** An album that changed this recently belongs to the listener, and a cache can still serve its old feed. */
const FRESH_SEC = WAVLAKE_DELAY_SEC + 3300;

/** The first slot after `nowMs`. */
export function nextRun(nowMs: number): number {
  const d = new Date(nowMs);
  const today = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), RUN_HOUR);
  const slot = today + ((RUN_DAY - d.getUTCDay() + 7) % 7) * 24 * 60 * 60_000;
  return slot > nowMs ? slot : slot + WEEK_MS;
}

const NEW_YORK = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: '2-digit', hourCycle: 'h23' });

/** Wednesday 16:00 to Thursday 01:00 in New York. */
export function inShowTime(nowMs: number): boolean {
  const parts = Object.fromEntries(NEW_YORK.formatToParts(nowMs).map((p) => [p.type, p.value]));
  const hour = Number(parts.hour);
  return (parts.weekday === 'Wed' && hour >= 16) || (parts.weekday === 'Thu' && hour < 1);
}

export interface WeeklyOptions {
  piKey: string;
  piSecret: string;
  list: () => Promise<WavlakeAlbum[]>;
  /** Our podpings since a time, by URL (hive-history.ts). Throws when unknown. */
  history: (sinceSec: number) => Promise<Map<string, number[]>>;
  podpinger: Pick<WavlakePodpinger, 'sendKnown'>;
  /** True while the listener still holds a change of this album (AlbumDelay.has). */
  waiting?: (album: WavlakeAlbum) => boolean;
  /** Print what a run would send, and send nothing. */
  dryRun?: boolean;
  piGapMs?: number;
  feedGapMs?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  log?: (message: string) => void;
}

/** Ends the run; the message is its last log line. */
class Stop extends Error {}

interface Indexed {
  url: string;
  block: Recipient[];
}
interface Wrong {
  album: WavlakeAlbum;
  url: string;
}
/** gone: 404 or 410. refused: an address that is never read. failed: Wavlake or the network did not answer well. */
type Live = { ok: true; block: Recipient[] } | { ok: false; why: string; kind: 'gone' | 'refused' | 'failed' };

export interface WeeklyResult {
  finished: boolean;
  wrong: number;
  /** The URLs that got a podping (in a dry run: that would get one). */
  sent: string[];
}

export class WeeklyCheck {
  private readonly o: WeeklyOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly logLine: (message: string) => void;
  private slot = 0;
  private lastPi = Number.NEGATIVE_INFINITY;
  private lastFeed = Number.NEGATIVE_INFINITY;
  /** Feed reads in a row that failed. */
  private failedReads = 0;

  constructor(opts: WeeklyOptions) {
    this.o = opts;
    this.fetchImpl = opts.fetch ?? fetch;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = opts.now ?? Date.now;
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.logLine = opts.log ?? ((m) => console.log(m));
  }

  /** Wait for the next slot, then for each one after it. */
  start(): void {
    this.slot = nextRun(this.now());
    this.log(`on; next run ${new Date(this.slot).toISOString()} (Mondays; at most ${MAX_PER_RUN} podpings a run)`);
    this.arm();
  }

  private arm(): void {
    // Short timers: one long one drifts, and nothing would show that it was lost. (A run never lasts
    // until the next slot: show time ends it at the latest.)
    this.setTimer(() => this.tick(), Math.min(TICK_MS, Math.max(1000, this.slot - this.now())));
  }

  private tick(): void {
    const now = this.now();
    if (now >= this.slot) {
      const due = this.slot;
      this.slot = nextRun(Math.max(now, due));
      if (now - due > LATE_MS) this.log('the slot passed while this process slept; skip this week');
      else void this.run();
    }
    this.arm();
  }

  async run(): Promise<WeeklyResult> {
    const result: WeeklyResult = { finished: false, wrong: 0, sent: [] };
    try {
      await this.work(result);
      result.finished = true;
    } catch (err) {
      this.log(`stopped: ${err instanceof Stop ? err.message : `error ${logText(err)}`}; the rest waits for the next week`);
    }
    this.log(`${result.finished ? 'done' : 'not finished'}: ${result.wrong} wrong, ${result.sent.length} ${this.o.dryRun ? 'would be sent (dry run)' : 'sent'}`);
    return result;
  }

  private async work(result: WeeklyResult): Promise<void> {
    this.checkTime();
    this.failedReads = 0;
    const all = await this.o.list();
    const albums = all.filter((a) => !this.withListener(a) && a.podcastGuid !== null);
    this.log(`${all.length} albums on the relay; ${albums.length} to compare`);
    const indexed = await this.readIndex(albums);
    this.log(`${indexed.size} of them are in Podcast Index`);

    const wrong: Wrong[] = [];
    const n = { right: 0, notMoved: 0, gone: 0, unread: 0 };
    for (const album of albums) {
      const pi = indexed.get(album);
      if (!pi) continue;
      const live = await this.readLive(album.feedUrl);
      if (!live.ok) {
        if (live.kind === 'gone') n.gone++;
        else n.unread++;
        continue;
      }
      if (!isMoved(live.block)) n.notMoved++;
      else if (blockKey(live.block) === blockKey(pi.block)) n.right++;
      else wrong.push({ album, url: pi.url });
    }
    result.wrong = wrong.length;
    this.log(`${n.right} right, ${wrong.length} wrong, ${n.notMoved} not moved, ${n.gone} gone, ${n.unread} not readable`);
    if (wrong.length > 0) await this.send(await this.choose(wrong), result);
  }

  /** The albums that may get a podping: fewer than two tries, fewest tries first. */
  private async choose(wrong: Wrong[]): Promise<Wrong[]> {
    let sent: Map<string, number[]>;
    try {
      sent = await this.o.history(Math.min(...wrong.map((w) => w.album.createdAt)));
    } catch (err) {
      throw new Stop(`our podpings on Hive cannot be read (${logText(err)}); no podping`);
    }
    // Under every URL of the album: after a podping, Podcast Index can store it under another one
    // (www.wavlake.com became wavlake.com on 2026-12-18).
    const urls = [...sent.keys()].filter(isCleanUrl);
    const count = ({ album }: Wrong): number =>
      urls.filter((u) => namesAlbum(u, album)).reduce((n, u) => n + (sent.get(u) ?? []).filter((t) => t >= album.createdAt).length, 0);
    const tries = new Map(wrong.map((w) => [w, count(w)]));
    const open: Wrong[] = [];
    for (const w of wrong) {
      if ((tries.get(w) ?? 0) < MAX_TRIES) open.push(w);
      else this.log(`${name(w)}: still wrong in Podcast Index after ${tries.get(w)} podpings; no more`);
    }
    open.sort((a, b) => (tries.get(a) ?? 0) - (tries.get(b) ?? 0) || a.album.createdAt - b.album.createdAt);
    this.log(`${open.length} albums need a podping; at most ${MAX_PER_RUN} in this run`);
    return open;
  }

  private async send(todo: Wrong[], result: WeeklyResult): Promise<void> {
    let next = 0;
    let sentBefore = 0;
    // An album that fails the second look takes no place of the MAX_PER_RUN, or a few dead entries
    // (no try counted, so first again each week) could keep all others out.
    while (next < todo.length && result.sent.length < MAX_PER_RUN) {
      if (result.sent.length > sentBefore && !this.o.dryRun) await this.sleep(GROUP_GAP_MS);
      sentBefore = result.sent.length;
      const group = todo.slice(next, next + Math.min(GROUP, MAX_PER_RUN - result.sent.length));
      next += group.length;
      // Hours can lie between the first look and this one: read both sides again.
      const indexed = await this.readIndex(group.map((w) => w.album));
      const still: Wrong[] = [];
      for (const w of group) {
        const pi = indexed.get(w.album);
        const live = pi && (await this.readLive(pi.url));
        if (!pi || !live?.ok || !isMoved(live.block)) this.log(`${name(w)}: not readable or not moved at the second look; no podping`);
        else if (blockKey(live.block) === blockKey(pi.block)) this.log(`${name(w)}: right at the second look; no podping`);
        else still.push({ album: w.album, url: pi.url });
      }
      // Sent together, so hivepinger puts the group in one Hive operation.
      for (const w of still) {
        this.checkTime();
        if (this.withListener(w.album)) {
          this.log(`${name(w)}: changed meanwhile; left to the listener`);
          continue;
        }
        if (!this.o.dryRun) {
          const answer = await this.o.podpinger.sendKnown(w.album, w.url);
          if (answer === 'recent') {
            this.log(`${name(w)}: podpinged less than an hour ago; skip`);
            continue;
          }
          if (answer !== 'sent') throw new Stop(`no podping for ${w.album.uuid} (${answer})`);
        }
        result.sent.push(w.url);
        this.log(`${name(w)}: ${this.o.dryRun ? 'would podping' : 'podpinged'} ${w.url}`);
      }
    }
    if (next < todo.length) this.log(`${todo.length - next} albums wait for the next week`);
  }

  /** What Podcast Index holds for each album; an album that it does not have is not in the map. */
  private async readIndex(albums: WavlakeAlbum[]): Promise<Map<WavlakeAlbum, Indexed>> {
    const out = new Map<WavlakeAlbum, Indexed>();
    for (let i = 0; i < albums.length; i += PI_BATCH) {
      const batch = albums.slice(i, i + PI_BATCH);
      const feeds = await this.piBatch(batch.map((a) => a.podcastGuid as string));
      for (const album of batch) {
        for (const f of feeds) {
          if (typeof f?.podcastGuid !== 'string' || f.podcastGuid.toLowerCase() !== album.podcastGuid || f.dead) continue;
          // The same rule as for every Wavlake podping: a plain URL of this album, or none.
          if (typeof f.url !== 'string' || !isCleanUrl(f.url) || !namesAlbum(f.url, album)) {
            this.log(`${album.uuid}: Podcast Index has another feed's URL (${logText(f.url, 160)}); ignored`);
            continue;
          }
          const block = indexRecipients(f.valueBlock);
          if (block) out.set(album, { url: f.url, block });
          else this.log(`${album.uuid}: the block in Podcast Index is not readable; ignored`);
        }
      }
    }
    return out;
  }

  private async piBatch(guids: string[]): Promise<Record<string, unknown>[]> {
    for (let attempt = 1; ; attempt++) {
      await this.pause(this.lastPi + (this.o.piGapMs ?? PI_GAP_MS));
      this.lastPi = this.now();
      let why: string;
      try {
        const res = await this.fetchImpl(`${PI_API_BASE}/podcasts/batch/byguid`, {
          method: 'POST',
          redirect: 'error',
          headers: { ...piAuthHeaders(this.o.piKey, this.o.piSecret, this.now() / 1000), 'Content-Type': 'application/json' },
          body: JSON.stringify(guids),
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        if (res.status === 200) {
          const body = JSON.parse((await readCapped(res)) ?? 'null') as { feeds?: unknown; found?: unknown } | null;
          if (Array.isArray(body?.feeds)) return body.feeds as Record<string, unknown>[];
          // None of the guids is known: { status: "false", found: 0 }, with no list (seen 2026-12-26).
          if (body?.found === 0) return [];
          why = 'an answer with no feed list';
        } else {
          await res.body?.cancel();
          why = `HTTP ${res.status}`;
          if (res.status < 500) throw new Stop(`Podcast Index answered ${why}`);
        }
      } catch (err) {
        if (err instanceof Stop) throw err;
        why = logText(err);
      }
      if (attempt >= 2) throw new Stop(`Podcast Index failed twice (${why})`);
    }
  }

  /** One live feed. FAIL_STREAK failures in a row end the run, in the first look and in the second. */
  private async readLive(from: string): Promise<Live> {
    const live = await this.fetchLive(from);
    if (live.ok || live.kind === 'gone') this.failedReads = 0;
    else if (live.kind === 'failed' && ++this.failedReads >= FAIL_STREAK) throw new Stop(`${this.failedReads} feed reads in a row failed (${live.why})`);
    return live;
  }

  /** Each redirect is followed by hand, on https and wavlake.com only. */
  private async fetchLive(from: string): Promise<Live> {
    let url = from;
    const failed = (why: string): Live => ({ ok: false, why, kind: 'failed' });
    for (let hop = 0; hop < MAX_HOPS; hop++) {
      if (!isWavlakeHttps(url)) return { ok: false, why: 'not https on wavlake.com', kind: 'refused' };
      await this.pause(this.lastFeed + (this.o.feedGapMs ?? FEED_GAP_MS));
      this.lastFeed = this.now();
      try {
        const res = await this.fetchImpl(url, {
          redirect: 'manual',
          headers: { 'User-Agent': USER_AGENT, Accept: 'application/rss+xml, application/xml;q=0.9' },
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        if (res.status === 200) {
          const text = await readCapped(res);
          const block = text === null ? null : feedRecipients(text);
          return block ? { ok: true, block } : failed('not a readable feed');
        }
        await res.body?.cancel();
        if (res.status === 429 || res.status === 503) throw new Stop(`Wavlake answered HTTP ${res.status}`);
        if (res.status === 404 || res.status === 410) return { ok: false, why: `HTTP ${res.status}`, kind: 'gone' };
        const location = res.headers.get('location');
        if (![301, 302, 303, 307, 308].includes(res.status) || !location) return failed(`HTTP ${res.status}`);
        url = new URL(location, url).href;
      } catch (err) {
        if (err instanceof Stop) throw err;
        return failed(logText(err));
      }
    }
    return failed('too many redirects');
  }

  private withListener(album: WavlakeAlbum): boolean {
    return this.now() / 1000 - album.createdAt < FRESH_SEC || (this.o.waiting?.(album) ?? false);
  }

  private checkTime(): void {
    if (inShowTime(this.now())) throw new Stop('it is show time (Wednesday 16:00 to Thursday 01:00 in New York)');
  }

  private async pause(untilMs: number): Promise<void> {
    const wait = untilMs - this.now();
    if (wait > 0) await this.sleep(wait);
    this.checkTime();
  }

  private log(message: string): void {
    this.logLine(`[wavlake-weekly] ${message}`);
  }
}

function name(w: Wrong): string {
  return `${w.album.uuid} ${JSON.stringify(logText(w.album.title, 80))}`;
}

function isWavlakeHttps(raw: string): boolean {
  if (!isWavlakeHost(raw)) return false;
  const u = new URL(raw);
  return u.protocol === 'https:' && u.port === '' && !u.username && !u.password;
}

/** The body as text, or null when it is larger than MAX_BODY_BYTES. */
async function readCapped(res: Response): Promise<string | null> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}
