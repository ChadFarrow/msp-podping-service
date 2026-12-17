/**
 * Makes stablekraft-app read a changed Wavlake album again: one album at a time.
 *
 * For each album: `GET /api/feeds/exists?url=<naddr URL>` first, as the podping
 * path does (stablekraft's lookup ladder finds the row under any older Wavlake
 * URL by its UUID). Untracked: skip, never import. Tracked: `POST
 * /api/feeds/refresh-by-url` with the same URL; the refresh reads the row's own
 * stored URL, so nothing from the relay event is stored.
 *
 * refresh-by-url allows 30 requests a minute per IP, and the podping path shares
 * that budget (same container, same IP). Wavlake moves albums in bursts (72 events
 * in 6 s on 2026-12-14), so refreshes go out at most one per `gapMs` (default 6 s,
 * 10 a minute), and a 429 pauses the whole queue for its Retry-After. A 202 means
 * stablekraft refreshed the feed in its last 5 minutes and queued one more: done.
 *
 * Never throws: every error is logged, and the album is skipped.
 */
import type { WavlakeAlbum } from './wavlake-album.js';
import { parseExistsBody } from './refresh-target.js';
import { logText } from './log-text.js';
import { USER_AGENT } from './user-agent.js';

export interface RefresherOptions {
  /** stablekraft-app, e.g. https://stablekraft.app (no trailing slash). */
  baseUrl: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (message: string) => void;
  /** Least time between two refresh POSTs. Default 6000 ms. */
  gapMs?: number;
  /** Most albums that wait. Default 5000 (Wavlake has about 3,400 album rows in stablekraft). */
  maxQueue?: number;
}

const FETCH_TIMEOUT_MS = 15_000;
const RETRY_DELAYS_MS = [2000, 8000];
const MAX_429_WAITS = 3;
const DEFAULT_RETRY_AFTER_S = 60;
const MAX_RETRY_AFTER_S = 600;

function retryAfterMs(res: Response): number {
  const raw = res.headers.get('retry-after');
  const s = raw !== null && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : DEFAULT_RETRY_AFTER_S;
  return Math.min(MAX_RETRY_AFTER_S, Math.max(1, s)) * 1000;
}

async function discard(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // The body is not needed.
  }
}

export class StablekraftRefresher {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private readonly gapMs: number;
  private readonly maxQueue: number;

  /** Waiting albums by uuid, in arrival order; a newer event replaces the waiting one. */
  private readonly queue = new Map<string, WavlakeAlbum>();
  private draining: Promise<void> | null = null;
  private lastPostAt = -Infinity;

  constructor(opts: RefresherOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/$/, '');
    this.fetchImpl = opts.fetch ?? fetch;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? ((m) => console.log(m));
    this.gapMs = opts.gapMs ?? 6000;
    this.maxQueue = opts.maxQueue ?? 5000;
  }

  enqueue(album: WavlakeAlbum): void {
    if (!this.queue.has(album.uuid) && this.queue.size >= this.maxQueue) {
      this.log(`[wavlake] ${album.uuid}: refresh queue full (${this.maxQueue}); skip`);
      return;
    }
    this.queue.set(album.uuid, album);
    if (!this.draining) {
      this.draining = this.drain()
        .catch((err) => this.log(`[wavlake] refresh queue error: ${logText(err)}`))
        .finally(() => {
          this.draining = null;
        });
    }
  }

  /** Resolves when the queue is empty (for tests). */
  async idle(): Promise<void> {
    while (this.draining) await this.draining;
  }

  private async drain(): Promise<void> {
    for (;;) {
      const next = this.queue.entries().next();
      if (next.done) return;
      const [uuid, album] = next.value;
      this.queue.delete(uuid);
      try {
        await this.process(album);
      } catch (err) {
        this.log(`[wavlake] ${uuid}: refresh error: ${logText(err)}`);
      }
    }
  }

  private request(path: string, init: RequestInit = {}): Promise<Response> {
    return this.fetchImpl(`${this.baseUrl}${path}`, {
      ...init,
      headers: { 'User-Agent': USER_AGENT, ...(init.headers as Record<string, string> | undefined) },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  }

  private async exists(album: WavlakeAlbum): Promise<boolean | null> {
    let last = '';
    for (const delay of [0, ...RETRY_DELAYS_MS]) {
      if (delay > 0) await this.sleep(delay);
      try {
        const res = await this.request(`/api/feeds/exists?url=${encodeURIComponent(album.feedUrl)}`);
        if (res.ok) return parseExistsBody(await res.json()).exists;
        await discard(res);
        last = `HTTP ${res.status}`;
        if (res.status < 500) break;
      } catch (err) {
        last = logText(err);
      }
    }
    this.log(`[wavlake] ${album.uuid}: exists check failed (${last}); skip`);
    return null;
  }

  private async process(album: WavlakeAlbum): Promise<void> {
    const tracked = await this.exists(album);
    if (tracked === null) return;
    if (!tracked) {
      this.log(`[wavlake] ${album.uuid}: not in stablekraft; skip`);
      return;
    }
    const wait = this.lastPostAt + this.gapMs - this.now();
    if (wait > 0) await this.sleep(wait);

    let waits429 = 0;
    let retries = 0;
    for (;;) {
      this.lastPostAt = this.now();
      let res: Response | null = null;
      let error = '';
      try {
        res = await this.request('/api/feeds/refresh-by-url', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ originalUrl: album.feedUrl }),
        });
      } catch (err) {
        error = logText(err);
      }
      if (res && res.status === 429) {
        await discard(res);
        if (waits429 >= MAX_429_WAITS) {
          this.log(`[wavlake] ${album.uuid}: refresh 429 ${waits429 + 1} times; giving up`);
          return;
        }
        waits429++;
        const ms = retryAfterMs(res);
        this.log(`[wavlake] ${album.uuid}: refresh 429; queue paused ${ms / 1000}s`);
        await this.sleep(ms);
        continue;
      }
      if (!res || res.status >= 500) {
        if (res) await discard(res);
        if (retries >= RETRY_DELAYS_MS.length) {
          this.log(`[wavlake] ${album.uuid}: refresh failed (${res ? `HTTP ${res.status}` : error}); giving up`);
          return;
        }
        await this.sleep(RETRY_DELAYS_MS[retries++]);
        continue;
      }
      await discard(res);
      this.log(`[wavlake] ${album.uuid} refresh ${res.status} ${album.feedUrl}`);
      return;
    }
  }
}
