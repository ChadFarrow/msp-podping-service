// Run: npm test (compiles, then node --test over dist)
import test from 'node:test';
import assert from 'node:assert/strict';
import { StablekraftRefresher } from './wavlake-refresher.js';
import type { WavlakeAlbum } from './wavlake-album.js';
import { GANGLIO_FEED_URL } from './nostr.test-helper.js';
import { USER_AGENT } from './user-agent.js';

const BASE = 'http://stablekraft.test';

function album(n: number, feedUrl = `https://feeds.wavlake.com/v1/album/naddr1test${n}`): WavlakeAlbum {
  return {
    uuid: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    pubkey: 'a'.repeat(64),
    eventId: String(n).padStart(64, '0'),
    createdAt: 1797508800,
    title: `Album ${n}`,
    feedUrl,
    podcastGuid: null,
  };
}

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: unknown;
  at: number;
}

type Reply = { status: number; body?: unknown; headers?: Record<string, string> } | Error;

function harness(routes: { exists: Reply[] | ((url: string) => Reply); refresh: Reply[] }, opts: { gapMs?: number; maxQueue?: number } = {}) {
  let t = 1_000_000;
  const calls: Call[] = [];
  const sleeps: number[] = [];
  const logs: string[] = [];
  const existsQueue = Array.isArray(routes.exists) ? [...routes.exists] : null;
  const refreshQueue = [...routes.refresh];
  const fakeFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    const call: Call = { method: init?.method ?? 'GET', url, headers, at: t };
    if (init?.body) call.body = JSON.parse(String(init.body));
    calls.push(call);
    let reply: Reply | undefined;
    if (url.startsWith(`${BASE}/api/feeds/exists?`)) {
      reply = existsQueue ? existsQueue.shift() : (routes.exists as (u: string) => Reply)(url);
    } else if (url === `${BASE}/api/feeds/refresh-by-url`) {
      reply = refreshQueue.shift();
    }
    if (!reply) throw new Error(`no scripted reply for ${url}`);
    if (reply instanceof Error) throw reply;
    return new Response(JSON.stringify(reply.body ?? {}), { status: reply.status, headers: reply.headers });
  };
  const r = new StablekraftRefresher({
    baseUrl: BASE,
    fetch: fakeFetch as typeof fetch,
    sleep: async (ms) => {
      sleeps.push(ms);
      t += ms;
    },
    now: () => t,
    log: (m) => logs.push(m),
    gapMs: opts.gapMs,
    maxQueue: opts.maxQueue,
  });
  const posts = (): Call[] => calls.filter((c) => c.method === 'POST');
  return { r, calls, sleeps, logs, posts };
}

const TRACKED = { status: 200, body: { exists: true } };
const UNTRACKED = { status: 200, body: { exists: false } };

test('an album that stablekraft does not track is never refreshed', async () => {
  const h = harness({ exists: [UNTRACKED], refresh: [] });
  h.r.enqueue(album(1));
  await h.r.idle();
  assert.equal(h.posts().length, 0);
  assert.ok(h.logs.some((l) => /not in stablekraft/.test(l)));
});

test('a tracked album asks exists for its naddr URL, then refreshes that URL, with the User-Agent', async () => {
  const h = harness({ exists: [TRACKED], refresh: [{ status: 200 }] });
  h.r.enqueue(album(1, GANGLIO_FEED_URL));
  await h.r.idle();
  assert.equal(h.calls[0].method, 'GET');
  assert.equal(h.calls[0].url, `${BASE}/api/feeds/exists?url=${encodeURIComponent(GANGLIO_FEED_URL)}`);
  assert.equal(h.calls[0].headers['user-agent'], USER_AGENT);
  const [post] = h.posts();
  assert.deepEqual(post.body, { originalUrl: GANGLIO_FEED_URL });
  assert.equal(post.headers['user-agent'], USER_AGENT);
  assert.equal(post.headers['content-type'], 'application/json');
  assert.ok(h.logs.some((l) => l.includes(`refresh 200 ${GANGLIO_FEED_URL}`)));
});

test('a 202 (already refreshed, one more queued in stablekraft) is done: no retry', async () => {
  const h = harness({ exists: [TRACKED], refresh: [{ status: 202, body: { queued: true } }] });
  h.r.enqueue(album(1));
  await h.r.idle();
  assert.equal(h.posts().length, 1);
  assert.ok(h.logs.some((l) => /refresh 202/.test(l)));
});

test('a 429 pauses for Retry-After and retries the same album', async () => {
  const h = harness({
    exists: [TRACKED],
    refresh: [{ status: 429, headers: { 'Retry-After': '30' } }, { status: 200 }],
  });
  h.r.enqueue(album(1));
  await h.r.idle();
  assert.equal(h.posts().length, 2);
  assert.ok(h.sleeps.includes(30_000), `sleeps ${h.sleeps.join(',')}`);
  assert.ok(h.posts()[1].at - h.posts()[0].at >= 30_000);
});

test('a 429 with no Retry-After waits 60 s; three 429s in a row give up with a log line', async () => {
  const h = harness({
    exists: [TRACKED],
    refresh: [{ status: 429 }, { status: 429 }, { status: 429 }, { status: 429 }],
  });
  h.r.enqueue(album(1));
  await h.r.idle();
  assert.equal(h.posts().length, 4);
  assert.equal(h.sleeps.filter((s) => s === 60_000).length, 3);
  assert.ok(h.logs.some((l) => /giving up/.test(l)));
});

test('a 5xx or a network error is retried after 2 s and 8 s', async () => {
  const h = harness({ exists: [TRACKED], refresh: [{ status: 502 }, new Error('ECONNRESET'), { status: 200 }] });
  h.r.enqueue(album(1));
  await h.r.idle();
  assert.equal(h.posts().length, 3);
  assert.ok(h.sleeps.includes(2000) && h.sleeps.includes(8000));
});

test('an exists check that keeps failing skips the album and never throws', async () => {
  const h = harness({ exists: [new Error('down'), { status: 503 }, new Error('down')], refresh: [] });
  h.r.enqueue(album(1));
  await h.r.idle();
  assert.equal(h.posts().length, 0);
  assert.ok(h.logs.some((l) => /exists check failed/.test(l)));
});

test('refreshes are paced: the second waits at least the gap after the first', async () => {
  const h = harness({ exists: () => TRACKED, refresh: [{ status: 200 }, { status: 200 }] }, { gapMs: 6000 });
  h.r.enqueue(album(1));
  h.r.enqueue(album(2));
  await h.r.idle();
  const [a, b] = h.posts();
  assert.ok(b.at - a.at >= 6000, `gap ${b.at - a.at}`);
});

test('a second event for an album still waiting in the queue does not add a second refresh', async () => {
  const h = harness({ exists: () => TRACKED, refresh: [{ status: 200 }, { status: 200 }, { status: 200 }] });
  h.r.enqueue(album(1));
  h.r.enqueue(album(2));
  h.r.enqueue(album(2));
  await h.r.idle();
  assert.equal(h.posts().length, 2);
});

test('a full queue drops new albums with a log line', async () => {
  const h = harness({ exists: () => UNTRACKED, refresh: [] }, { maxQueue: 2 });
  for (let n = 1; n <= 4; n++) h.r.enqueue(album(n));
  await h.r.idle();
  // Album 1 went straight to work; 2 and 3 filled the queue; 4 was dropped.
  assert.equal(h.calls.length, 3);
  assert.ok(h.logs.some((l) => /queue full/.test(l)));
});
