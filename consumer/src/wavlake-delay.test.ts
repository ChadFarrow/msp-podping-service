// Run: npm test (compiles, then node --test over dist)
import test from 'node:test';
import assert from 'node:assert/strict';
import { WAVLAKE_CACHE_SEC, WAVLAKE_DELAY_SEC, AlbumDelay } from './wavlake-delay.js';
import { wavlakeConfig } from './wavlake-config.js';
import type { WavlakeAlbum } from './wavlake-album.js';

const T0 = Date.UTC(2026, 11, 18, 12); // ms
const S0 = T0 / 1000;
const DELAY_MS = WAVLAKE_DELAY_SEC * 1000;

function album(n: number, createdAt: number, pubkey = 'a'.repeat(64)): WavlakeAlbum {
  return {
    uuid: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    pubkey,
    eventId: String(createdAt).padStart(64, '0'),
    createdAt,
    title: `Album ${n}`,
    feedUrl: `https://feeds.wavlake.com/v1/album/naddr1test${n}`,
    podcastGuid: null,
  };
}

function harness(onDue?: (a: WavlakeAlbum) => void, maxPending?: number) {
  let t = T0;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const due: { album: WavlakeAlbum; at: number }[] = [];
  const logs: string[] = [];
  const delay = new AlbumDelay({
    onDue: (a) => {
      due.push({ album: a, at: t });
      onDue?.(a);
    },
    maxPending,
    now: () => t,
    setTimer: (fn, ms) => {
      timers.set(nextId, { at: t + ms, fn });
      return nextId++;
    },
    clearTimer: (id) => void timers.delete(id as number),
    log: (m) => logs.push(m),
  });
  const advance = (ms: number): void => {
    const end = t + ms;
    for (;;) {
      const next = [...timers].filter(([, x]) => x.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      timers.delete(next[0]);
      t = Math.max(t, next[1].at);
      next[1].fn();
    }
    t = end;
  };
  return { delay, due, logs, timers, advance };
}

test('the delay is longer than the time a cache may serve the old Wavlake feed', () => {
  assert.equal(WAVLAKE_CACHE_SEC, 7200, 'max-age 3600 + stale-while-revalidate 3600');
  assert.equal(WAVLAKE_DELAY_SEC, 7500);
  assert.ok(WAVLAKE_DELAY_SEC > WAVLAKE_CACHE_SEC);
});

test('the default boot rewind covers the delay, so a restart loses no waiting album', () => {
  assert.ok(wavlakeConfig({}).rewindSec >= WAVLAKE_DELAY_SEC + 1800, 'the delay and 30 minutes of downtime');
});

test('a changed album is acted on once, 2 h 5 min after its event', () => {
  const h = harness();
  h.delay.add(album(1, S0));
  h.advance(DELAY_MS - 1);
  assert.equal(h.due.length, 0);
  h.advance(1);
  assert.equal(h.due.length, 1);
  h.advance(10 * DELAY_MS);
  assert.equal(h.due.length, 1);
});

test('the wait counts from the event, not from its arrival; an old event is due at once', () => {
  const h = harness();
  h.delay.add(album(1, S0 - 3600));
  h.delay.add(album(2, S0 - 86_400));
  h.advance(0);
  assert.deepEqual(h.due.map((d) => d.album.title), ['Album 2']);
  h.advance(DELAY_MS - 3_600_000);
  assert.deepEqual(h.due.map((d) => d.album.title), ['Album 2', 'Album 1']);
  assert.equal(h.due[1].at, T0 + DELAY_MS - 3_600_000);
});

test('edits during the wait become one action, with the newest version, 2 h 5 min after the last edit', () => {
  const h = harness();
  h.delay.add(album(1, S0));
  h.advance(60_000);
  h.delay.add(album(1, S0 + 60));
  h.advance(60_000);
  h.delay.add(album(1, S0 + 120));
  h.advance(3 * DELAY_MS);
  assert.equal(h.due.length, 1);
  assert.equal(h.due[0].album.createdAt, S0 + 120);
  assert.equal(h.due[0].at, T0 + 120_000 + DELAY_MS);
  assert.equal(h.timers.size, 0);
});

test('an edit after the action gets its own action', () => {
  const h = harness();
  h.delay.add(album(1, S0));
  h.advance(DELAY_MS);
  h.delay.add(album(1, S0 + WAVLAKE_DELAY_SEC));
  h.advance(DELAY_MS);
  assert.equal(h.due.length, 2);
});

test('the same d from another key does not replace the first key: both are acted on', () => {
  const h = harness();
  h.delay.add(album(1, S0));
  h.delay.add(album(1, S0 + 5, 'b'.repeat(64)));
  h.advance(2 * DELAY_MS);
  assert.equal(h.due.length, 2);
});

test('an error in the action is a log line and stops nothing', () => {
  const h = harness((a) => {
    if (a.title === 'Album 1') throw new Error('boom\nline');
  });
  h.delay.add(album(1, S0));
  h.delay.add(album(2, S0 + 1));
  h.advance(2 * DELAY_MS);
  assert.equal(h.due.length, 2);
  assert.ok(h.logs.some((l) => /boom/.test(l)));
  assert.ok(h.logs.every((l) => !l.includes('\n')));
});

test('a full waiting list drops the new album with a log line, but still takes a newer version', () => {
  const h = harness(undefined, 2);
  h.delay.add(album(1, S0));
  h.delay.add(album(2, S0));
  h.delay.add(album(3, S0));
  h.delay.add(album(2, S0 + 10));
  h.advance(2 * DELAY_MS);
  assert.deepEqual(h.due.map((d) => [d.album.title, d.album.createdAt]), [['Album 1', S0], ['Album 2', S0 + 10]]);
  assert.ok(h.logs.some((l) => /full/.test(l)));
});

test('each waiting album is one log line with the time of its action', () => {
  const h = harness();
  h.delay.add(album(1, S0));
  assert.ok(h.logs.some((l) => l.includes('2026-12-18T14:05:00Z')), JSON.stringify(h.logs));
});

test('has() is true only while a version of the album waits', () => {
  let fire = (): void => undefined;
  const delay = new AlbumDelay({ onDue: () => undefined, now: () => T0, setTimer: (fn) => void (fire = fn), clearTimer: () => undefined, log: () => undefined });
  const a = album(1, S0);
  assert.equal(delay.has(a), false);
  delay.add(a);
  assert.equal(delay.has(album(1, S0 - 500)), true);
  assert.equal(delay.has(album(2, S0)), false);
  fire();
  assert.equal(delay.has(a), false);
});
