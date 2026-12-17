/**
 * NIP-01 events: a strict shape check, the id, and the BIP-340 signature.
 *
 * The consumer only READS Nostr: this module verifies, it never signs, and no
 * production source holds a secret key (a test scans for one; the throwaway
 * key of the tests is in nostr.test-helper.ts).
 * Pure apart from the hash and the curve math, so it is tested without a relay.
 */
import { createHash } from 'node:crypto';
import { schnorr } from '@noble/curves/secp256k1.js';
import { hexToBytes } from '@noble/curves/utils.js';

export interface NostrEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}

const HEX64 = /^[0-9a-f]{64}$/;
const HEX128 = /^[0-9a-f]{128}$/;

/**
 * The event as NIP-01 defines it, or null when any field is off: lowercase hex
 * id, pubkey and sig of the right length, integer created_at and kind, tags as
 * arrays of strings, a string content. Returns a fresh object with only those
 * fields, so nothing else from the relay's JSON travels on.
 */
export function parseEventShape(raw: unknown): NostrEvent | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const e = raw as Record<string, unknown>;
  const { id, pubkey, created_at, kind, tags, content, sig } = e;
  if (typeof id !== 'string' || !HEX64.test(id)) return null;
  if (typeof pubkey !== 'string' || !HEX64.test(pubkey)) return null;
  if (typeof sig !== 'string' || !HEX128.test(sig)) return null;
  if (typeof created_at !== 'number' || !Number.isSafeInteger(created_at) || created_at < 0) return null;
  if (typeof kind !== 'number' || !Number.isSafeInteger(kind) || kind < 0 || kind > 65535) return null;
  if (typeof content !== 'string') return null;
  if (!Array.isArray(tags)) return null;
  const outTags: string[][] = [];
  for (const tag of tags) {
    if (!Array.isArray(tag) || !tag.every((x) => typeof x === 'string')) return null;
    outTags.push([...(tag as string[])]);
  }
  return { id, pubkey, created_at, kind, tags: outTags, content, sig };
}

/** NIP-01: sha256 of the JSON array [0, pubkey, created_at, kind, tags, content], as hex. */
export function computeEventId(e: Omit<NostrEvent, 'id' | 'sig'>): string {
  const serial = JSON.stringify([0, e.pubkey, e.created_at, e.kind, e.tags, e.content]);
  return createHash('sha256').update(serial, 'utf8').digest('hex');
}

export type Verification = 'ok' | 'bad id' | 'bad signature';

/** The id must be the hash of the fields, and the signature must be the pubkey's over that id. */
export function verifyEvent(e: NostrEvent): Verification {
  if (computeEventId(e) !== e.id) return 'bad id';
  try {
    return schnorr.verify(hexToBytes(e.sig), hexToBytes(e.id), hexToBytes(e.pubkey)) ? 'ok' : 'bad signature';
  } catch {
    // A pubkey that is no curve point throws in the library: a bad signature all the same.
    return 'bad signature';
  }
}
