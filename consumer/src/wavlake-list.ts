/**
 * Every album on Wavlake's relay, once: the list for the weekly check (wavlake-weekly.ts).
 *
 * The relay is the cheapest complete list. An album gets its kind 34139 event when its artist
 * moves to the new Wavlake, and only the newest version of each is kept: 1,026 albums in 11
 * requests on 2026-12-26, with the podcast:guid of every one of the 757 moved feeds that the
 * nightly feed check of the Mac mini knew. An album that moves later is in the next list.
 *
 * Its own short connection, apart from the live subscription (wavlake-relay.ts). Read only:
 * REQ frames. Any doubt (a closed or silent link, more than MAX_PAGES) rejects: half a list
 * must not look like all of it.
 */
import { WAVLAKE_ALBUM_KIND, albumFromEvent, type WavlakeAlbum } from './wavlake-album.js';
import { MAX_MESSAGE_CHARS, WAVLAKE_RELAY_URL, defaultConnect, type RelaySocket } from './wavlake-relay.js';
import { logText } from './log-text.js';

const PAGE = 100;
const MAX_PAGES = 200;
const SILENCE_MS = 60_000;
const TOTAL_MS = 15 * 60_000;

export interface ListOptions {
  connect?: (url: string) => RelaySocket;
  silenceMs?: number;
  totalMs?: number;
}

export function listAlbums(opts: ListOptions = {}): Promise<WavlakeAlbum[]> {
  return new Promise((resolve, reject) => {
    const socket = (opts.connect ?? defaultConnect)(WAVLAKE_RELAY_URL);
    const latest = new Map<string, WavlakeAlbum>();
    let timer: NodeJS.Timeout | undefined;
    let done = false;
    const total = setTimeout(() => end(new Error('the list takes too long')), opts.totalMs ?? TOTAL_MS);
    let pages = 0;
    let count = 0;
    let oldest = Infinity;
    let until: number | undefined;

    const end = (err: Error | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(total);
      socket.onopen = socket.onmessage = socket.onclose = null;
      // An 'error' event with no handler is only ignored by this kind of socket.
      socket.onerror = null;
      try {
        socket.close();
      } catch {
        // Already closed.
      }
      if (err) reject(err);
      else resolve([...latest.values()]);
    };
    const alive = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => end(new Error('the relay is silent')), opts.silenceMs ?? SILENCE_MS);
    };
    const ask = (): void => {
      if (++pages > MAX_PAGES) return end(new Error(`more than ${MAX_PAGES} pages`));
      count = 0;
      oldest = Infinity;
      const filter = { kinds: [WAVLAKE_ALBUM_KIND], '#t': ['album'], limit: PAGE, ...(until === undefined ? {} : { until }) };
      socket.send(JSON.stringify(['REQ', `wl-list-${pages}`, filter]));
      alive();
    };
    const onFrame = (data: unknown): void => {
      const text = String(data);
      if (text.length > MAX_MESSAGE_CHARS) throw new Error('a message is too large');
      const msg: unknown = JSON.parse(text);
      if (!Array.isArray(msg) || msg[1] !== `wl-list-${pages}`) return;
      if (msg[0] === 'CLOSED') return end(new Error(`the relay closed the request: ${logText(msg[2])}`));
      if (msg[0] === 'EVENT') {
        alive();
        count++;
        const at = (msg[2] as { created_at?: unknown } | null)?.created_at;
        if (typeof at === 'number' && at < oldest) oldest = at;
        const verdict = albumFromEvent(msg[2]);
        if (!verdict.ok) return;
        const address = `${verdict.album.pubkey}:${verdict.album.uuid}`;
        const known = latest.get(address);
        if (!known || verdict.album.createdAt > known.createdAt) latest.set(address, verdict.album);
        return;
      }
      if (msg[0] !== 'EOSE') return;
      if (count < PAGE || oldest === Infinity) return end(null);
      socket.send(JSON.stringify(['CLOSE', `wl-list-${pages}`]));
      // `until` is inclusive: the events of its second come again, and the map drops them. A page
      // that got no older is 100 events in one second: then some of them cannot be read.
      if (until !== undefined && oldest >= until) return end(new Error('100 events in one second'));
      until = oldest;
      ask();
    };
    const guarded = (fn: () => void) => (): void => {
      try {
        if (!done) fn();
      } catch (err) {
        end(err instanceof Error ? err : new Error(logText(err)));
      }
    };
    socket.onopen = guarded(ask);
    socket.onmessage = (ev) => guarded(() => onFrame(ev.data))();
    socket.onclose = guarded(() => end(new Error('the relay closed the link')));
    socket.onerror = guarded(() => end(new Error('socket error')));
    alive();
  });
}
