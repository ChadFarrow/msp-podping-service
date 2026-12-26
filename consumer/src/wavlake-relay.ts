/**
 * A read-only subscription to Wavlake's Nostr relay for album releases.
 *
 * Wavlake sends no podpings, but it publishes every release (and every edit of
 * one) as an addressable kind 34139 event with ["t","album"] on its own relay; a
 * new event means the album's feed changed. This client holds one subscription
 * open and hands each verified album to `onAlbum` (see wavlake-album.ts for the
 * filter and why there is no pubkey to pin: each album carries its artist's key).
 *
 * Rules, each one tested in wavlake-relay.test.ts:
 * - Read only. It sends REQ and CLOSE frames, nothing else: never EVENT, and no
 *   answer to AUTH. The consumer has no Nostr key.
 * - Never take the process down. The consumer shares its container with the
 *   pusher, and entrypoint.sh's `wait -n` restarts the whole container when any
 *   child exits. So every socket callback and timer is wrapped: an error is
 *   logged, and the worst outcome is a reconnect.
 * - Catch up after a gap. `since` starts `bootRewindSec` back (the consumer keeps
 *   no state on disk), and moves forward only on proof: the EOSE that ends a full
 *   catch-up, a heartbeat's EOSE, or a verified live event. A reconnect asks from
 *   900 s before that point (the relay accepts a created_at up to 900 s old, its
 *   NIP-11 created_at_lower_limit), capped at 24 h back; replays are dropped by
 *   event id. The relay returns at most 100 stored events per REQ (NIP-11
 *   max_limit), so a full page is followed by older pages with `until`.
 * - Notice a dead link. No open in 30 s, no EOSE 60 s after a REQ, or no answer
 *   to the 5-minute heartbeat (a REQ for an id that cannot exist) closes the
 *   socket. Albums are rare, so silence alone proves nothing.
 * - One log line per connect and per reconnect, so a dead relay shows in the logs.
 */
import { albumFromEvent, WAVLAKE_ALBUM_KIND, type WavlakeAlbum } from './wavlake-album.js';
import { logText } from './log-text.js';
import { USER_AGENT } from './user-agent.js';

/** The trust anchor: Wavlake's own relay over TLS. Pinned here on purpose, not an env var. */
export const WAVLAKE_RELAY_URL = 'wss://relay.wavlake.com';

/** The part of a WHATWG WebSocket that this client uses; tests pass a fake. */
export interface RelaySocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}

export interface RelayClientOptions {
  /** Called once per new album version. An error thrown here is logged, nothing more. */
  onAlbum(album: WavlakeAlbum): void;
  connect?: (url: string) => RelaySocket;
  /** Milliseconds since the epoch. */
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  log?: (message: string) => void;
  random?: () => number;
  /** How far back the first REQ after a start reaches. Default 3600 s. */
  bootRewindSec?: number;
}

type Filter = Record<string, unknown>;
/** The only frames this client can send. */
type Frame = ['REQ', string, Filter] | ['CLOSE', string];

const MAIN_SUB = 'wl-albums';
const PAGE_SUB = 'wl-page';
const HEARTBEAT_SUB = 'wl-heartbeat';
const PAGE_LIMIT = 100;
const MAX_PAGES = 50;
const OVERLAP_SEC = 900;
/** The relay takes a created_at at most 900 s ahead (NIP-11 created_at_upper_limit); a later one is a fault. */
const FUTURE_MAX_SEC = 900;
const MAX_CATCH_UP_SEC = 24 * 60 * 60;
const OPEN_TIMEOUT_MS = 30_000;
const EOSE_TIMEOUT_MS = 60_000;
const HEARTBEAT_EVERY_MS = 5 * 60_000;
const HEARTBEAT_TIMEOUT_MS = 60_000;
const BACKOFF_MIN_MS = 1000;
const BACKOFF_MAX_MS = 5 * 60_000;
export const MAX_MESSAGE_CHARS = 256 * 1024;
const SEEN_IDS_MAX = 5000;
/** The newest created_at per address (pubkey + d). */
const LATEST_BY_ADDRESS_MAX = 20_000;
const NO_SUCH_ID = '0'.repeat(64);

const ALBUM_FILTER = { kinds: [WAVLAKE_ALBUM_KIND], '#t': ['album'] };

export function defaultConnect(url: string): RelaySocket {
  // Node 24's WebSocket (undici) takes request headers, so the upgrade carries USER_AGENT.
  const Ctor = (globalThis as unknown as { WebSocket: new (url: string, init: unknown) => RelaySocket }).WebSocket;
  return new Ctor(url, { headers: { 'User-Agent': USER_AGENT } });
}

function iso(sec: number): string {
  return new Date(sec * 1000).toISOString().replace('.000Z', 'Z');
}

function short(id: unknown): string {
  return typeof id === 'string' && /^[0-9a-f]{8}/.test(id) ? id.slice(0, 8) : '?';
}

/** Set with insertion order: the oldest entry goes when it is full. */
function remember<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

export class WavlakeRelayClient {
  private readonly onAlbum: (album: WavlakeAlbum) => void;
  private readonly connectSocket: (url: string) => RelaySocket;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (timer: unknown) => void;
  private readonly log: (message: string) => void;
  private readonly random: () => number;
  private readonly bootRewindSec: number;

  private socket: RelaySocket | null = null;
  /** Bumped on every connect and failure: callbacks of an older socket do nothing. */
  private generation = 0;
  private stopped = true;
  private attempt = 0;
  /** The since of the next main REQ, in seconds: everything before it is confirmed read. */
  private cursor = 0;

  private phase: 'idle' | 'opening' | 'backfill' | 'live' = 'idle';
  private reqSentAtSec = 0;
  private reqSince = 0;
  private storedCount = 0;
  private pageCount = 0;
  private pageUntil = 0;
  private pages = 0;
  private oldestSeen: number | null = null;
  private heartbeatSentAtSec = 0;

  private openTimer: unknown = null;
  private eoseTimer: unknown = null;
  private heartbeatTimer: unknown = null;
  private heartbeatDeadline: unknown = null;
  private reconnectTimer: unknown = null;

  private readonly seenIds = new Map<string, true>();
  private readonly latestByAddress = new Map<string, number>();

  constructor(opts: RelayClientOptions) {
    this.onAlbum = opts.onAlbum;
    this.connectSocket = opts.connect ?? defaultConnect;
    this.now = opts.now ?? Date.now;
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
    this.log = opts.log ?? ((m) => console.log(m));
    this.random = opts.random ?? Math.random;
    this.bootRewindSec = Math.max(0, opts.bootRewindSec ?? 3600);
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.cursor = this.nowSec() - this.bootRewindSec;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.generation++;
    this.clearAllTimers();
    this.closeSocket();
    this.phase = 'idle';
  }

  private nowSec(): number {
    return Math.floor(this.now() / 1000);
  }

  private sinceForNextReq(): number {
    const now = this.nowSec();
    return Math.min(now, Math.max(this.cursor, now - MAX_CATCH_UP_SEC));
  }

  private advanceCursor(toSec: number): void {
    const capped = Math.min(toSec, this.nowSec());
    if (capped > this.cursor) this.cursor = capped;
  }

  /** Wrap a callback of the socket of `gen`: stale callbacks do nothing, and no error escapes. */
  private guard<A>(gen: number, what: string, fn: (arg: A) => void): (arg: A) => void {
    return (arg: A) => {
      if (this.stopped || gen !== this.generation) return;
      try {
        fn(arg);
      } catch (err) {
        this.log(`[wavlake] error in ${what}: ${logText(err)}`);
      }
    };
  }

  private connect(): void {
    if (this.stopped) return;
    this.clearAllTimers();
    const gen = ++this.generation;
    this.phase = 'opening';
    this.log(
      `[wavlake] connecting to ${WAVLAKE_RELAY_URL} (attempt ${this.attempt + 1}, since ${iso(this.sinceForNextReq())})`
    );
    let socket: RelaySocket;
    try {
      socket = this.connectSocket(WAVLAKE_RELAY_URL);
    } catch (err) {
      this.socket = null;
      this.fail(gen, `connect failed: ${logText(err)}`);
      return;
    }
    this.socket = socket;
    socket.onopen = this.guard(gen, 'open', () => this.onOpen(gen));
    socket.onmessage = this.guard(gen, 'message', (ev: { data: unknown }) => this.onMessage(gen, ev?.data));
    socket.onclose = this.guard(gen, 'close', (ev: { code?: number }) =>
      this.fail(gen, `closed (code ${typeof ev?.code === 'number' ? ev.code : '?'})`)
    );
    socket.onerror = this.guard(gen, 'error', () => this.fail(gen, 'socket error'));
    this.openTimer = this.setTimer(this.guard<void>(gen, 'open timer', () => this.fail(gen, 'open timeout (30s)')), OPEN_TIMEOUT_MS);
  }

  /** Give up on the socket of `gen`, and schedule the next connect with backoff. */
  private fail(gen: number, why: string): void {
    if (this.stopped || gen !== this.generation) return;
    this.generation++;
    this.clearAllTimers();
    this.closeSocket();
    this.phase = 'idle';
    this.attempt++;
    const base = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** Math.min(this.attempt - 1, 20));
    const delay = Math.round(base / 2 + (this.random() * base) / 2);
    this.log(`[wavlake] relay ${why}; reconnect #${this.attempt} in ${Math.ceil(delay / 1000)}s`);
    const next = this.generation;
    this.reconnectTimer = this.setTimer(() => {
      if (this.stopped || next !== this.generation) return;
      try {
        this.connect();
      } catch (err) {
        this.log(`[wavlake] error in connect: ${logText(err)}`);
      }
    }, delay);
  }

  private closeSocket(): void {
    const s = this.socket;
    this.socket = null;
    if (!s) return;
    s.onopen = s.onmessage = s.onclose = s.onerror = null;
    try {
      s.close();
    } catch {
      // Closing a socket that is already gone: nothing to do.
    }
  }

  private clearAllTimers(): void {
    for (const t of [this.openTimer, this.eoseTimer, this.heartbeatTimer, this.heartbeatDeadline, this.reconnectTimer]) {
      if (t !== null) this.clearTimer(t);
    }
    this.openTimer = this.eoseTimer = this.heartbeatTimer = this.heartbeatDeadline = this.reconnectTimer = null;
  }

  /** False when the frame did not go out (the link is then failed and a reconnect planned). */
  private send(gen: number, frame: Frame): boolean {
    if (!this.socket) return false;
    try {
      this.socket.send(JSON.stringify(frame));
      return true;
    } catch (err) {
      this.fail(gen, `send failed: ${logText(err)}`);
      return false;
    }
  }

  private armEoseTimer(gen: number): void {
    if (this.eoseTimer !== null) this.clearTimer(this.eoseTimer);
    this.eoseTimer = this.setTimer(this.guard<void>(gen, 'EOSE timer', () => this.fail(gen, 'sent no EOSE in 60s')), EOSE_TIMEOUT_MS);
  }

  private onOpen(gen: number): void {
    if (this.openTimer !== null) this.clearTimer(this.openTimer);
    this.openTimer = null;
    this.phase = 'backfill';
    this.reqSince = this.sinceForNextReq();
    this.reqSentAtSec = this.nowSec();
    this.storedCount = 0;
    this.oldestSeen = null;
    this.pages = 0;
    if (!this.send(gen, ['REQ', MAIN_SUB, { ...ALBUM_FILTER, since: this.reqSince, limit: PAGE_LIMIT }])) return;
    this.armEoseTimer(gen);
    this.log(`[wavlake] connected; reading album events since ${iso(this.reqSince)}`);
  }

  private onMessage(gen: number, data: unknown): void {
    if (typeof data !== 'string') return;
    if (data.length > MAX_MESSAGE_CHARS) {
      this.log(`[wavlake] drop message: ${data.length} characters`);
      return;
    }
    let msg: unknown;
    try {
      msg = JSON.parse(data);
    } catch {
      this.log('[wavlake] drop message: not JSON');
      return;
    }
    if (!Array.isArray(msg) || typeof msg[0] !== 'string') return;
    const [type, sub] = msg as [string, unknown];
    switch (type) {
      case 'EVENT':
        if (sub === MAIN_SUB || sub === PAGE_SUB) this.onEvent(sub, msg[2]);
        return;
      case 'EOSE':
        if (sub === MAIN_SUB && this.phase === 'backfill' && this.pages === 0) this.onMainEose(gen);
        else if (sub === PAGE_SUB && this.phase === 'backfill' && this.pages > 0) this.onPageEose(gen);
        else if (sub === HEARTBEAT_SUB) this.onHeartbeatEose(gen);
        return;
      case 'CLOSED':
        if (sub === MAIN_SUB || sub === PAGE_SUB || sub === HEARTBEAT_SUB) {
          this.fail(gen, `closed subscription ${sub}: ${logText(msg[2])}`);
        }
        return;
      case 'NOTICE':
        this.log(`[wavlake] relay notice: ${logText(msg[1])}`);
        return;
      case 'AUTH':
        // Read-only: the consumer has no key and never answers AUTH.
        this.log('[wavlake] relay asked for AUTH; ignored (read-only)');
        return;
      default:
        return;
    }
  }

  private onEvent(sub: string, raw: unknown): void {
    if (this.phase === 'backfill') {
      // Count what the relay returned, valid or not: a full page means there may be more.
      const createdAt = (raw as { created_at?: unknown } | null)?.created_at;
      const counted = sub === MAIN_SUB && this.pages === 0 ? ++this.storedCount : sub === PAGE_SUB ? ++this.pageCount : 0;
      if (counted && typeof createdAt === 'number' && Number.isSafeInteger(createdAt)) {
        if (this.oldestSeen === null || createdAt < this.oldestSeen) this.oldestSeen = createdAt;
      }
    }
    const verdict = albumFromEvent(raw);
    if (!verdict.ok) {
      this.log(`[wavlake] drop event ${short((raw as { id?: unknown } | null)?.id)}: ${verdict.reason}`);
      return;
    }
    const album = verdict.album;
    // A version from the far future would hide every real one that follows: drop it.
    if (album.createdAt > this.nowSec() + FUTURE_MAX_SEC) {
      this.log(`[wavlake] drop event ${album.eventId.slice(0, 8)}: created_at ${iso(album.createdAt)} is in the future`);
      return;
    }
    // Only a verified event enters the dedup sets, so a forged copy cannot shadow it.
    if (this.seenIds.has(album.eventId)) return;
    remember(this.seenIds, album.eventId, true, SEEN_IDS_MAX);
    // An address is kind + pubkey + d (NIP-01): one key cannot hide another key's versions.
    const address = `${album.pubkey}:${album.uuid}`;
    const known = this.latestByAddress.get(address);
    if (known !== undefined && album.createdAt <= known) {
      this.log(`[wavlake] ${album.uuid}: older or same version (${iso(album.createdAt)}); skip`);
      return;
    }
    remember(this.latestByAddress, address, album.createdAt, LATEST_BY_ADDRESS_MAX);
    if (this.phase === 'live' && sub === MAIN_SUB) this.advanceCursor(Math.min(album.createdAt, this.nowSec()) - OVERLAP_SEC);
    this.log(
      `[wavlake] album ${album.uuid} ${JSON.stringify(logText(album.title, 80))} by ${album.pubkey.slice(0, 8)}` +
        ` created ${iso(album.createdAt)} (event ${album.eventId.slice(0, 8)})`
    );
    try {
      this.onAlbum(album);
    } catch (err) {
      this.log(`[wavlake] ${album.uuid}: error after the event: ${logText(err)}`);
    }
  }

  private onMainEose(gen: number): void {
    this.attempt = 0;
    if (this.storedCount >= PAGE_LIMIT && this.oldestSeen !== null && this.oldestSeen > this.reqSince) {
      this.requestPage(gen, this.oldestSeen);
      return;
    }
    this.backfillDone(gen);
  }

  private requestPage(gen: number, until: number): void {
    this.pages++;
    this.pageCount = 0;
    this.pageUntil = until;
    this.oldestSeen = null;
    this.send(gen, ['REQ', PAGE_SUB, { ...ALBUM_FILTER, since: this.reqSince, until, limit: PAGE_LIMIT }]);
    this.armEoseTimer(gen);
  }

  private onPageEose(gen: number): void {
    this.send(gen, ['CLOSE', PAGE_SUB]);
    if (this.pageCount < PAGE_LIMIT || this.oldestSeen === null) {
      this.backfillDone(gen);
      return;
    }
    if (this.pages >= MAX_PAGES) {
      this.log(`[wavlake] catch-up stopped after ${MAX_PAGES} pages; events before ${iso(this.pageUntil)} not read`);
      this.backfillDone(gen);
      return;
    }
    // `until` is inclusive: a page that did not get older means 100+ events in one second.
    let until = this.oldestSeen;
    if (until >= this.pageUntil) {
      until = this.pageUntil - 1;
      this.log(`[wavlake] over ${PAGE_LIMIT} events at ${iso(this.pageUntil)}; some may be skipped`);
    }
    if (until < this.reqSince) {
      this.backfillDone(gen);
      return;
    }
    this.requestPage(gen, until);
  }

  private backfillDone(gen: number): void {
    if (this.eoseTimer !== null) this.clearTimer(this.eoseTimer);
    this.eoseTimer = null;
    this.phase = 'live';
    // Everything written before the main REQ has now been read.
    this.advanceCursor(this.reqSentAtSec - OVERLAP_SEC);
    this.log(`[wavlake] caught up (${this.storedCount} stored, ${this.pages} extra page(s)); live`);
    this.scheduleHeartbeat(gen);
  }

  private scheduleHeartbeat(gen: number): void {
    if (this.heartbeatTimer !== null) this.clearTimer(this.heartbeatTimer);
    this.heartbeatTimer = this.setTimer(
      this.guard<void>(gen, 'heartbeat', () => {
        this.heartbeatTimer = null;
        this.heartbeatSentAtSec = this.nowSec();
        this.send(gen, ['REQ', HEARTBEAT_SUB, { ids: [NO_SUCH_ID], limit: 1 }]);
        this.heartbeatDeadline = this.setTimer(
          this.guard<void>(gen, 'heartbeat timer', () => this.fail(gen, 'gave no answer to a heartbeat in 60s')),
          HEARTBEAT_TIMEOUT_MS
        );
      }),
      HEARTBEAT_EVERY_MS
    );
  }

  private onHeartbeatEose(gen: number): void {
    if (this.heartbeatDeadline === null) return;
    this.clearTimer(this.heartbeatDeadline);
    this.heartbeatDeadline = null;
    this.send(gen, ['CLOSE', HEARTBEAT_SUB]);
    this.advanceCursor(this.heartbeatSentAtSec - OVERLAP_SEC);
    this.scheduleHeartbeat(gen);
  }
}
