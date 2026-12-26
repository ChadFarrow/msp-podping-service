/**
 * The payment block of an album: read from its live feed (XML) and from a Podcast Index
 * answer, in one form, so that the weekly check (wavlake-weekly.ts) can compare the two.
 *
 * Only the channel's block counts: Wavlake writes no block in its items. The XML is outside
 * text of up to MAX_FEED_BYTES, so every step is one pass over it (indexOf, or a regular
 * expression with nothing to backtrack into). A feed that does not read cleanly gives null,
 * and the caller sends nothing for it.
 */

export interface Recipient {
  type: string;
  address: string;
  split: number;
}

/** Podcast Index adds this 1 % row to the block in some of its answers; no feed has it. */
const PI_OWN_ADDRESS = 'podcastindex@getalby.com';

/** Remove each `open` … `close` part. null when one has no end. */
function cut(s: string, open: RegExp, close: (opener: string) => string): string | null {
  let out = '';
  let from = 0;
  open.lastIndex = 0;
  for (let m = open.exec(s); m; m = open.exec(s)) {
    const closer = close(m[0]);
    const end = s.indexOf(closer, m.index + m[0].length);
    if (end < 0) return null;
    out += s.slice(from, m.index);
    from = end + closer.length;
    open.lastIndex = from;
  }
  return out + s.slice(from);
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decode(s: string): string {
  return s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|amp|lt|gt|quot|apos);/gi, (all, e: string) => {
    const name = e.toLowerCase();
    if (name[0] !== '#') return ENTITIES[name];
    const n = name[1] === 'x' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : all;
  });
}

function attributes(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/\s([\w:.-]+)=(?:"([^"]*)"|'([^']*)')/g)) out[m[1]] = decode(m[2] ?? m[3]).trim();
  return out;
}

/**
 * The recipients of the channel's Lightning block in a feed. [] when the channel has no such
 * block, null when the text is no readable feed.
 */
export function feedRecipients(xml: string): Recipient[] | null {
  // Comments and CDATA first, in one pass: their text can hold anything, also tags.
  const plain = cut(xml, /<!--|<!\[CDATA\[/g, (o) => (o === '<!--' ? '-->' : ']]>'));
  if (plain === null || !/<rss[\s>]/.test(plain) || !plain.includes('</channel>')) return null;
  const channel = cut(plain, /<(?:item|podcast:liveItem)(?=[\s>])/g, (o) => `</${o.slice(1)}>`);
  if (channel === null) return null;

  // No raw `<` can stand in a tag: without it here, many tags with no end take quadratic time.
  const open = /<podcast:value(?=[\s>])[^<>]*>/g;
  for (let m = open.exec(channel); m; m = open.exec(channel)) {
    const end = channel.indexOf('</podcast:value>', open.lastIndex);
    if (end < 0) return null;
    const inner = channel.slice(open.lastIndex, end);
    open.lastIndex = end;
    if ((attributes(m[0]).type ?? 'lightning') !== 'lightning') continue;
    const out: Recipient[] = [];
    for (const tag of inner.split('<podcast:valueRecipient').slice(1)) {
      const a = attributes(tag);
      const split = Number(a.split);
      if (!a.type || !a.address || !a.split || !Number.isFinite(split)) return null;
      out.push({ type: a.type, address: a.address, split });
    }
    return out;
  }
  return [];
}

/**
 * The recipients in a Podcast Index feed: `valueBlock` (a JSON text, podcasts/batch/byguid) or
 * `value` (an object, the calls for one feed). [] when it holds no block, null when the block
 * cannot be read.
 */
export function indexRecipients(raw: unknown): Recipient[] | null {
  if (raw === null || raw === undefined || raw === '') return [];
  let v: unknown = raw;
  if (typeof v === 'string') {
    try {
      v = JSON.parse(v);
    } catch {
      return null;
    }
  }
  if (v === null) return [];
  const rows = (v as { destinations?: unknown }).destinations;
  if (rows === undefined || rows === null) return [];
  if (!Array.isArray(rows)) return null;
  const out: Recipient[] = [];
  for (const r of rows as ({ type?: unknown; address?: unknown; split?: unknown } | null)[]) {
    if (typeof r?.address !== 'string') return null;
    if (r.address === PI_OWN_ADDRESS) continue;
    out.push({ type: String(r.type ?? ''), address: r.address.trim(), split: Number(r.split) });
  }
  return out;
}

/** A moved album: Lightning addresses, and no keysend node any more. */
export function isMoved(rs: Recipient[]): boolean {
  return rs.some((r) => r.type === 'lnaddress') && !rs.some((r) => r.type === 'node');
}

/** The same text for the same recipients, in any order. */
export function blockKey(rs: Recipient[]): string {
  return JSON.stringify(rs.map((r) => [r.type, r.address, r.split]).sort((a, b) => (String(a) < String(b) ? -1 : 1)));
}
