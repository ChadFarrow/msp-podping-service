// Run: npm test (compiles, then node --test over dist)
import test from 'node:test';
import assert from 'node:assert/strict';
import { listAlbums } from './wavlake-list.js';
import type { RelaySocket } from './wavlake-relay.js';
import { GANGLIO, signEvent } from './nostr.test-helper.js';

const T0 = 1_797_000_000;
const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const event = (n: number, at: number, title = `Album ${n}`): unknown =>
  signEvent({ created_at: at, kind: 34139, content: '', tags: [['d', uuid(n)], ['t', 'album'], ['title', title]] });

/** A relay with these events: newest first, 100 at most per request, as the real one. */
function relay(events: unknown[], onReq?: (n: number, socket: RelaySocket) => boolean) {
  const frames: unknown[][] = [];
  let closed = false;
  const connect = (url: string): RelaySocket => {
    assert.equal(url, 'wss://relay.wavlake.com');
    const s: RelaySocket = {
      onopen: null, onmessage: null, onclose: null, onerror: null,
      close: () => void (closed = true),
      send: (data) => {
        const f = JSON.parse(data) as [string, string, { until?: number; limit: number }];
        frames.push(f);
        if (f[0] !== 'REQ' || onReq?.(frames.filter((x) => x[0] === 'REQ').length, s)) return;
        const at = (e: unknown): number => (e as { created_at: number }).created_at;
        const page = events.filter((e) => at(e) <= (f[2].until ?? Infinity)).sort((a, b) => at(b) - at(a)).slice(0, f[2].limit);
        queueMicrotask(() => {
          for (const e of page) s.onmessage?.({ data: JSON.stringify(['EVENT', f[1], e]) });
          s.onmessage?.({ data: JSON.stringify(['EOSE', f[1]]) });
        });
      },
    };
    queueMicrotask(() => s.onopen?.({}));
    return s;
  };
  return { connect, frames, isClosed: () => closed };
}

test('reads every page, and gives each album once, in its newest version', async () => {
  // Two events a second, so a page always ends inside a second that `until` asks for again.
  const events = Array.from({ length: 230 }, (_, i) => event(i, T0 - Math.floor(i / 2)));
  const r = relay([...events, event(5, T0 - 500, 'an older version'), GANGLIO]);
  const got = await listAlbums({ connect: r.connect });
  assert.equal(got.length, 231);
  assert.equal(got.find((a) => a.uuid === uuid(5))?.title, 'Album 5');
  assert.equal(got.find((a) => a.title === 'Ganglio')?.podcastGuid, '02b932db-2484-5761-915f-f53d17bd467f');
  assert.equal(r.frames.filter((f) => f[0] === 'REQ').length, 3);
  assert.ok(r.frames.every((f) => f[0] === 'REQ' || f[0] === 'CLOSE'), 'read only');
  assert.ok(r.isClosed());
});

test('a forged event is not an album', async () => {
  const forged = { ...(event(1, T0) as object), content: 'changed' };
  assert.deepEqual(await listAlbums({ connect: relay([forged]).connect }), []);
});

test('a list that did not come whole rejects', async () => {
  const many = Array.from({ length: 150 }, (_, i) => event(i, T0 - i));
  const second = (act: (s: RelaySocket) => void) => relay(many, (n, s) => n === 2 && (queueMicrotask(() => act(s)), true));
  const cases: [string, ReturnType<typeof relay>, RegExp][] = [
    ['link closed', second((s) => s.onclose?.({ code: 1006 })), /closed the link/],
    ['request closed', second((s) => s.onmessage?.({ data: JSON.stringify(['CLOSED', 'wl-list-2', 'rate-limited']) })), /rate-limited/],
    ['not JSON', second((s) => s.onmessage?.({ data: 'x' })), /JSON/],
    ['socket error', second((s) => s.onerror?.({})), /socket error/],
    ['silence', second(() => undefined), /silent/],
    ['too large', second((s) => s.onmessage?.({ data: `["${'x'.repeat(256 * 1024)}"]` })), /too large/],
    ['one second', relay(Array.from({ length: 150 }, (_, i) => event(i, T0))), /one second/],
  ];
  for (const [what, r, why] of cases) {
    await assert.rejects(listAlbums({ connect: r.connect, silenceMs: 50 }), why, what);
    assert.ok(r.isClosed(), what);
  }
  // Frames that never stop: the silence timer alone would wait for ever.
  const busy = second((s) => void (function more() { s.onmessage?.({ data: '["NOTICE"]' }); if (!busy.isClosed()) setTimeout(more, 5); })());
  await assert.rejects(listAlbums({ connect: busy.connect, totalMs: 100 }), /too long/);
});
