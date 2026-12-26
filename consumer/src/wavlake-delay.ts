/**
 * Holds each changed Wavlake album until no cache can serve its old feed (Chad,
 * 2026-12-18: "wait 2 hours").
 *
 * Wavlake answers a feed URL with `cache-control: public, max-age=3600,
 * stale-while-revalidate=3600`: for up to two hours after a change, a reader can get
 * the old XML. The first five podpings in production went out one second after the
 * event; Podcast Index read all five feeds 19 s later, and three still had the old
 * keysend split. So the stablekraft refresh and the podping wait WAVLAKE_DELAY_SEC,
 * counted from the event's created_at (the moment the feed changed).
 *
 * - An edit during the wait replaces the waiting version, and the wait starts again:
 *   its own old copy can be cached for two hours too. So many edits are one action.
 * - The list is in memory only. After a restart the boot rewind (wavlake-config.ts),
 *   longer than the delay, reads the waiting albums from the relay again.
 * - Never throws: an error in `onDue` is a log line.
 */
import type { WavlakeAlbum } from './wavlake-album.js';
import { logText } from './log-text.js';

/** How long a cache may serve an old copy: max-age 3600 + stale-while-revalidate 3600. */
export const WAVLAKE_CACHE_SEC = 7200;
/** 2 h 5 min: the cache time and a margin. */
export const WAVLAKE_DELAY_SEC = WAVLAKE_CACHE_SEC + 300;

const MAX_PENDING = 5000;

export interface AlbumDelayOptions {
  onDue: (album: WavlakeAlbum) => void;
  /** Most albums that wait at once. Default 5000. */
  maxPending?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  log?: (message: string) => void;
}

export class AlbumDelay {
  private readonly onDue: (album: WavlakeAlbum) => void;
  private readonly maxPending: number;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (timer: unknown) => void;
  private readonly log: (message: string) => void;
  /** The timer of each waiting album, by address (pubkey + d), as in wavlake-relay.ts. */
  private readonly waiting = new Map<string, unknown>();

  constructor(opts: AlbumDelayOptions) {
    this.onDue = opts.onDue;
    this.maxPending = opts.maxPending ?? MAX_PENDING;
    this.now = opts.now ?? Date.now;
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer ?? ((timer) => clearTimeout(timer as NodeJS.Timeout));
    this.log = opts.log ?? ((m) => console.log(m));
  }

  /** The relay client hands over only newer versions of an address, so the last one wins. */
  add(album: WavlakeAlbum): void {
    const address = `${album.pubkey}:${album.uuid}`;
    const old = this.waiting.get(address);
    if (old === undefined && this.waiting.size >= this.maxPending) {
      this.log(`[wavlake] ${album.uuid}: waiting list full (${this.maxPending}); no refresh, no podping`);
      return;
    }
    if (old !== undefined) this.clearTimer(old);

    const dueMs = (album.createdAt + WAVLAKE_DELAY_SEC) * 1000;
    const waitMs = Math.max(0, dueMs - this.now());
    this.waiting.set(address, this.setTimer(() => this.fire(address, album), waitMs));
    if (waitMs > 0) {
      const due = new Date(dueMs).toISOString().replace('.000Z', 'Z');
      this.log(`[wavlake] ${album.uuid}: waits for Wavlake's cache until ${due}`);
    }
  }

  /** True while a version of this album waits here: its podping is still to come. */
  has(album: WavlakeAlbum): boolean {
    return this.waiting.has(`${album.pubkey}:${album.uuid}`);
  }

  private fire(address: string, album: WavlakeAlbum): void {
    this.waiting.delete(address);
    try {
      this.onDue(album);
    } catch (err) {
      this.log(`[wavlake] ${album.uuid}: error after the wait: ${logText(err)}`);
    }
  }
}
