/**
 * One podping for each changed Wavlake album, so Podcast Index and every app
 * that listens to podpings read the feed again (Chad, 2026-12-17: "wl-podping:
 * yes"). Wavlake sends no podpings itself, and Podcast Index's copy of a moved
 * album can be weeks old: the old keysend split instead of the new lnaddresses.
 *
 * The URL must be the one Podcast Index HAS for the album, or the podping is
 * ignored there. Podcast Index keeps old Wavlake forms, so the lookup asks
 * `podcasts/byguid` with the release's podcast:guid (its `i` tag) first, then
 * `podcasts/byfeedurl` for each known form. A URL is used only when it is on
 * wavlake.com (or a subdomain) and names this album: a path segment equal to its
 * UUID, or an naddr of it. No match: no podping, one log line.
 *
 * The podping goes to hivepinger on 127.0.0.1:8000 in this container (the
 * pusher's backend, the same as MSP's podpings, signed by HIVE_ACCOUNT_NAME),
 * as reason `update`, medium `music`. Guards:
 * - one podping per album per hour (`perAlbumMs`);
 * - at most `maxPerHour` (default 30) in any hour; more wait their turn, up to
 *   `maxPending` albums;
 * - none while the signing account has less than RC_FLOOR_PERCENT (50 %) of its
 *   Resource Credits (`rcPercent`): MSP's own podpings use the same account, and
 *   one podping op costs about 0.8 % of its credits (2026-12-17);
 * - the switch CONSUMER_WAVLAKE_PODPING=false (index.ts) turns them all off.
 * The Podcast Index lookups are paced (one a second) and wait out a 429. A URL
 * that is not plain (a space or control character, not in its own parsed form,
 * a user name) is never sent, and never logged raw.
 * Our own podping comes back through the Hive tail; index.ts skips it there
 * (isOwnWavlakePodping), so it adds no second stablekraft refresh and no loop.
 * The memory is per process: after a restart, the boot rewind can podping an
 * album again that was podpinged in the 55 minutes before (wavlake-delay.ts).
 *
 * Never throws: every error is logged, and the album is skipped.
 */
import { naddrNames, type WavlakeAlbum } from './wavlake-album.js';
import { PI_API_BASE, piAuthHeaders } from './podcast-index.js';
import { logText } from './log-text.js';
import { USER_AGENT } from './user-agent.js';

/** hivepinger, as entrypoint.sh starts it; Caddy's bearer gate is in front of it only from outside. */
export const HIVEPINGER_URL = 'http://127.0.0.1:8000';

export interface PodpingerOptions {
  piKey: string;
  piSecret: string;
  /** The switch. Default true. */
  enabled?: boolean;
  maxPerHour?: number;
  perAlbumMs?: number;
  maxPending?: number;
  hivepingerUrl?: string;
  /**
   * The signing account's Resource Credits, 0 to 100 (index.ts reads them from Hive). Below
   * RC_FLOOR_PERCENT no podping is sent, so a burst cannot empty the account that MSP's own
   * podpings use. null or an error: no check.
   */
  rcPercent?: () => Promise<number | null>;
  /** Least time between two Podcast Index requests. Default 1000 ms. */
  piGapMs?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (message: string) => void;
}

const HOUR_MS = 60 * 60_000;
const FETCH_TIMEOUT_MS = 15_000;
const FOUND_TTL_MS = 6 * HOUR_MS;
const MISS_TTL_MS = HOUR_MS;
const CACHE_MAX = 5000;
/** Below this share of its Resource Credits, the signing account sends no Wavlake podping. */
export const RC_FLOOR_PERCENT = 50;
/** The weekly check stops earlier, so its podpings never take the credits that the listener needs. */
export const WEEKLY_RC_FLOOR_PERCENT = 60;
const PI_GAP_MS = 1000;
/** Tries of one Podcast Index request when it answers 429. */
const PI_TRIES = 3;
/** Only printable ASCII: no space, no control or line-separator character in a URL we send or log. */
const PLAIN_URL = /^[\x21-\x7e]+$/;

/**
 * A URL we may send: printable ASCII, already in its own parsed form (so no `\`, `..` or other
 * spelling that two URL parsers could read as different hosts or paths), and with no user name
 * or password.
 */
export function isCleanUrl(raw: string): boolean {
  if (!PLAIN_URL.test(raw)) return false;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  return u.href === raw && u.username === '' && u.password === '';
}

/** True for a podping that our own Wavlake path sent: signed by the MSP account, on wavlake.com. */
export function isOwnWavlakePodping(fromMsp: boolean, iri: string): boolean {
  if (!fromMsp) return false;
  return isWavlakeHost(iri);
}

export function isWavlakeHost(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  return parsed.hostname === 'wavlake.com' || parsed.hostname.endsWith('.wavlake.com');
}

/** A Podcast Index URL is used only when it is a Wavlake URL of this album. */
export function namesAlbum(url: string, album: WavlakeAlbum): boolean {
  if (url === album.feedUrl) return true;
  if (!isWavlakeHost(url)) return false;
  const parts = new URL(url).pathname.split('/');
  return parts.includes(album.uuid) || parts.some((p) => naddrNames(p, album));
}

/** The forms in which Podcast Index stores Wavlake album feeds, most common first. */
function candidateUrls(album: WavlakeAlbum): string[] {
  const u = album.uuid;
  return [
    `https://wavlake.com/feed/music/${u}`,
    `https://wavlake.com/feed/${u}`,
    `https://www.wavlake.com/feed/${u}`,
    `https://www.wavlake.com/feed/music/${u}`,
    album.feedUrl,
  ];
}

type Lookup =
  | { kind: 'found'; url: string }
  | { kind: 'miss' }
  | { kind: 'error'; why: string }
  | { kind: 'busy'; waitMs: number };

export class WavlakePodpinger {
  private readonly piKey: string;
  private readonly piSecret: string;
  private readonly enabled: boolean;
  private readonly maxPerHour: number;
  private readonly perAlbumMs: number;
  private readonly maxPending: number;
  private readonly hivepingerUrl: string;
  private readonly rcPercent: (() => Promise<number | null>) | undefined;
  private readonly piGapMs: number;
  private lastPiAt = Number.NEGATIVE_INFINITY;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly log: (message: string) => void;

  private readonly pending = new Map<string, WavlakeAlbum>();
  private draining: Promise<void> | null = null;
  /** When each album was last podpinged. */
  private readonly lastSent = new Map<string, number>();
  /** Send times in the last hour, oldest first. */
  private sentTimes: number[] = [];
  /** The same for sendKnown(): kept apart, so the weekly check never makes a changed album wait. */
  private knownTimes: number[] = [];
  private readonly lookups = new Map<string, { url: string | null; at: number }>();

  constructor(opts: PodpingerOptions) {
    this.piKey = opts.piKey;
    this.piSecret = opts.piSecret;
    this.enabled = opts.enabled ?? true;
    this.maxPerHour = Math.max(1, opts.maxPerHour ?? 30);
    this.perAlbumMs = opts.perAlbumMs ?? HOUR_MS;
    this.maxPending = opts.maxPending ?? 1000;
    this.hivepingerUrl = (opts.hivepingerUrl ?? HIVEPINGER_URL).replace(/\/$/, '');
    this.rcPercent = opts.rcPercent;
    this.piGapMs = opts.piGapMs ?? PI_GAP_MS;
    this.fetchImpl = opts.fetch ?? fetch;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? ((m) => console.log(m));
  }

  offer(album: WavlakeAlbum): void {
    if (!this.enabled) return;
    if (!this.pending.has(album.uuid) && this.pending.size >= this.maxPending) {
      this.log(`[wavlake] ${album.uuid}: podping queue full (${this.maxPending}); no podping`);
      return;
    }
    this.pending.set(album.uuid, album);
    if (!this.draining) {
      this.draining = this.drain()
        .catch((err) => this.log(`[wavlake] podping queue error: ${logText(err)}`))
        .finally(() => {
          this.draining = null;
        });
    }
  }

  /** Resolves when nothing waits (for tests). */
  async idle(): Promise<void> {
    while (this.draining) await this.draining;
  }

  private async drain(): Promise<void> {
    for (;;) {
      const next = this.pending.entries().next();
      if (next.done) return;
      const [uuid, album] = next.value;
      this.pending.delete(uuid);
      try {
        await this.process(album);
      } catch (err) {
        this.log(`[wavlake] ${uuid}: podping error: ${logText(err)}`);
      }
    }
  }

  private async process(album: WavlakeAlbum): Promise<void> {
    const last = this.lastSent.get(album.uuid);
    if (last !== undefined && this.now() - last < this.perAlbumMs) {
      this.log(`[wavlake] ${album.uuid}: podpinged ${Math.round((this.now() - last) / 60_000)}m ago; skip`);
      return;
    }
    const url = await this.piUrl(album);
    if (!url) return;

    this.sentTimes = this.sentTimes.filter((t) => this.now() - t < HOUR_MS);
    if (this.sentTimes.length >= this.maxPerHour) {
      const wait = this.sentTimes[0] + HOUR_MS - this.now();
      this.log(`[wavlake] ${album.uuid}: podping cap (${this.maxPerHour} an hour) reached; waiting ${Math.ceil(wait / 1000)}s`);
      await this.sleep(Math.max(0, wait));
      this.sentTimes = this.sentTimes.filter((t) => this.now() - t < HOUR_MS);
    }

    if (!(await this.enoughCredits(album, RC_FLOOR_PERCENT))) return;
    await this.post(album, url, this.sentTimes);
  }

  /**
   * One podping for a URL that the caller already found in Podcast Index and checked (the weekly
   * check). It does not go through the queue and does not count for its cap, so it never delays
   * the podping of a changed album; but it needs a free place under that cap itself. Never throws.
   */
  async sendKnown(album: WavlakeAlbum, url: string): Promise<'sent' | 'recent' | 'busy' | 'low-credits' | 'refused'> {
    if (!this.enabled || !isCleanUrl(url) || !namesAlbum(url, album)) return 'refused';
    const recent = (t: number): boolean => this.now() - t < HOUR_MS;
    this.knownTimes = this.knownTimes.filter(recent);
    if (this.sentTimes.filter(recent).length + this.knownTimes.length >= this.maxPerHour) return 'busy';
    if (!(await this.enoughCredits(album, WEEKLY_RC_FLOOR_PERCENT, true))) return 'low-credits';
    // Read after the wait for the credits: the listener can have sent this album meanwhile.
    const last = this.lastSent.get(album.uuid);
    if (last !== undefined && this.now() - last < this.perAlbumMs) return 'recent';
    return (await this.post(album, url, this.knownTimes)) ? 'sent' : 'refused';
  }

  /** The GET to hivepinger. True (and remembered in `times`) when it took the podping. */
  private async post(album: WavlakeAlbum, url: string, times: number[]): Promise<boolean> {
    const query = new URLSearchParams({ url, reason: 'update', medium: 'music', detailed_response: 'true' });
    let status: number | string;
    let ok = false;
    try {
      const res = await this.fetchImpl(`${this.hivepingerUrl}/?${query.toString()}`, {
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      status = res.status;
      try {
        await res.body?.cancel();
      } catch {
        // The body is not needed.
      }
      if (res.ok) {
        const at = this.now();
        this.lastSent.delete(album.uuid);
        this.lastSent.set(album.uuid, at);
        if (this.lastSent.size > CACHE_MAX) this.lastSent.delete(this.lastSent.keys().next().value as string);
        times.push(at);
        ok = true;
      }
    } catch (err) {
      status = `error ${logText(err)}`;
    }
    this.log(`[wavlake] ${album.uuid} podping ${status} ${url}`);
    return ok;
  }

  /**
   * False (logged) when the signing account is below `floor` % of its Resource Credits. When they
   * cannot be read: true, but false with `strict`.
   */
  private async enoughCredits(album: WavlakeAlbum, floor: number, strict = false): Promise<boolean> {
    if (!this.rcPercent) return !strict;
    let pct: number | null;
    try {
      pct = await this.rcPercent();
    } catch (err) {
      this.log(`[wavlake] Resource Credits read failed (${logText(err)}); ${strict ? 'no podping' : 'podping anyway'}`);
      return !strict;
    }
    if (pct === null || !Number.isFinite(pct)) return !strict;
    if (pct >= floor) return true;
    this.log(`[wavlake] ${album.uuid}: Resource Credits at ${pct.toFixed(1)} % (floor ${floor} %); no podping`);
    return false;
  }

  /** The URL that Podcast Index holds for this album, or null (logged). Cached. */
  private async piUrl(album: WavlakeAlbum): Promise<string | null> {
    const cached = this.lookups.get(album.uuid);
    if (cached && this.now() - cached.at < (cached.url ? FOUND_TTL_MS : MISS_TTL_MS)) {
      if (!cached.url) this.log(`[wavlake] ${album.uuid}: not in Podcast Index (cached); no podping`);
      return cached.url;
    }
    const asks: string[] = [];
    if (album.podcastGuid) asks.push(`/podcasts/byguid?guid=${encodeURIComponent(album.podcastGuid)}`);
    for (const u of candidateUrls(album)) asks.push(`/podcasts/byfeedurl?url=${encodeURIComponent(u)}`);
    for (const path of asks) {
      const r = await this.piRequest(path);
      if (r.kind === 'error') {
        this.log(`[wavlake] ${album.uuid}: Podcast Index lookup failed (${r.why}); no podping`);
        return null;
      }
      if (r.kind === 'found') {
        if (!isCleanUrl(r.url)) {
          this.log(`[wavlake] ${album.uuid}: Podcast Index gave a URL that is not plain (${logText(r.url, 160)}); ignored`);
          continue;
        }
        if (namesAlbum(r.url, album)) {
          this.remember(album.uuid, r.url);
          return r.url;
        }
        this.log(`[wavlake] ${album.uuid}: Podcast Index gave another feed's URL (${logText(r.url, 160)}); ignored`);
      }
    }
    this.remember(album.uuid, null);
    this.log(`[wavlake] ${album.uuid}: not in Podcast Index; no podping`);
    return null;
  }

  private remember(uuid: string, url: string | null): void {
    this.lookups.delete(uuid);
    this.lookups.set(uuid, { url, at: this.now() });
    if (this.lookups.size > CACHE_MAX) this.lookups.delete(this.lookups.keys().next().value as string);
  }

  /** One Podcast Index request, paced (piGapMs) and tried again after a 429 (Retry-After). */
  private async piRequest(path: string): Promise<Exclude<Lookup, { kind: 'busy' }>> {
    for (let attempt = 1; ; attempt++) {
      const wait = this.lastPiAt + this.piGapMs - this.now();
      if (wait > 0) await this.sleep(wait);
      this.lastPiAt = this.now();
      const r = await this.piLookup(path);
      if (r.kind !== 'busy') return r;
      if (attempt >= PI_TRIES) return { kind: 'error', why: `HTTP 429 ${PI_TRIES} times` };
      this.log(`[wavlake] Podcast Index answered 429; waiting ${Math.round(r.waitMs / 1000)}s`);
      await this.sleep(r.waitMs);
    }
  }

  private async piLookup(path: string): Promise<Lookup> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${PI_API_BASE}${path}`, {
        headers: piAuthHeaders(this.piKey, this.piSecret, this.now() / 1000),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch (err) {
      return { kind: 'error', why: logText(err) };
    }
    // Podcast Index answers "no such feed" with 400 for a feed URL and 200 + feed [] for a guid.
    if (res.status === 400 || res.status === 404) {
      await res.body?.cancel().catch(() => undefined);
      return { kind: 'miss' };
    }
    if (res.status === 429) {
      await res.body?.cancel().catch(() => undefined);
      const after = Number(res.headers.get('retry-after'));
      const sec = Number.isFinite(after) && after > 0 ? Math.min(600, Math.max(1, after)) : 60;
      return { kind: 'busy', waitMs: sec * 1000 };
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return { kind: 'error', why: res.status === 401 || res.status === 403 ? `refused, HTTP ${res.status}` : `HTTP ${res.status}` };
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      return { kind: 'error', why: 'answer is not JSON' };
    }
    const feed = (body as { feed?: unknown } | null)?.feed;
    const url = feed && typeof feed === 'object' && !Array.isArray(feed) ? (feed as { url?: unknown }).url : undefined;
    return typeof url === 'string' && url.length > 0 ? { kind: 'found', url } : { kind: 'miss' };
  }
}
