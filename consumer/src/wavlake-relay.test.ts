// Run: npm test (compiles, then node --test over dist)
import test from 'node:test';
import assert from 'node:assert/strict';
import { WAVLAKE_RELAY_URL, WavlakeRelayClient, type RelaySocket } from './wavlake-relay.js';
import type { WavlakeAlbum } from './wavlake-album.js';
import { GANGLIO, albumEvent, signEvent } from './nostr.test-helper.js';

const NOW = Date.UTC(2026, 11, 17, 12, 0, 0); // ms
const NOW_S = NOW / 1000;
const UUID_A = '0b1c2d3e-4f50-4a61-8b72-93a4b5c6d7e8';
const UUID_B = '1b1c2d3e-4f50-4a61-8b72-93a4b5c6d7e8';

class FakeClock {
  t = NOW;
  private timers: { at: number; fn: () => void; id: number }[] = [];
  private nextId = 1;
  now = (): number => this.t;
  setTimer = (fn: () => void, ms: number): unknown => {
    const id = this.nextId++;
    this.timers.push({ at: this.t + ms, fn, id });
    return id;
  };
  clearTimer = (id: unknown): void => {
    this.timers = this.timers.filter((x) => x.id !== id);
  };
  pending(): number {
    return this.timers.length;
  }
  advance(ms: number): void {
    const end = this.t + ms;
    for (;;) {
      const due = this.timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.timers = this.timers.filter((x) => x !== due);
      this.t = due.at;
      due.fn();
    }
    this.t = end;
  }
}

class FakeSocket implements RelaySocket {
  sent: unknown[][] = [];
  closed = false;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  constructor(public url: string) {}
  send(data: string): void {
    this.sent.push(JSON.parse(data) as unknown[]);
  }
  close(): void {
    this.closed = true;
  }
  open(): void {
    this.onopen?.({});
  }
  recv(msg: unknown): void {
    this.onmessage?.({ data: typeof msg === 'string' ? msg : JSON.stringify(msg) });
  }
  drop(code = 1006): void {
    this.onclose?.({ code, reason: '' });
  }
  reqs(subId?: string): Record<string, unknown>[] {
    return this.sent
      .filter((f) => f[0] === 'REQ' && (subId === undefined || f[1] === subId))
      .map((f) => f[2] as Record<string, unknown>);
  }
}

function harness(connectImpl?: (url: string) => RelaySocket) {
  const clock = new FakeClock();
  const sockets: FakeSocket[] = [];
  const albums: WavlakeAlbum[] = [];
  const logs: string[] = [];
  const client = new WavlakeRelayClient({
    onAlbum: (a) => albums.push(a),
    connect:
      connectImpl ??
      ((url) => {
        const s = new FakeSocket(url);
        sockets.push(s);
        return s;
      }),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    log: (m) => logs.push(m),
    random: () => 0.5,
    bootRewindSec: 3600,
  });
  const last = (): FakeSocket => sockets[sockets.length - 1];
  return { clock, sockets, albums, logs, client, last };
}

/** Start, open the socket and return the main subscription id. */
function started(h: ReturnType<typeof harness>): string {
  h.client.start();
  h.last().open();
  const req = h.last().sent.find((f) => f[0] === 'REQ');
  assert.ok(req, 'a REQ after open');
  return req[1] as string;
}

/** Advance the clock until the client makes a new socket, and return it (still closed). */
function nextSocket(h: ReturnType<typeof harness>): FakeSocket {
  const n = h.sockets.length;
  for (let i = 0; i < 600 && h.sockets.length === n; i++) h.clock.advance(1000);
  assert.ok(h.sockets.length > n, 'a new socket within 10 minutes');
  return h.last();
}

function allFramesReadOnly(sockets: FakeSocket[]): void {
  for (const s of sockets) for (const f of s.sent) assert.ok(f[0] === 'REQ' || f[0] === 'CLOSE', `frame ${String(f[0])}`);
}

test('it connects to the pinned Wavlake relay and asks for albums since the boot rewind', () => {
  const h = harness();
  const sub = started(h);
  assert.equal(h.last().url, 'wss://relay.wavlake.com');
  assert.equal(WAVLAKE_RELAY_URL, 'wss://relay.wavlake.com');
  assert.deepEqual(h.last().reqs(sub), [{ kinds: [34139], '#t': ['album'], since: NOW_S - 3600, limit: 100 }]);
  assert.ok(h.logs.some((l) => /connecting to wss:\/\/relay\.wavlake\.com/.test(l)));
  h.client.stop();
});

test('a valid album reaches onAlbum once; a replay of the same event does not', () => {
  const h = harness();
  const sub = started(h);
  const ev = albumEvent(UUID_A, NOW_S - 60);
  h.last().recv(['EVENT', sub, ev]);
  h.last().recv(['EVENT', sub, ev]);
  assert.equal(h.albums.length, 1);
  assert.equal(h.albums[0].uuid, UUID_A);
  h.client.stop();
});

test('a forged copy (same id, bad signature) sent first does not block the real event', () => {
  const h = harness();
  const sub = started(h);
  const forged = { ...GANGLIO, sig: (GANGLIO.sig[0] === '0' ? '1' : '0') + GANGLIO.sig.slice(1) };
  h.last().recv(['EVENT', sub, forged]);
  assert.equal(h.albums.length, 0);
  assert.ok(h.logs.some((l) => /drop .*bad signature/.test(l)));
  h.last().recv(['EVENT', sub, GANGLIO]);
  assert.equal(h.albums.length, 1);
  assert.equal(h.albums[0].uuid, '37503721-4c31-4ada-8b5d-be9d06744ce7');
  h.client.stop();
});

test('an older or equal version of an album is dropped; a newer one passes', () => {
  const h = harness();
  const sub = started(h);
  h.last().recv(['EVENT', sub, albumEvent(UUID_A, NOW_S - 100)]);
  h.last().recv(['EVENT', sub, albumEvent(UUID_A, NOW_S - 200, [['x', '1']])]);
  h.last().recv(['EVENT', sub, albumEvent(UUID_A, NOW_S - 100, [['x', '2']])]);
  assert.equal(h.albums.length, 1);
  h.last().recv(['EVENT', sub, albumEvent(UUID_A, NOW_S - 50)]);
  h.last().recv(['EVENT', sub, albumEvent(UUID_B, NOW_S - 300)]);
  assert.deepEqual(
    h.albums.map((a) => [a.uuid, a.createdAt]),
    [
      [UUID_A, NOW_S - 100],
      [UUID_A, NOW_S - 50],
      [UUID_B, NOW_S - 300],
    ]
  );
  h.client.stop();
});

test('events that fail the filter are dropped with a log line and reach nothing', () => {
  const h = harness();
  const sub = started(h);
  h.last().recv(['EVENT', sub, albumEvent(UUID_A, NOW_S, [], 36787)]);
  h.last().recv(['EVENT', sub, albumEvent('not-a-uuid', NOW_S)]);
  h.last().recv(['EVENT', sub, { nonsense: true }]);
  assert.equal(h.albums.length, 0);
  assert.equal(h.logs.filter((l) => /\[wavlake\] drop /.test(l)).length, 3);
  h.client.stop();
});

test('garbage from the relay never throws and never makes the client write', () => {
  const h = harness();
  const sub = started(h);
  const s = h.last();
  const junk: unknown[] = [
    'not json',
    '{"a":1}',
    '[]',
    '[1,2,3]',
    ['EVENT'],
    ['EVENT', 'someone-else', albumEvent(UUID_A, NOW_S)],
    ['EVENT', sub, null],
    ['EOSE'],
    ['EOSE', 'unknown-sub'],
    ['NOTICE', 'hello\nworld'],
    ['NOTICE', { x: 1 }],
    ['AUTH', 'challenge-string'],
    ['OK', 'id', true, ''],
    ['COUNT', sub, { count: 3 }],
    'x'.repeat(300_000),
  ];
  for (const m of junk) assert.doesNotThrow(() => s.recv(m));
  assert.doesNotThrow(() => s.onmessage?.({ data: new Uint8Array([1, 2, 3]) }));
  assert.doesNotThrow(() => s.onmessage?.({ data: undefined }));
  assert.equal(h.albums.length, 0, 'the event on a foreign subscription id is ignored');
  allFramesReadOnly(h.sockets);
  assert.ok(!h.logs.some((l) => l.includes('\n')), 'no raw newline from the relay reaches the logs');
  h.client.stop();
});

test('only REQ and CLOSE frames are ever sent, across reconnects, paging and heartbeats', () => {
  const h = harness();
  const sub = started(h);
  for (let i = 0; i < 100; i++) h.last().recv(['EVENT', sub, albumEvent(UUID_A.slice(0, -3) + String(100 + i), NOW_S - 1000 - i)]);
  h.last().recv(['EOSE', sub]);
  const page = h.last().sent.find((f) => f[0] === 'REQ' && f[1] !== sub);
  assert.ok(page);
  h.last().recv(['EOSE', page[1]]);
  h.last().recv(['AUTH', 'challenge']);
  h.clock.advance(6 * 60_000);
  h.last().drop();
  h.clock.advance(10 * 60_000);
  h.last().open();
  assert.ok(h.sockets.length >= 2);
  allFramesReadOnly(h.sockets);
  h.client.stop();
});

test('a drop logs one line and reconnects with backoff; each attempt logs a line', () => {
  const h = harness();
  started(h);
  h.last().drop(1006);
  assert.ok(h.logs.some((l) => /closed \(code 1006\).*reconnect #1 in \d+s/.test(l)), h.logs.join('\n'));
  assert.equal(h.sockets.length, 1);
  h.clock.advance(1000);
  assert.equal(h.sockets.length, 2);
  // A second failure in a row waits longer than the first.
  h.last().drop(1006);
  h.clock.advance(1000);
  assert.equal(h.sockets.length, 2, 'the second wait is longer than 1 s');
  h.clock.advance(5_000);
  assert.equal(h.sockets.length, 3);
  assert.equal(h.logs.filter((l) => /connecting to /.test(l)).length, 3);
  h.client.stop();
});

test('the backoff grows to at most 5 minutes and resets after a healthy catch-up', () => {
  const h = harness();
  h.client.start();
  h.clock.advance(2 * 60 * 60_000); // two hours in which no socket ever opens
  const waits = h.logs
    .map((l) => l.match(/reconnect #\d+ in (\d+)s/)?.[1])
    .filter((x): x is string => x !== undefined)
    .map(Number);
  assert.ok(waits.length > 10, `${waits.length} reconnects`);
  assert.ok(Math.max(...waits) <= 300, `longest wait ${Math.max(...waits)}s`);
  assert.ok(Math.max(...waits) >= 150, 'the wait grew');
  const s = nextSocket(h);
  s.open();
  s.recv(['EOSE', s.sent[0][1]]);
  s.drop();
  const lastWait = Number(h.logs[h.logs.length - 1].match(/in (\d+)s/)?.[1]);
  assert.ok(lastWait <= 1, `after a catch-up the wait is short again (${lastWait}s)`);
  h.client.stop();
});

test('a connect that throws is logged and retried, and never escapes', () => {
  let calls = 0;
  const sockets: FakeSocket[] = [];
  const h = harness((url) => {
    calls++;
    if (calls <= 2) throw new Error('boom');
    const s = new FakeSocket(url);
    sockets.push(s);
    return s;
  });
  assert.doesNotThrow(() => h.client.start());
  h.clock.advance(3000);
  assert.equal(calls, 3);
  assert.equal(sockets.length, 1);
  assert.ok(h.logs.some((l) => /boom/.test(l)));
  h.client.stop();
});

test('an onAlbum that throws does not stop the client', () => {
  const clock = new FakeClock();
  const sockets: FakeSocket[] = [];
  const logs: string[] = [];
  let calls = 0;
  const client = new WavlakeRelayClient({
    onAlbum: () => {
      calls++;
      throw new Error('downstream');
    },
    connect: (url) => {
      const s = new FakeSocket(url);
      sockets.push(s);
      return s;
    },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    log: (m) => logs.push(m),
  });
  client.start();
  sockets[0].open();
  const sub = sockets[0].sent[0][1] as string;
  assert.doesNotThrow(() => sockets[0].recv(['EVENT', sub, albumEvent(UUID_A, NOW_S)]));
  assert.doesNotThrow(() => sockets[0].recv(['EVENT', sub, albumEvent(UUID_B, NOW_S)]));
  assert.equal(calls, 2);
  assert.equal(sockets.length, 1, 'no reconnect for a downstream error');
  client.stop();
});

test('no open within 30 s closes the socket and reconnects', () => {
  const h = harness();
  h.client.start();
  h.clock.advance(30_000);
  assert.ok(h.sockets[0].closed);
  assert.ok(h.logs.some((l) => /open timeout/.test(l)));
  h.clock.advance(1000);
  assert.equal(h.sockets.length, 2);
  h.client.stop();
});

test('the relay CLOSED on the album subscription makes it reconnect', () => {
  const h = harness();
  const sub = started(h);
  h.last().recv(['CLOSED', sub, 'error: shutting down']);
  assert.ok(h.sockets[0].closed);
  h.clock.advance(1000);
  assert.equal(h.sockets.length, 2);
  h.client.stop();
});

// ---- since / catch-up ----

function sinceOfLastReq(h: ReturnType<typeof harness>): number {
  const reqs = h.last().reqs();
  return reqs[0].since as number;
}

test('a drop before EOSE keeps the boot since: nothing was confirmed', () => {
  const h = harness();
  const sub = started(h);
  h.last().recv(['EVENT', sub, albumEvent(UUID_A, NOW_S - 10)]);
  h.clock.advance(20_000);
  h.last().drop();
  nextSocket(h).open();
  assert.equal(sinceOfLastReq(h), NOW_S - 3600);
  h.client.stop();
});

test('after EOSE a reconnect starts 900 s before the REQ that caught up', () => {
  const h = harness();
  const sub = started(h);
  h.last().recv(['EOSE', sub]);
  h.clock.advance(2 * 60_000);
  h.last().drop();
  h.clock.advance(1000);
  h.last().open();
  assert.equal(sinceOfLastReq(h), NOW_S - 900);
  h.client.stop();
});

test('a heartbeat that answers moves the since forward; a live event cannot push it past now', () => {
  const h = harness();
  const sub = started(h);
  h.last().recv(['EOSE', sub]);
  h.clock.advance(5 * 60_000);
  const hb = h.last().sent.find((f) => f[0] === 'REQ' && f[1] !== sub);
  assert.ok(hb, 'a heartbeat REQ after 5 minutes');
  assert.deepEqual(hb[2], { ids: ['0'.repeat(64)], limit: 1 });
  h.last().recv(['EOSE', hb[1]]);
  assert.ok(h.last().sent.some((f) => f[0] === 'CLOSE' && f[1] === hb[1]));
  // A verified live event a little in the future (the relay allows 900 s) must not move the since past now.
  h.last().recv(['EVENT', sub, albumEvent(UUID_A, NOW_S + 300 + 600)]);
  assert.equal(h.albums.length, 1);
  h.last().drop();
  h.clock.advance(1000);
  h.last().open();
  assert.equal(sinceOfLastReq(h), NOW_S + 300 - 900);
  assert.ok(sinceOfLastReq(h) <= h.clock.now() / 1000);
  h.client.stop();
});

test('a heartbeat with no answer in 60 s closes the socket and reconnects', () => {
  const h = harness();
  const sub = started(h);
  h.last().recv(['EOSE', sub]);
  h.clock.advance(5 * 60_000 + 60_000);
  assert.ok(h.sockets[0].closed);
  assert.ok(h.logs.some((l) => /heartbeat/.test(l)));
  h.clock.advance(1000);
  assert.equal(h.sockets.length, 2);
  h.client.stop();
});

test('after a long outage the catch-up is capped at 24 hours', () => {
  const h = harness();
  const sub = started(h);
  h.last().recv(['EOSE', sub]);
  h.last().drop();
  h.clock.advance(3 * 24 * 60 * 60_000); // 3 days in which no socket opens
  nextSocket(h).open();
  const nowS = h.clock.now() / 1000;
  assert.equal(sinceOfLastReq(h), nowS - 86_400);
  h.client.stop();
});

test('no EOSE within 60 s of a REQ closes the socket and reconnects', () => {
  const h = harness();
  started(h);
  h.clock.advance(60_000);
  assert.ok(h.sockets[0].closed);
  assert.ok(h.logs.some((l) => /no EOSE/.test(l)));
  nextSocket(h);
  h.client.stop();
});

test('a full page of stored events pages back with until until the since is reached', () => {
  const h = harness();
  const sub = started(h);
  const since = NOW_S - 3600;
  // 100 stored events (the relay's max_limit), newest first.
  for (let i = 0; i < 100; i++) {
    const uuid = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    h.last().recv(['EVENT', sub, albumEvent(uuid, NOW_S - 10 - i * 10)]);
  }
  h.last().recv(['EOSE', sub]);
  const oldest = NOW_S - 10 - 99 * 10;
  const page1 = h.last().sent.filter((f) => f[0] === 'REQ' && f[1] !== sub);
  assert.equal(page1.length, 1);
  const pageSub = page1[0][1] as string;
  assert.deepEqual(page1[0][2], { kinds: [34139], '#t': ['album'], since, until: oldest, limit: 100 });
  // The page holds 3 older events (and the boundary one again, deduped by id).
  h.last().recv(['EVENT', pageSub, albumEvent(`00000000-0000-4000-8000-${String(99).padStart(12, '0')}`, oldest)]);
  for (let i = 0; i < 3; i++) {
    const uuid = `00000000-0000-4000-9000-${String(i).padStart(12, '0')}`;
    h.last().recv(['EVENT', pageSub, albumEvent(uuid, oldest - 5 - i)]);
  }
  h.last().recv(['EOSE', pageSub]);
  assert.ok(h.last().sent.some((f) => f[0] === 'CLOSE' && f[1] === pageSub));
  assert.equal(h.last().sent.filter((f) => f[0] === 'REQ' && f[1] === pageSub).length, 1, 'a short page ends the paging');
  assert.equal(h.albums.length, 103);
  // Caught up: the next since is the main REQ time minus 900 s.
  h.last().drop();
  h.clock.advance(1000);
  h.last().open();
  assert.equal(sinceOfLastReq(h), NOW_S - 900);
  h.client.stop();
});

test('a drop during paging keeps the old since', () => {
  const h = harness();
  const sub = started(h);
  for (let i = 0; i < 100; i++) {
    const uuid = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    h.last().recv(['EVENT', sub, albumEvent(uuid, NOW_S - 10 - i)]);
  }
  h.last().recv(['EOSE', sub]);
  h.last().drop();
  h.clock.advance(1000);
  h.last().open();
  assert.equal(sinceOfLastReq(h), NOW_S - 3600);
  h.client.stop();
});

test('stop() closes the socket and leaves no timer running', () => {
  const h = harness();
  const sub = started(h);
  h.last().recv(['EOSE', sub]);
  h.client.stop();
  assert.ok(h.last().closed);
  assert.equal(h.clock.pending(), 0);
  h.last().drop();
  h.clock.advance(60 * 60_000);
  assert.equal(h.sockets.length, 1, 'no reconnect after stop');
});

test('no consumer source can sign a Nostr event (read-only by construction)', async () => {
  const { readdirSync, readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const src = join(__dirname, '..', 'src');
  const signing = /schnorr\s*\.\s*sign\b|getPublicKey|secretKey|nsec1/;
  const offenders = readdirSync(src)
    .filter((n) => n.endsWith('.ts') && !n.endsWith('.test.ts') && !n.endsWith('.test-helper.ts'))
    .filter((n) => signing.test(readFileSync(join(src, n), 'utf8')));
  assert.deepEqual(offenders, []);
});

test('an event more than 900 s in the future is dropped, so it cannot hide the real versions', () => {
  const h = harness();
  const sub = started(h);
  h.last().recv(['EVENT', sub, albumEvent(UUID_A, NOW_S + 3600)]);
  assert.equal(h.albums.length, 0);
  assert.ok(h.logs.some((l) => /future/.test(l)));
  h.last().recv(['EVENT', sub, albumEvent(UUID_A, NOW_S - 60)]);
  assert.equal(h.albums.length, 1, 'the real version still passes');
  h.client.stop();
});

test('the same d from another key is another address: one key cannot hide the other', () => {
  const h = harness();
  const sub = started(h);
  const other = signEvent(
    { created_at: NOW_S - 10, kind: 34139, tags: [['d', UUID_A], ['title', 'Other'], ['t', 'album']], content: '' },
    '22'.repeat(32)
  );
  h.last().recv(['EVENT', sub, albumEvent(UUID_A, NOW_S - 5)]);
  h.last().recv(['EVENT', sub, other]);
  assert.equal(h.albums.length, 2);
  assert.notEqual(h.albums[0].pubkey, h.albums[1].pubkey);
  h.client.stop();
});

test('a REQ that cannot be sent on open: no "connected" line, and a reconnect follows', () => {
  const made: FakeSocket[] = [];
  const h = harness((url) => {
    const s = new FakeSocket(url);
    if (made.length === 0) {
      s.send = () => {
        throw new Error('socket not writable');
      };
    }
    made.push(s);
    return s;
  });
  h.client.start();
  made[0].open();
  assert.ok(!h.logs.some((l) => /connected;/.test(l)), JSON.stringify(h.logs));
  assert.ok(h.logs.some((l) => /send failed/.test(l)));
  for (let i = 0; i < 600 && made.length === 1; i++) h.clock.advance(1000);
  assert.equal(made.length, 2, 'a new socket');
  made[1].open();
  assert.ok(h.logs.some((l) => /connected;/.test(l)));
  h.client.stop();
});
