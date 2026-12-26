// Run: npm test (compiles, then node --test over dist)
import test from 'node:test';
import assert from 'node:assert/strict';
import { albumFeedUrl, albumFromEvent, naddrNames } from './wavlake-album.js';
import { GANGLIO, GANGLIO_FEED_URL, MAKE_MY_DAY, TEST_PUBKEY, albumEvent, signEvent } from './nostr.test-helper.js';

const UUID = '0b1c2d3e-4f50-4a61-8b72-93a4b5c6d7e8';
const T = 1797451442;

function copy<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

function dropReason(raw: unknown): string {
  const v = albumFromEvent(raw);
  assert.equal(v.ok, false, 'expected a drop');
  return v.ok ? '' : v.reason;
}

test('the real Ganglio event is an album, with the naddr URL of its real redirect', () => {
  const v = albumFromEvent(copy(GANGLIO));
  assert.ok(v.ok, v.ok ? '' : v.reason);
  assert.equal(v.album.uuid, '37503721-4c31-4ada-8b5d-be9d06744ce7');
  assert.equal(v.album.pubkey, 'ab7993a19064bce564ff76f603191ec1c7d67773391d1fc17f9c0908bed5bb2f');
  assert.equal(v.album.eventId, '0d56acebc9820f93c05f35df28b1b8a1a96f5144a5ed834ad69ed67c8059fcc2');
  assert.equal(v.album.createdAt, 1797451442);
  assert.equal(v.album.title, 'Ganglio');
  assert.equal(v.album.feedUrl, GANGLIO_FEED_URL);
});

test('albumFeedUrl equals a second real redirect (another artist key)', () => {
  assert.equal(albumFeedUrl(MAKE_MY_DAY.pubkey, MAKE_MY_DAY.uuid), MAKE_MY_DAY.feedUrl);
});

test('an album signed by any key is accepted: Wavlake albums carry the artist key', () => {
  const v = albumFromEvent(albumEvent(UUID, T));
  assert.ok(v.ok);
  assert.equal(v.album.pubkey, TEST_PUBKEY);
  assert.equal(v.album.uuid, UUID);
  assert.match(v.album.feedUrl, /^https:\/\/feeds\.wavlake\.com\/v1\/album\/naddr1[02-9ac-hj-np-z]+$/);
});

test('a wrong kind is dropped, even when signed', () => {
  assert.match(dropReason(albumEvent(UUID, T, [], 34140)), /kind/);
  assert.match(dropReason(albumEvent(UUID, T, [], 36787)), /kind/);
});

test('a kind 34139 without t=album (a playlist) is dropped', () => {
  const playlist = signEvent({ created_at: T, kind: 34139, tags: [['d', UUID], ['t', 'music']], content: '' });
  assert.match(dropReason(playlist), /t=album/);
  const caps = signEvent({ created_at: T, kind: 34139, tags: [['d', UUID], ['t', 'Album']], content: '' });
  assert.match(dropReason(caps), /t=album/);
  const valueOnly = signEvent({ created_at: T, kind: 34139, tags: [['d', UUID], ['album', 't']], content: '' });
  assert.match(dropReason(valueOnly), /t=album/);
});

test('a bad signature is dropped', () => {
  const ev = copy(GANGLIO) as { sig: string };
  ev.sig = (ev.sig[0] === '0' ? '1' : '0') + ev.sig.slice(1);
  assert.match(dropReason(ev), /signature/);
});

test('a changed field (the id no longer matches) is dropped', () => {
  const ev = copy(GANGLIO) as { content: string };
  ev.content = 'Someone else';
  assert.match(dropReason(ev), /id/);
  const ev2 = copy(GANGLIO) as { created_at: number };
  ev2.created_at += 1;
  assert.match(dropReason(ev2), /id/);
});

test('a signature from another key over the same id is dropped', () => {
  const mine = albumEvent(UUID, T);
  const ev = { ...mine, pubkey: GANGLIO.pubkey };
  assert.match(dropReason(ev), /id|signature/);
});

test('a d that is not a lowercase UUID never reaches a URL', () => {
  const bad = [
    '37503721-4C31-4ADA-8B5D-BE9D06744CE7',
    '37503721-4c31-4ada-8b5d-be9d06744ce7/../x',
    '37503721-4c31-4ada-8b5d-be9d06744ce7 ',
    '../../admin',
    'abc',
    '',
    '37503721-4c31-4ada-8b5d-be9d06744ce77',
    '37503721_4c31_4ada_8b5d_be9d06744ce7',
  ];
  for (const d of bad) assert.match(dropReason(albumEvent(d, T)), /d /, `d=${JSON.stringify(d)}`);
});

test('a missing d is dropped, and only the first d counts', () => {
  const noD = signEvent({ created_at: T, kind: 34139, tags: [['t', 'album']], content: '' });
  assert.match(dropReason(noD), /d /);
  const firstBad = signEvent({ created_at: T, kind: 34139, tags: [['d', 'x'], ['d', UUID], ['t', 'album']], content: '' });
  assert.match(dropReason(firstBad), /d /);
});

test('a malformed event shape is dropped', () => {
  const good = albumEvent(UUID, T);
  const cases: unknown[] = [
    null,
    'event',
    42,
    [good],
    { ...good, id: good.id.toUpperCase() },
    { ...good, pubkey: good.pubkey.slice(2) },
    { ...good, sig: undefined },
    { ...good, created_at: T + 0.5 },
    { ...good, created_at: String(T) },
    { ...good, kind: '34139' },
    { ...good, tags: [['d', UUID], ['t', 'album', 7]] },
    { ...good, tags: 'd' },
    { ...good, content: null },
  ];
  for (const c of cases) assert.match(dropReason(c), /malformed/, JSON.stringify(c)?.slice(0, 60));
});

test('a pubkey that is no curve point is dropped, not thrown', () => {
  const ev = albumEvent(UUID, T);
  // An x coordinate above the field prime: no valid BIP-340 key.
  assert.doesNotThrow(() => albumFromEvent({ ...ev, pubkey: 'f'.repeat(64) }));
  assert.equal(albumFromEvent({ ...ev, pubkey: 'f'.repeat(64) }).ok, false);
});

test('the podcast:guid comes from the i tag, and only when it is a UUID', () => {
  const g = albumFromEvent(copy(GANGLIO));
  assert.ok(g.ok);
  assert.equal(g.album.podcastGuid, '02b932db-2484-5761-915f-f53d17bd467f');
  const none = albumFromEvent(albumEvent(UUID, T));
  assert.ok(none.ok);
  assert.equal(none.album.podcastGuid, null);
  const upper = albumFromEvent(albumEvent(UUID, T, [['i', 'podcast:guid:02B932DB-2484-5761-915F-F53D17BD467F']]));
  assert.ok(upper.ok);
  assert.equal(upper.album.podcastGuid, '02b932db-2484-5761-915f-f53d17bd467f');
  for (const bad of ['podcast:guid:x&url=evil', 'podcast:guid:', 'podcast:item:guid:02b932db-2484-5761-915f-f53d17bd467f']) {
    const v = albumFromEvent(albumEvent(UUID, T, [['i', bad]]));
    assert.ok(v.ok, 'a bad i tag does not drop the album');
    assert.equal(v.album.podcastGuid, null, bad);
  }
});

test('naddrNames knows a release by its naddr, in any order of its parts, and nothing else', () => {
  const naddr = (url: string): string => url.split('/').at(-1) as string;
  const ganglio = { pubkey: GANGLIO.pubkey, uuid: '37503721-4c31-4ada-8b5d-be9d06744ce7' };
  assert.equal(naddrNames(naddr(GANGLIO_FEED_URL), ganglio), true);
  assert.equal(naddrNames(naddr(MAKE_MY_DAY.feedUrl), MAKE_MY_DAY), true);
  // "Hard Feelings", as Podcast Index holds it (2026-12-26): the kind first, then the author, then d.
  const hard = 'naddr1qvzqqqy9tvpzqlmcg90savymjth3hfzff538kyecgxq45458ljjmy33q3jm6qhl7qqjrsdpkx9jxydr994jxgdtp956rgde395uxgc3n95cnxdfsv56r2de5xgux2wkl6tt';
  const album = { pubkey: '7f78415f0eb09b92ef1ba4494d227b133841815a5687fca5b246208cb7a05ffe', uuid: '8461db4e-dd5a-4471-8db3-1350e457428e' };
  assert.equal(naddrNames(hard, album), true);
  assert.equal(naddrNames(hard, ganglio), false);
  assert.equal(naddrNames(hard, { ...album, pubkey: ganglio.pubkey }), false);
  assert.equal(naddrNames(hard.replace('6tt', '6tq'), album), false);
  for (const bad of ['', 'naddr1', 'naddr1qqqq', album.uuid]) assert.equal(naddrNames(bad, album), false, bad);
});
