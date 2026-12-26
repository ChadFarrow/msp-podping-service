// Run: npm test (compiles, then node --test over dist). No network: every outside call is a stub.
import test from 'node:test';
import assert from 'node:assert/strict';
import { GROUP, MAX_PER_RUN, PI_BATCH, WeeklyCheck, inShowTime, nextRun, type WeeklyOptions } from './wavlake-weekly.js';
import type { WavlakeAlbum } from './wavlake-album.js';
import { WavlakePodpinger } from './wavlake-podping.js';
import { USER_AGENT } from './user-agent.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** Monday 28 December 2026, 08:00 UTC: a slot. */
const SLOT = Date.UTC(2026, 11, 28, 8);
const EVENT_SEC = SLOT / 1000 - 5 * 86_400;
const NODE = [{ type: 'node', address: '02682b7c', split: 100 }];
const ln = (artist: string) => [
  { type: 'lnaddress', address: artist, split: 90 },
  { type: 'lnaddress', address: 'wavlake@wavlake.com', split: 10 },
];
type Rows = { type: string; address: string; split: number }[];

const hex = (n: number): string => String(n).padStart(12, '0');
const album = (n: number, more: Partial<WavlakeAlbum> = {}): WavlakeAlbum => ({
  uuid: `00000000-0000-4000-8000-${hex(n)}`,
  pubkey: 'a'.repeat(64),
  eventId: '0'.repeat(64),
  createdAt: EVENT_SEC,
  title: `Album ${n}`,
  feedUrl: `https://feeds.wavlake.com/v1/album/naddr1test${n}`,
  podcastGuid: `11111111-0000-5000-8000-${hex(n)}`,
  ...more,
});
const oldUrl = (a: WavlakeAlbum): string => `https://wavlake.com/feed/music/${a.uuid}`;
const xml = (rows: Rows): string =>
  `<rss version="2.0"><channel><podcast:value type="lightning">${rows.map((r) => `<podcast:valueRecipient type="${r.type}" address="${r.address}" split="${r.split}"/>`).join('')}</podcast:value></channel></rss>`;

interface World {
  albums: WavlakeAlbum[];
  /** By album number: what Podcast Index holds (null: not there), and the live block or status. */
  index: Map<WavlakeAlbum, Rows | null>;
  live: Map<WavlakeAlbum, Rows | number>;
  sent: Map<string, number[]>;
}

/** n albums, all moved; the first `wrong` of them have the old node in Podcast Index. */
function world(n: number, wrong: number): World {
  const albums = Array.from({ length: n }, (_, i) => album(i));
  return {
    albums,
    index: new Map(albums.map((a, i) => [a, i < wrong ? NODE : ln('artist@example.com')])),
    live: new Map(albums.map((a) => [a, ln('artist@example.com')])),
    sent: new Map(),
  };
}

interface Call { url: string; at: number; init?: RequestInit }

function harness(w: World, more: Partial<WeeklyOptions> & { startAt?: number; reply?: (url: string, nth: number, init?: RequestInit) => Response | undefined } = {}) {
  let t = more.startAt ?? SLOT;
  const calls: Call[] = [];
  const podpings: { url: string; at: number }[] = [];
  const logs: string[] = [];
  const timers: { at: number; fn: () => void }[] = [];
  const fakeFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    calls.push({ url, at: t, init });
    const special = more.reply?.(url, calls.length, init);
    if (special) return special;
    if (url.startsWith('https://api.podcastindex.org/')) {
      const guids = JSON.parse(String(init?.body)) as string[];
      const feeds = w.albums
        .filter((a) => guids.includes(a.podcastGuid as string) && w.index.get(a))
        .map((a) => ({ podcastGuid: a.podcastGuid, url: oldUrl(a), dead: 0, valueBlock: JSON.stringify({ destinations: w.index.get(a) }) }));
      if (feeds.length === 0) return new Response(JSON.stringify({ status: 'false', allFound: false, found: 0, description: "The guid list given doesn't match any feeds." }));
      return new Response(JSON.stringify({ status: 'true', found: feeds.length, feeds }));
    }
    const a = w.albums.find((x) => x.feedUrl === url || oldUrl(x) === url);
    if (!a) throw new Error(`unexpected ${url}`);
    if (url === oldUrl(a)) return new Response(null, { status: 302, headers: { location: a.feedUrl } });
    const live = w.live.get(a) as Rows | number;
    return typeof live === 'number' ? new Response('no', { status: live }) : new Response(xml(live));
  };
  const opts: WeeklyOptions = {
    piKey: 'test-key',
    piSecret: 'test-secret',
    list: async () => w.albums,
    history: async () => w.sent,
    podpinger: {
      sendKnown: async (_a, url) => {
        podpings.push({ url, at: t });
        return 'sent';
      },
    },
    fetch: fakeFetch as typeof fetch,
    sleep: async (ms) => void (t += ms),
    now: () => t,
    setTimer: (fn, ms) => void timers.push({ at: t + ms, fn }),
    log: (m) => logs.push(m),
    ...more,
  };
  const check = new WeeklyCheck(opts);
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r));
  };
  /** Let the clock run to `until`, timer by timer. */
  const advance = async (until: number): Promise<void> => {
    for (;;) {
      const next = timers.sort((a, b) => a.at - b.at)[0];
      if (!next || next.at > until) break;
      timers.shift();
      t = Math.max(t, next.at);
      next.fn();
      await settle();
    }
    t = Math.max(t, until);
  };
  return { check, calls, podpings, logs, advance, now: () => t, pi: () => calls.filter((c) => c.url.includes('podcastindex')), feeds: () => calls.filter((c) => !c.url.includes('podcastindex')) };
}

// ---- 1. what gets a podping ----

test('only an album whose block in Podcast Index is not its live block gets a podping, for the URL that Podcast Index holds', async () => {
  const w = world(6, 1);
  w.index.set(w.albums[1], ln('an-older-address@example.com'));
  w.index.set(w.albums[2], [...ln('artist@example.com'), { type: 'lnaddress', address: 'podcastindex@getalby.com', split: 1 }]);
  w.index.set(w.albums[3], null);
  const h = harness(w);
  const r = await h.check.run();
  assert.deepEqual(h.podpings.map((p) => p.url), [oldUrl(w.albums[0]), oldUrl(w.albums[1])]);
  assert.deepEqual(r, { finished: true, wrong: 2, sent: [oldUrl(w.albums[0]), oldUrl(w.albums[1])] });
  assert.ok(h.logs.some((l) => l.includes('done: 2 wrong, 2 sent')));
});

test('a live feed that is gone, unreadable, or still pays the node gets no podping', async () => {
  const w = world(5, 5);
  w.live.set(w.albums[0], 410);
  w.live.set(w.albums[1], 404);
  w.live.set(w.albums[2], 500);
  w.live.set(w.albums[3], NODE);
  w.live.set(w.albums[4], []);
  const h = harness(w);
  assert.equal((await h.check.run()).wrong, 0);
  assert.equal(h.podpings.length, 0);
});

test('at most 30 podpings in a run, 10 an hour, and the log names the rest', async () => {
  const w = world(45, 45);
  const h = harness(w);
  const r = await h.check.run();
  assert.equal(h.podpings.length, MAX_PER_RUN);
  assert.equal(r.wrong, 45);
  assert.ok(h.logs.some((l) => l.includes('45 albums need a podping; at most 30')));
  assert.ok(h.logs.some((l) => l.includes('15 albums wait for the next week')));
  for (const p of h.podpings) {
    assert.ok(h.podpings.filter((q) => q.at >= p.at && q.at < p.at + HOUR).length <= GROUP);
  }
});

test('an album that became right before its group is read again, and gets no podping', async () => {
  const w = world(12, 12);
  const h = harness(w, {
    podpinger: { sendKnown: async () => (w.index.set(w.albums[11], ln('artist@example.com')), 'sent') },
  });
  const r = await h.check.run();
  assert.equal(r.sent.length, 11);
  assert.ok(h.logs.some((l) => l.includes(w.albums[11].uuid) && l.includes('right at the second look')));
});

test('albums that fail the second look take no place of the 30', async () => {
  const w = world(75, 75);
  // Podcast Index holds the first 40 (the oldest) under http, which is never read.
  w.albums.forEach((a, i) => (a.createdAt = EVENT_SEC + i));
  const http = (a: WavlakeAlbum): string => oldUrl(a).replace('https:', 'http:');
  const h = harness(w, {
    reply: (url, _n, init) => {
      if (!url.includes('podcastindex')) return undefined;
      const guids = JSON.parse(String(init?.body)) as string[];
      const feeds = w.albums.filter((a) => guids.includes(a.podcastGuid as string)).map((a) => ({ podcastGuid: a.podcastGuid, url: w.albums.indexOf(a) < 40 ? http(a) : oldUrl(a), dead: 0, valueBlock: null }));
      return new Response(JSON.stringify({ found: feeds.length, feeds }));
    },
  });
  const r = await h.check.run();
  assert.equal(r.finished, true);
  assert.deepEqual(r.sent, w.albums.slice(40, 70).map(oldUrl));
  for (const p of h.podpings) assert.ok(h.podpings.filter((q) => q.at >= p.at && q.at < p.at + HOUR).length <= GROUP);
  assert.ok(h.logs.some((l) => l.includes('5 albums wait for the next week')));
});

test('a dry run sends nothing and prints what it would send', async () => {
  const w = world(3, 2);
  const h = harness(w, { dryRun: true });
  const r = await h.check.run();
  assert.equal(h.podpings.length, 0);
  assert.equal(r.sent.length, 2);
  assert.ok(h.logs.some((l) => l.includes(`would podping ${oldUrl(w.albums[0])}`)));
});

// ---- 2. the list ----

test('another feed under the same guid, a dead feed and a URL that is not plain are not used', async () => {
  const w = world(3, 3);
  const bad = [
    { url: 'https://example.com/feed.xml' },
    { dead: 1 },
    { url: `${oldUrl(w.albums[2])}/../x y` },
  ];
  const h = harness(w, {
    reply: (url) =>
      url.includes('podcastindex')
        ? new Response(JSON.stringify({ feeds: w.albums.map((a, i) => ({ podcastGuid: a.podcastGuid, url: oldUrl(a), dead: 0, valueBlock: null, ...bad[i] })) }))
        : undefined,
  });
  assert.deepEqual(await h.check.run(), { finished: true, wrong: 0, sent: [] });
  assert.equal(h.feeds().length, 0);
});

test('an album that the listener still holds, or that changed in the last 3 hours, is left to the listener', async () => {
  const w = world(3, 0);
  const fresh = album(3, { createdAt: SLOT / 1000 - 2 * 3600 });
  w.albums.push(fresh);
  for (const a of w.albums) w.index.set(a, NODE);
  w.live.set(fresh, ln('artist@example.com'));
  const h = harness(w, { waiting: (a) => a === w.albums[1] });
  await h.check.run();
  assert.deepEqual(h.podpings.map((p) => p.url), [oldUrl(w.albums[0]), oldUrl(w.albums[2])]);
});

test('no list, no run', async () => {
  const h = harness(world(3, 3), { list: () => Promise.reject(new Error('the relay is silent')) });
  assert.equal((await h.check.run()).finished, false);
  assert.equal(h.calls.length, 0);
});

// ---- 3. slow, and the first 429 ends it ----

test('Podcast Index is asked for 20 albums a call, 30 s apart; the feeds are read 10 s apart', async () => {
  const h = harness(world(95, 0));
  await h.check.run();
  assert.equal(h.pi().length, Math.ceil(95 / PI_BATCH));
  const gaps = (list: Call[]): number => Math.min(...list.slice(1).map((c, i) => c.at - list[i].at));
  assert.ok(gaps(h.pi()) >= 30_000);
  assert.equal(h.feeds().length, 95);
  assert.ok(gaps(h.feeds()) >= 10_000);
  const { init, url } = h.pi()[0];
  assert.equal(url, 'https://api.podcastindex.org/api/1.0/podcasts/batch/byguid');
  assert.equal(init?.method, 'POST');
  for (const c of [h.pi()[0], h.feeds()[0]]) assert.equal((c.init?.headers as Record<string, string>)['User-Agent'], USER_AGENT);
});

test('the first 429 of Podcast Index or of Wavlake ends the run: no other request, no podping', async () => {
  for (const host of ['podcastindex', 'wavlake']) {
    const h = harness(world(60, 60), { reply: (url) => (url.includes(host) ? new Response('slow down', { status: 429 }) : undefined) });
    const r = await h.check.run();
    assert.equal(r.finished, false, host);
    assert.equal(h.podpings.length, 0, host);
    assert.equal(h.calls.filter((c) => c.url.includes(host)).length, 1, host);
    assert.ok(h.calls.at(-1)?.url.includes(host), host);
    assert.ok(h.logs.some((l) => /HTTP 429; the rest waits for the next week/.test(l)), host);
  }
});

test('a batch that Podcast Index does not know at all is no failure; any other answer with no list is one', async () => {
  const w = world(45, 0);
  for (const a of w.albums.slice(0, PI_BATCH)) w.index.set(a, null);
  w.index.set(w.albums[44], NODE);
  const r = await harness(w).check.run();
  assert.deepEqual(r.sent, [oldUrl(w.albums[44])]);
  const odd = harness(world(3, 3), { reply: (url) => (url.includes('podcastindex') ? new Response('{"status":"true","found":3}') : undefined) });
  assert.equal((await odd.check.run()).finished, false);
});

test('a Podcast Index call that fails is tried once more; a second failure ends the run', async () => {
  let fails = 1;
  const reply = (url: string): Response | undefined => (url.includes('podcastindex') && fails-- > 0 ? new Response('', { status: 502 }) : undefined);
  assert.equal((await harness(world(3, 0), { reply }).check.run()).finished, true);
  fails = 2;
  const h = harness(world(3, 3), { reply });
  assert.equal((await h.check.run()).finished, false);
  assert.equal(h.calls.length, 2);
});

test('ten feed reads in a row that fail end the run', async () => {
  const w = world(30, 30);
  for (const a of w.albums) w.live.set(a, 500);
  const h = harness(w);
  assert.equal((await h.check.run()).finished, false);
  assert.equal(h.feeds().length, 10);

  // Wavlake fails only after the first look: the second look stops the same way.
  const v = world(30, 30);
  let reads = 0;
  const late = harness(v, { reply: (url) => (url.includes('wavlake.com') && ++reads > 30 ? new Response('', { status: 500 }) : undefined) });
  assert.equal((await late.check.run()).finished, false);
  assert.equal(late.feeds().length, 40);
  assert.equal(late.podpings.length, 0);
});

test('a redirect out of wavlake.com is not followed', async () => {
  const h = harness(world(1, 1), {
    reply: (url) => (url.includes('feeds.wavlake.com') ? new Response(null, { status: 302, headers: { location: 'https://wavlake.com.example.com/x' } }) : undefined),
  });
  assert.equal((await h.check.run()).wrong, 0);
  assert.equal(h.feeds().length, 1);
});

// ---- 4. the guards and two tries ----

test('two podpings since the last event of an album: no third one, a log line; an earlier podping does not count', async () => {
  const w = world(3, 3);
  w.sent.set(oldUrl(w.albums[0]), [EVENT_SEC + 100, EVENT_SEC + 90_000]);
  w.sent.set(oldUrl(w.albums[1]), [EVENT_SEC + 100]);
  w.sent.set(oldUrl(w.albums[2]), [EVENT_SEC - 200, EVENT_SEC - 100]);
  const h = harness(w);
  const r = await h.check.run();
  // The album with fewer tries goes first.
  assert.deepEqual(r.sent, [oldUrl(w.albums[2]), oldUrl(w.albums[1])]);
  assert.ok(h.logs.some((l) => l.includes(w.albums[0].uuid) && l.includes('after 2 podpings; no more')));
});

test('the tries count under every URL of the album, also after Podcast Index moved it to another one', async () => {
  const w = world(2, 2);
  const [a, b] = w.albums;
  w.sent.set(`https://www.wavlake.com/feed/${a.uuid}`, [EVENT_SEC + 100]);
  w.sent.set(`https://wavlake.com/feed/${a.uuid}`, [EVENT_SEC + 90_000]);
  w.sent.set(`https://example.com/feed/${b.uuid}`, [EVENT_SEC + 100, EVENT_SEC + 200]);
  w.sent.set('podcast:guid:x', [EVENT_SEC + 100]);
  assert.deepEqual((await harness(w).check.run()).sent, [oldUrl(b)]);
});

test('no podping when the Hive history cannot be read', async () => {
  const h = harness(world(2, 2), { history: () => Promise.reject(new Error('all nodes down')) });
  assert.equal((await h.check.run()).finished, false);
  assert.equal(h.podpings.length, 0);
});

test('an answer of the podpinger that is not "sent" ends the run; "recent" only skips the album', async () => {
  for (const answer of ['busy', 'low-credits', 'refused'] as const) {
    let asked = 0;
    const h = harness(world(5, 5), { podpinger: { sendKnown: async () => (asked++, answer) } });
    assert.equal((await h.check.run()).finished, false, answer);
    assert.equal(asked, 1, answer);
  }
  const h = harness(world(5, 5), { podpinger: { sendKnown: async () => 'recent' } });
  assert.deepEqual(await h.check.run(), { finished: true, wrong: 5, sent: [] });
});

/** The real podpinger with a stub hivepinger. */
function podpinger(rc: () => Promise<number | null>, more: { hive?: () => Promise<Response>; enabled?: boolean } = {}) {
  let t = SLOT;
  const sent: URLSearchParams[] = [];
  const p = new WavlakePodpinger({
    piKey: 'k', piSecret: 's', rcPercent: rc, enabled: more.enabled, piGapMs: 0, now: () => t, log: () => undefined,
    sleep: async (ms) => void (t += ms),
    fetch: (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.hostname === 'api.podcastindex.org') return new Response(JSON.stringify({ feed: { url: url.searchParams.get('url') } }));
      assert.equal(url.origin, 'http://127.0.0.1:8000');
      sent.push(url.searchParams);
      return more.hive ? more.hive() : new Response('{}');
    }) as typeof fetch,
  });
  return { p, sent, advance: (ms: number) => void (t += ms), now: () => t };
}

test('sendKnown keeps the guards: reason, medium, one an album an hour, 60 % credits, a readable credit answer', async () => {
  const a = album(1);
  const ok = podpinger(async () => 90);
  assert.equal(await ok.p.sendKnown(a, oldUrl(a)), 'sent');
  assert.equal(ok.sent[0].get('url'), oldUrl(a));
  assert.equal(ok.sent[0].get('reason'), 'update');
  assert.equal(ok.sent[0].get('medium'), 'music');
  assert.equal(await ok.p.sendKnown(a, oldUrl(a)), 'recent');
  ok.advance(HOUR);
  assert.equal(await ok.p.sendKnown(a, oldUrl(a)), 'sent');
  for (const rc of [async () => 59.9, async () => null, () => Promise.reject(new Error('down'))]) {
    const low = podpinger(rc);
    assert.equal(await low.p.sendKnown(a, oldUrl(a)), 'low-credits');
    assert.equal(low.sent.length, 0);
  }
  assert.equal(await ok.p.sendKnown(a, 'https://example.com/feed.xml'), 'refused');
  assert.equal(await podpinger(async () => 90, { enabled: false }).p.sendKnown(a, oldUrl(a)), 'refused');
  const down = podpinger(async () => 90, { hive: async () => new Response('', { status: 503 }) });
  assert.equal(await down.p.sendKnown(a, oldUrl(a)), 'refused');
});

// ---- 5. when it runs, and the normal podpings ----

test('the weekly podpings do not make a changed album wait, but need a free place themselves', async () => {
  const h = podpinger(async () => 90);
  for (let i = 0; i < 30; i++) assert.equal(await h.p.sendKnown(album(i), oldUrl(album(i))), 'sent');
  assert.equal(await h.p.sendKnown(album(30), oldUrl(album(30))), 'busy');
  // The listener's queue still has its full 30 an hour, at once.
  const before = h.now();
  for (let i = 100; i < 130; i++) h.p.offer(album(i, { podcastGuid: null }));
  await h.p.idle();
  assert.equal(h.sent.length, 60);
  assert.equal(h.now(), before);
  h.advance(30 * MIN);
  assert.equal(await h.p.sendKnown(album(31), oldUrl(album(31))), 'busy');
});

test('the slot is Monday 08:00 UTC, always the next one', () => {
  assert.equal(nextRun(SLOT - 1), SLOT);
  assert.equal(nextRun(SLOT), SLOT + 7 * DAY);
  assert.equal(nextRun(SLOT + HOUR), SLOT + 7 * DAY);
  assert.equal(nextRun(Date.UTC(2026, 11, 26, 19, 45)), SLOT);
  assert.equal(new Date(nextRun(Date.UTC(2027, 5, 9))).toISOString(), '2027-06-14T08:00:00.000Z');
});

test('one run a week; a start or a restart waits for the next slot, also during or right after a run', async () => {
  const w = world(2, 0);
  let runs = 0;
  const list = async () => (runs++, w.albums);
  const h = harness(w, { startAt: SLOT - 2 * DAY, list });
  h.check.start();
  await h.advance(SLOT - MIN);
  assert.equal(runs, 0);
  await h.advance(SLOT + 6 * DAY);
  assert.equal(runs, 1);
  await h.advance(SLOT + 7 * DAY + HOUR);
  assert.equal(runs, 2);
  for (const startAt of [SLOT, SLOT + 1000, SLOT + HOUR, SLOT + 3 * DAY]) {
    const again = harness(w, { startAt, list });
    again.check.start();
    await again.advance(SLOT + 7 * DAY - MIN);
    assert.equal(runs, 2, new Date(startAt).toISOString());
  }
});

test('a process that slept through the slot skips the week', async () => {
  const w = world(1, 0);
  let runs = 0;
  let t = SLOT - HOUR;
  let timer: () => void = () => undefined;
  const c = new WeeklyCheck({
    piKey: 'k', piSecret: 's', history: async () => w.sent, podpinger: { sendKnown: async () => 'sent' },
    list: async () => (runs++, []), now: () => t, setTimer: (fn) => void (timer = fn), log: () => undefined,
  });
  c.start();
  t = SLOT + 2 * HOUR;
  timer();
  assert.equal(runs, 0);
  t = SLOT + 7 * DAY;
  timer();
  assert.equal(runs, 1);
});

test('never in show time: Wednesday 16:00 to Thursday 01:00 in New York, in winter and in summer', async () => {
  const at = (iso: string): boolean => inShowTime(Date.parse(iso));
  assert.deepEqual(
    ['2026-12-30T15:59:59-05:00', '2026-12-30T16:00:00-05:00', '2026-12-31T00:59:59-05:00', '2026-12-31T01:00:00-05:00'].map(at),
    [false, true, true, false]
  );
  assert.deepEqual(
    ['2027-06-16T15:59:59-04:00', '2027-06-16T16:00:00-04:00', '2027-06-17T00:59:59-04:00', '2027-06-17T01:00:00-04:00'].map(at),
    [false, true, true, false]
  );
  assert.equal(inShowTime(SLOT), false);
  const inside = harness(world(3, 3), { startAt: Date.parse('2026-12-30T18:00:00-05:00') });
  assert.equal((await inside.check.run()).finished, false);
  assert.equal(inside.calls.length, 0);
  // A run that is still busy when the show begins stops there.
  const late = harness(world(40, 40), { startAt: Date.parse('2026-12-30T15:57:00-05:00') });
  assert.equal((await late.check.run()).finished, false);
  assert.equal(late.podpings.length, 0);
  assert.ok(late.calls.every((c) => !inShowTime(c.at)));
});
