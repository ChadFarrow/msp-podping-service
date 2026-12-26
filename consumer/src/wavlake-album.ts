/**
 * Which Wavlake relay events are album releases, and the feed URL of each.
 *
 * Wavlake publishes each release as an addressable event on its own relay: kind
 * 34139 with ["t","album"] (a 34139 without it is a listener playlist; 36787 is a
 * track). The relay takes music only through Wavlake's publish API, which issues
 * the release's `d` UUID to the signer; a moved release keeps its old album id
 * there (the one in https://wavlake.com/feed/music/<uuid>). Each release is signed
 * by its ARTIST's own key, so there is no single Wavlake key to pin: the trust
 * anchor is the pinned relay URL (wavlake-relay.ts), and this module re-checks
 * every event itself: shape, kind, t=album, a strict UUID `d`, the id and the
 * signature. Only then is `d` put in a URL.
 *
 * The feed URL is the naddr form that Wavlake's redirect gives:
 * https://feeds.wavlake.com/v1/album/naddr1… (NIP-19: identifier = d, author =
 * pubkey, kind = 34139, no relay hint). stablekraft-app's lookup ladder finds a
 * row stored under any older Wavlake URL by the UUID inside it (rung
 * `wavlake-naddr`), and a row stored under this naddr URL by an exact match.
 */
import { parseEventShape, verifyEvent } from './nostr-event.js';

export const WAVLAKE_ALBUM_KIND = 34139;
const FEED_BASE = 'https://feeds.wavlake.com/v1/album/';
const ALBUM_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const GUID_TAG = /^podcast:guid:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

export interface WavlakeAlbum {
  /** The release's `d` tag: a lowercase UUID. */
  uuid: string;
  pubkey: string;
  eventId: string;
  /** The event's created_at, in Unix seconds. */
  createdAt: number;
  /** The first `title` tag, for the logs only. Untrusted text: print it with logText(). */
  title: string;
  feedUrl: string;
  /**
   * The feed's podcast:guid from the `["i","podcast:guid:<guid>"]` tag, lowercase, or null
   * when the tag is missing or not a UUID. Used to find the feed in Podcast Index.
   */
  podcastGuid: string | null;
}

export type AlbumVerdict = { ok: true; album: WavlakeAlbum } | { ok: false; reason: string };

/** Keep a relay event only when it is a valid, signed Wavlake album release. */
export function albumFromEvent(raw: unknown): AlbumVerdict {
  const e = parseEventShape(raw);
  if (!e) return { ok: false, reason: 'malformed event' };
  if (e.kind !== WAVLAKE_ALBUM_KIND) return { ok: false, reason: `kind ${e.kind}, not ${WAVLAKE_ALBUM_KIND}` };
  if (!e.tags.some((t) => t[0] === 't' && t[1] === 'album')) return { ok: false, reason: 'no t=album tag' };
  // An addressable event's address uses its first d tag.
  const uuid = e.tags.find((t) => t[0] === 'd')?.[1];
  if (uuid === undefined || !ALBUM_UUID.test(uuid)) return { ok: false, reason: 'd is not a lowercase UUID' };
  // Checked last: the most expensive step, after every cheap one passed.
  const verification = verifyEvent(e);
  if (verification !== 'ok') return { ok: false, reason: verification };
  const title = e.tags.find((t) => t[0] === 'title')?.[1] ?? '';
  const guidTag = e.tags.find((t) => t[0] === 'i' && t[1]?.toLowerCase().startsWith('podcast:guid:'))?.[1];
  const podcastGuid = guidTag?.match(GUID_TAG)?.[1].toLowerCase() ?? null;
  return {
    ok: true,
    album: {
      uuid,
      pubkey: e.pubkey,
      eventId: e.id,
      createdAt: e.created_at,
      title,
      feedUrl: albumFeedUrl(e.pubkey, uuid),
      podcastGuid,
    },
  };
}

/** https://feeds.wavlake.com/v1/album/<naddr> for a release. The caller has checked both values. */
export function albumFeedUrl(pubkey: string, uuid: string): string {
  return FEED_BASE + naddrEncode(WAVLAKE_ALBUM_KIND, pubkey, uuid);
}

/** NIP-19 naddr, TLVs in the order nostr-tools writes them: 0 identifier, 2 author, 3 kind (no 1 relay). */
export function naddrEncode(kind: number, pubkeyHex: string, identifier: string): string {
  const id = Buffer.from(identifier, 'utf8');
  if (id.length > 255) throw new Error('naddr identifier too long');
  const kindBytes = Buffer.alloc(4);
  kindBytes.writeUInt32BE(kind);
  const tlv = Buffer.concat([
    Buffer.from([0, id.length]),
    id,
    Buffer.from([2, 32]),
    Buffer.from(pubkeyHex, 'hex'),
    Buffer.from([3, 4]),
    kindBytes,
  ]);
  return bech32Encode('naddr', tlv);
}

/**
 * True when `naddr` names this release: its kind, author and `d`, in whatever order its TLVs stand
 * (one feed in Podcast Index has the kind first, 2026-12-26). The checksum must be right.
 */
export function naddrNames(naddr: string, album: Pick<WavlakeAlbum, 'pubkey' | 'uuid'>): boolean {
  if (!naddr.startsWith('naddr1') || naddr.length > 1000) return false;
  const words = [...naddr.slice(6)].map((c) => CHARSET.indexOf(c));
  if (words.length < 6 || words.includes(-1) || polymod([...hrpExpand('naddr'), ...words]) !== 1) return false;
  const bytes: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const w of words.slice(0, -6)) {
    acc = ((acc << 5) | w) & 0xfff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((acc >> bits) & 0xff);
    }
  }
  const tlv = new Map<number, string>();
  for (let i = 0; i + 2 <= bytes.length; i += 2 + bytes[i + 1]) {
    // The first of each type counts; only a relay hint (type 1) can come more than once.
    if (!tlv.has(bytes[i])) tlv.set(bytes[i], Buffer.from(bytes.slice(i + 2, i + 2 + bytes[i + 1])).toString('hex'));
  }
  return (
    tlv.get(0) === Buffer.from(album.uuid, 'utf8').toString('hex') &&
    tlv.get(2) === album.pubkey &&
    tlv.get(3) === WAVLAKE_ALBUM_KIND.toString(16).padStart(8, '0')
  );
}

// ---- bech32 (BIP-173), without the 90-character limit, as NIP-19 uses it ----

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GENERATOR = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function polymod(values: number[]): number {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GENERATOR[i];
  }
  return chk;
}

function hrpExpand(hrp: string): number[] {
  const codes = [...hrp].map((c) => c.charCodeAt(0));
  return [...codes.map((c) => c >> 5), 0, ...codes.map((c) => c & 31)];
}

/** 8-bit bytes to 5-bit words, the last word zero-padded. */
function toWords(bytes: Uint8Array): number[] {
  const out: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const b of bytes) {
    acc = ((acc << 8) | b) & 0xfff;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out.push((acc >> bits) & 31);
    }
  }
  if (bits > 0) out.push((acc << (5 - bits)) & 31);
  return out;
}

function bech32Encode(hrp: string, bytes: Uint8Array): string {
  const words = toWords(bytes);
  const mod = polymod([...hrpExpand(hrp), ...words, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = [0, 1, 2, 3, 4, 5].map((i) => (mod >>> (5 * (5 - i))) & 31);
  return hrp + '1' + [...words, ...checksum].map((w) => CHARSET[w]).join('');
}
