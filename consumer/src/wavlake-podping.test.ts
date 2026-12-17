// Run: npm test (compiles, then node --test over dist)
import test from 'node:test';
import assert from 'node:assert/strict';
import { WavlakePodpinger, isOwnWavlakePodping } from './wavlake-podping.js';
import { piAuthHeaders } from './podcast-index.js';
import type { WavlakeAlbum } from './wavlake-album.js';
import { USER_AGENT } from './user-agent.js';

const PI = 'https://api.podcastindex.org/api/1.0';
const HOUR = 60 * 60_000;

function album(n: number, guid: string | null = null): WavlakeAlbum {
  const uuid = `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  return {
    uuid,
    pubkey: 'a'.repeat(64),
    eventId: String(n).padStart(64, '0'),
    createdAt: 1797508800,
    title: `Album ${n}`,
    feedUrl: `https://feeds.wavlake.com/v1/album/naddr1test${n}`,
    podcastGuid: guid,
  };
}

type Reply = { status: number; body?: unknown; headers?: Record<string, string> } | Error;

function found(url: string): Reply {
  return { status: 200, body: { status: 'true', feed: { id: 42, url } } };
}
const NO_GUID: Reply = { status: 200, body: { status: 'true', feed: [] } };
const NO_URL: Reply = { status: 400, body: { status: 'false', feed: [], description: 'No feeds match this url.' } };

interface Call {
  url: string;
  headers: Record<string, string>;
  at: number;
}

function harness(
  pi: (url: string) => Reply,
  hive: (url: string) => Reply = () => ({ status: 200, body: { message: 'ok' } }),
  opts: { enabled?: boolean; maxPerHour?: number; rcPercent?: () => Promise<number | null>; piGapMs?: number } = {}
) {
  let t = Date.UTC(2026, 11, 17, 12);
  const calls: Call[] = [];
  const sleeps: number[] = [];
  const logs: string[] = [];
  const fakeFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const headers = Object.fromEntries(
      Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])
    );
    calls.push({ url, headers, at: t });
    const reply = url.startsWith(PI) ? pi(url) : url.startsWith('http://127.0.0.1:8000/') ? hive(url) : new Error(`unexpected ${url}`);
    if (reply instanceof Error) throw reply;
    return new Response(JSON.stringify(reply.body ?? {}), { status: reply.status, headers: reply.headers });
  };
  const p = new WavlakePodpinger({
    piKey: 'test-key',
    piSecret: 'test-secret',
    enabled: opts.enabled,
    maxPerHour: opts.maxPerHour,
    rcPercent: opts.rcPercent,
    piGapMs: opts.piGapMs,
    fetch: fakeFetch as typeof fetch,
    sleep: async (ms) => {
      sleeps.push(ms);
      t += ms;
    },
    now: () => t,
    log: (m) => logs.push(m),
  });
  const podpings = (): URLSearchParams[] =>
    calls.filter((c) => c.url.startsWith('http://127.0.0.1:8000/')).map((c) => new URL(c.url).searchParams);
  const piCalls = (): Call[] => calls.filter((c) => c.url.startsWith(PI));
  const advance = (ms: number): void => {
    t += ms;
  };
  return { p, calls, sleeps, logs, podpings, piCalls, advance, now: () => t };
}

test('the Podcast Index auth headers are sha1(key + secret + date), with the User-Agent', () => {
  assert.deepEqual(piAuthHeaders('test-key', 'test-secret', 1797508800), {
    'User-Agent': USER_AGENT,
    'X-Auth-Key': 'test-key',
    'X-Auth-Date': '1797508800',
    Authorization: '93b6f67bca8572fb507bde62970e4806f969d98f',
  });
});

test('the URL that Podcast Index holds for the guid gets one podping, reason update, medium music', async () => {
  const a = album(1, '02b932db-2484-5761-915f-f53d17bd467f');
  const piUrl = `https://wavlake.com/feed/${a.uuid}`;
  const h = harness((url) => (url.includes('/podcasts/byguid?guid=02b932db-2484-5761-915f-f53d17bd467f') ? found(piUrl) : NO_URL));
  h.p.offer(a);
  await h.p.idle();
  assert.equal(h.piCalls().length, 1);
  const pi = h.piCalls()[0].headers;
  assert.equal(pi['x-auth-key'], 'test-key');
  assert.match(pi['authorization'], /^[0-9a-f]{40}$/);
  assert.equal(pi['user-agent'], USER_AGENT);
  const [pp] = h.podpings();
  assert.equal(pp.get('url'), piUrl);
  assert.equal(pp.get('reason'), 'update');
  assert.equal(pp.get('medium'), 'music');
  assert.equal(h.calls.find((c) => c.url.startsWith('http://127.0.0.1:8000/'))?.headers['user-agent'], USER_AGENT);
  assert.ok(h.logs.some((l) => l.includes(`podping 200 ${piUrl}`)));
});

test('without a guid hit, the old Wavlake URL forms are tried in order, and the first hit wins', async () => {
  const a = album(2, '11111111-2222-4333-8444-555555555555');
  const plain = `https://wavlake.com/feed/${a.uuid}`;
  const h = harness((url) => {
    if (url.includes('/podcasts/byguid')) return NO_GUID;
    const asked = new URL(url).searchParams.get('url');
    return asked === plain ? found(plain) : NO_URL;
  });
  h.p.offer(a);
  await h.p.idle();
  const asked = h.piCalls().map((c) => new URL(c.url).searchParams.get('url') ?? 'byguid');
  assert.deepEqual(asked, ['byguid', `https://wavlake.com/feed/music/${a.uuid}`, plain]);
  assert.deepEqual(h.podpings().map((q) => q.get('url')), [plain]);
});

test('with no guid tag, the lookup starts with the URL forms', async () => {
  const a = album(3);
  const music = `https://wavlake.com/feed/music/${a.uuid}`;
  const h = harness((url) => (new URL(url).searchParams.get('url') === music ? found(music) : NO_URL));
  h.p.offer(a);
  await h.p.idle();
  assert.equal(h.piCalls().length, 1);
  assert.deepEqual(h.podpings().map((q) => q.get('url')), [music]);
});

test('a Podcast Index URL that is not a Wavlake URL of this album is never podpinged', async () => {
  const a = album(4, '11111111-2222-4333-8444-555555555555');
  const bad = [
    `https://evil.example/feed/${a.uuid}`,
    `https://wavlake.com.evil.example/feed/${a.uuid}`,
    `https://notwavlake.com/feed/${a.uuid}`,
    'https://wavlake.com/feed/00000000-0000-4000-8000-999999999999',
    `https://wavlake.com/feed/${a.uuid}x`,
    `ftp://wavlake.com/feed/${a.uuid}`,
  ];
  for (const piUrl of bad) {
    const h = harness((url) => (url.includes('/podcasts/byguid') ? found(piUrl) : NO_URL));
    h.p.offer(a);
    await h.p.idle();
    assert.equal(h.podpings().length, 0, piUrl);
    assert.ok(h.logs.some((l) => /not in Podcast Index/.test(l)), piUrl);
  }
});

test('the naddr URL itself is accepted when Podcast Index holds it', async () => {
  const a = album(5);
  const h = harness((url) => (new URL(url).searchParams.get('url') === a.feedUrl ? found(a.feedUrl) : NO_URL));
  h.p.offer(a);
  await h.p.idle();
  assert.deepEqual(h.podpings().map((q) => q.get('url')), [a.feedUrl]);
});

test('no match: no podping, one log line, and the miss is cached for an hour', async () => {
  const a = album(6);
  const h = harness(() => NO_URL);
  h.p.offer(a);
  await h.p.idle();
  const first = h.piCalls().length;
  assert.equal(first, 5, 'four old forms and the naddr URL');
  assert.equal(h.podpings().length, 0);
  h.advance(30 * 60_000);
  h.p.offer({ ...a, createdAt: a.createdAt + 1 });
  await h.p.idle();
  assert.equal(h.piCalls().length, first, 'no new lookup within the hour');
  h.advance(31 * 60_000);
  h.p.offer({ ...a, createdAt: a.createdAt + 2 });
  await h.p.idle();
  assert.equal(h.piCalls().length, 2 * first);
});

test('one podping per album per hour', async () => {
  const a = album(7, '11111111-2222-4333-8444-555555555555');
  const piUrl = `https://wavlake.com/feed/${a.uuid}`;
  const h = harness((url) => (url.includes('/podcasts/byguid') ? found(piUrl) : NO_URL));
  h.p.offer(a);
  await h.p.idle();
  h.advance(10 * 60_000);
  h.p.offer({ ...a, createdAt: a.createdAt + 600 });
  await h.p.idle();
  assert.equal(h.podpings().length, 1);
  assert.ok(h.logs.some((l) => /podpinged .* ago; skip/.test(l)));
  h.advance(51 * 60_000);
  h.p.offer({ ...a, createdAt: a.createdAt + 3700 });
  await h.p.idle();
  assert.equal(h.podpings().length, 2);
});

test('the hourly cap holds back the next podping until the oldest is an hour old', async () => {
  const h = harness((url) => {
    const asked = new URL(url).searchParams.get('url');
    return asked?.startsWith('https://wavlake.com/feed/music/') ? found(asked) : NO_URL;
  }, undefined, { maxPerHour: 2 });
  const start = h.now();
  for (let n = 10; n < 13; n++) h.p.offer(album(n));
  await h.p.idle();
  const times = h.calls.filter((c) => c.url.startsWith('http://127.0.0.1:8000/')).map((c) => c.at);
  assert.equal(times.length, 3);
  assert.ok(times[1] - start < HOUR);
  assert.ok(times[2] - times[0] >= HOUR, `third after ${(times[2] - times[0]) / 1000}s`);
  assert.ok(h.logs.some((l) => /cap/.test(l)));
});

test('the switch off sends nothing: no lookup, no podping', async () => {
  const h = harness(() => found('https://wavlake.com/feed/x'), undefined, { enabled: false });
  h.p.offer(album(20, '11111111-2222-4333-8444-555555555555'));
  await h.p.idle();
  assert.equal(h.calls.length, 0);
});

test('a hivepinger error is logged and does not count as sent', async () => {
  const a = album(21);
  const music = `https://wavlake.com/feed/music/${a.uuid}`;
  let hiveCalls = 0;
  const h = harness(
    (url) => (new URL(url).searchParams.get('url') === music ? found(music) : NO_URL),
    () => (++hiveCalls === 1 ? { status: 503 } : { status: 200 })
  );
  h.p.offer(a);
  await h.p.idle();
  assert.ok(h.logs.some((l) => /podping 503/.test(l)));
  h.p.offer({ ...a, createdAt: a.createdAt + 1 });
  await h.p.idle();
  assert.equal(hiveCalls, 2, 'the failed one did not start the one-hour wait');
});

test('a Podcast Index refusal (401) or outage sends no podping and never throws', async () => {
  for (const reply of [{ status: 401 }, { status: 503 }, new Error('ENOTFOUND')] as Reply[]) {
    const h = harness(() => reply);
    h.p.offer(album(22, '11111111-2222-4333-8444-555555555555'));
    await h.p.idle();
    assert.equal(h.podpings().length, 0);
    assert.ok(h.logs.some((l) => /Podcast Index/.test(l)));
  }
});

test('the Hive tail skips our own Wavlake podpings, and only those', () => {
  const yes = [
    'https://wavlake.com/feed/37503721-4c31-4ada-8b5d-be9d06744ce7',
    'https://www.wavlake.com/feed/37503721-4c31-4ada-8b5d-be9d06744ce7',
    'https://feeds.wavlake.com/v1/album/naddr1qqjr',
    'http://WAVLAKE.com/feed/music/x',
  ];
  for (const iri of yes) assert.equal(isOwnWavlakePodping(true, iri), true, iri);
  const no: [boolean, string][] = [
    [false, 'https://wavlake.com/feed/x'],
    [true, 'https://notwavlake.com/feed/x'],
    [true, 'https://wavlake.com.evil.example/feed/x'],
    [true, 'https://example.com/wavlake.com'],
    [true, 'podcast:guid:02b932db-2484-5761-915f-f53d17bd467f'],
    [true, 'not a url'],
  ];
  for (const [msp, iri] of no) assert.equal(isOwnWavlakePodping(msp, iri), false, `${msp} ${iri}`);
});

test('a Podcast Index URL with a control character or a space is never podpinged or logged raw', async () => {
  for (const bad of ['\n', '\r', '\t', ' ', '\u2028']) {
    const a = album(30, '11111111-2222-4333-8444-555555555555');
    const h = harness((url) => (url.includes('byguid') ? found(`https://wavlake.com/feed/${bad}${a.uuid}`) : NO_URL));
    h.p.offer(a);
    await h.p.idle();
    assert.equal(h.podpings().length, 0, JSON.stringify(bad));
    assert.ok(h.logs.every((l) => !/[\n\r\t\u2028]/.test(l)), JSON.stringify(h.logs));
  }
});

test('below the Resource Credits floor (50 %) no podping is sent; at the floor it is', async () => {
  for (const [pct, sent] of [[49, 0], [50, 1]] as const) {
    const a = album(31);
    const music = `https://wavlake.com/feed/music/${a.uuid}`;
    const h = harness((url) => (new URL(url).searchParams.get('url') === music ? found(music) : NO_URL), undefined, {
      rcPercent: async () => pct,
    });
    h.p.offer(a);
    await h.p.idle();
    assert.equal(h.podpings().length, sent, `at ${pct} %`);
    if (!sent) assert.ok(h.logs.some((l) => /Resource Credits/.test(l)));
  }
});

test('a Resource Credits read that fails does not block the podping', async () => {
  for (const rc of [async () => null, async () => { throw new Error('rpc down'); }]) {
    const a = album(32);
    const music = `https://wavlake.com/feed/music/${a.uuid}`;
    const h = harness((url) => (new URL(url).searchParams.get('url') === music ? found(music) : NO_URL), undefined, {
      rcPercent: rc,
    });
    h.p.offer(a);
    await h.p.idle();
    assert.equal(h.podpings().length, 1);
  }
});

test('Podcast Index lookups are paced: at least piGapMs between two requests', async () => {
  const a = album(33);
  const h = harness(() => NO_URL, undefined, { piGapMs: 1000 });
  h.p.offer(a);
  h.p.offer(album(34));
  await h.p.idle();
  const times = h.piCalls().map((c) => c.at);
  assert.ok(times.length >= 8, `${times.length} lookups`);
  for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] >= 1000, `gap ${times[i] - times[i - 1]} ms`);
});

test('a 429 from Podcast Index waits for Retry-After and asks again', async () => {
  const a = album(35, '11111111-2222-4333-8444-555555555555');
  const music = `https://wavlake.com/feed/music/${a.uuid}`;
  let n = 0;
  const h = harness(() => (++n === 1 ? { status: 429, headers: { 'retry-after': '30' } } : found(music)));
  h.p.offer(a);
  await h.p.idle();
  assert.ok(h.sleeps.includes(30_000), JSON.stringify(h.sleeps));
  assert.equal(h.podpings().length, 1);
});

test('Podcast Index 429 three times: lookup failed, no podping, nothing cached', async () => {
  const a = album(36, '11111111-2222-4333-8444-555555555555');
  const h = harness(() => ({ status: 429 }));
  h.p.offer(a);
  await h.p.idle();
  assert.equal(h.podpings().length, 0);
  assert.equal(h.piCalls().length, 3);
  assert.ok(h.sleeps.filter((ms) => ms === 60_000).length >= 2, JSON.stringify(h.sleeps));
  assert.ok(h.logs.some((l) => /lookup failed/.test(l)));
});

test('a Podcast Index URL that is not in its own parsed form, or has a user name, is never podpinged', async () => {
  const a = album(37, '11111111-2222-4333-8444-555555555555');
  for (const bad of [
    `https://wavlake.com\\@evil.example/feed/${a.uuid}`,
    `https://evil.example\\@wavlake.com/feed/${a.uuid}`,
    `https://user@wavlake.com/feed/${a.uuid}`,
    `https://user:pw@wavlake.com/feed/${a.uuid}`,
    `https://wavlake.com/feed/../feed/${a.uuid}`,
  ]) {
    const h = harness((url) => (url.includes('byguid') ? found(bad) : NO_URL));
    h.p.offer(a);
    await h.p.idle();
    assert.equal(h.podpings().length, 0, bad);
  }
  const good = `https://wavlake.com/feed/${a.uuid}`;
  const h = harness((url) => (url.includes('byguid') ? found(good) : NO_URL));
  h.p.offer(a);
  await h.p.idle();
  assert.equal(h.podpings()[0]?.get('url'), good);
});
