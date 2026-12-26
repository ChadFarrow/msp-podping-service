// Run: npm test (compiles, then node --test over dist)
import test from 'node:test';
import assert from 'node:assert/strict';
import { blockKey, feedRecipients, indexRecipients, isMoved } from './wavlake-value.js';

const NODE = '02682b7c86f474d082fa9d274c3751291225448468691784c6f112187de975a8c2';
/** A feed as Wavlake writes it (2026-12-26), with `block` in the channel and `extra` before it. */
const feed = (block: string, extra = '', items = ''): string =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel><title><![CDATA[Genesis 2]]></title>${extra}${items}${block}</channel></rss>`;
const value = (...rows: string[]): string => `<podcast:value type="lightning" method="keysend">${rows.join('\n')}</podcast:value>`;
const ln = (address: string, split: number): string =>
  `<podcast:valueRecipient name="Artist" type="lnaddress" address="${address}" split="${split}"></podcast:valueRecipient>`;
const MOVED = value(ln('artist@example.com', 90), '<podcast:valueRecipient name="Wavlake" type="lnaddress" address="wavlake@wavlake.com" split="10" fee="true"/>');

test('the channel block of a moved feed gives its Lightning addresses and splits', () => {
  assert.deepEqual(feedRecipients(feed(MOVED)), [
    { type: 'lnaddress', address: 'artist@example.com', split: 90 },
    { type: 'lnaddress', address: 'wavlake@wavlake.com', split: 10 },
  ]);
});

test('a block in an item, a live item, a comment or CDATA is not the block of the channel', () => {
  const other = value(ln('other@example.com', 100));
  for (const extra of [`<item>${other}</item>`, `<podcast:liveItem status="live">${other}</podcast:liveItem>`, `<!-- ${other} -->`, `<description><![CDATA[<!-- ${other}]]></description>`]) {
    assert.deepEqual(feedRecipients(feed('', extra)), [], extra.slice(0, 30));
    assert.equal(feedRecipients(feed(MOVED, extra))?.[0].address, 'artist@example.com', extra.slice(0, 30));
  }
});

test('an entity in an address is decoded, also with single quotes', () => {
  const got = feedRecipients(feed(value(`<podcast:valueRecipient type='lnaddress' address='a&#43;b&amp;c@example.com' split='100'/>`)));
  assert.equal(got?.[0].address, 'a+b&c@example.com');
});

test('a text that is no whole feed, or a recipient with no address or split, gives null', () => {
  for (const bad of [
    '<html>Too many requests</html>',
    '',
    feed(MOVED).slice(0, -40),
    feed('<podcast:value type="lightning">'),
    feed('', '<!-- no end'),
    feed('', '<item><title>no end</title>'),
    feed(value('<podcast:valueRecipient type="lnaddress" split="90"/>')),
    feed(value('<podcast:valueRecipient type="lnaddress" address="a@example.com" split="x"/>')),
  ]) assert.equal(feedRecipients(bad), null, bad.slice(-60));
});

test('a hostile feed of 5 MB is read in one pass', () => {
  const started = performance.now();
  for (const unit of ['<item>', '<!--', '<podcast:value ', '<podcast:value><podcast:valueRecipient ', "<podcast:value a='", '<podcast:value>']) {
    const text = unit.repeat(Math.floor((5 * 1024 * 1024) / unit.length));
    feedRecipients(feed('', text));
    // Nothing after it, so also no `>` that ends the last tag.
    feedRecipients(`<rss ></channel>${text}`);
  }
  assert.ok(performance.now() - started < 5000);
});

test('a Podcast Index block is read from the JSON text of the batch call and from an object, without its own 1 % row', () => {
  const v = {
    model: { type: 'lightning', method: 'keysend' },
    destinations: [
      { name: 'Wavlake', type: 'lnaddress', address: 'wavlake@wavlake.com', split: 10, fee: true },
      { name: 'Artist', type: 'lnaddress', address: 'artist@example.com', split: 90 },
      { name: 'Podcastindex.org', type: 'lnaddress', address: 'podcastindex@getalby.com', split: 1, fee: true },
    ],
  };
  for (const raw of [v, JSON.stringify(v)]) {
    assert.equal(blockKey(indexRecipients(raw)!), blockKey(feedRecipients(feed(MOVED))!));
  }
  assert.deepEqual(indexRecipients(null), []);
  assert.deepEqual(indexRecipients({ model: {} }), []);
  assert.equal(indexRecipients('{not json'), null);
  assert.equal(indexRecipients({ destinations: [null] }), null);
});

test('moved means Lightning addresses and no node; the 1 % row does not make an old block look moved', () => {
  const old = indexRecipients({
    destinations: [
      { type: 'node', address: NODE, split: 100 },
      { type: 'lnaddress', address: 'podcastindex@getalby.com', split: 1 },
    ],
  })!;
  assert.equal(isMoved(old), false);
  assert.equal(isMoved(feedRecipients(feed(MOVED))!), true);
  assert.equal(isMoved([{ type: 'node', address: NODE, split: 50 }, { type: 'lnaddress', address: 'a@example.com', split: 50 }]), false);
  assert.equal(isMoved([]), false);
});

test('another address or another split is another block; another order is not', () => {
  const a = [{ type: 'lnaddress', address: 'a@example.com', split: 90 }, { type: 'lnaddress', address: 'w@example.com', split: 10 }];
  assert.equal(blockKey(a), blockKey([...a].reverse()));
  assert.notEqual(blockKey(a), blockKey([{ ...a[0], address: 'b@example.com' }, a[1]]));
  assert.notEqual(blockKey(a), blockKey([{ ...a[0], split: 80 }, a[1]]));
});
