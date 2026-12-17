// Test data and helpers for the Nostr tests. Not a test file itself (the
// node --test glob is *.test.js), and nothing outside the tests imports it.
// It signs events with a throwaway test key: production code never signs.
import { createHash } from 'node:crypto';
import { schnorr } from '@noble/curves/secp256k1.js';
import { bytesToHex, hexToBytes } from '@noble/curves/utils.js';

/**
 * A real release event from wss://relay.wavlake.com, read on 2026-12-17:
 * "Ganglio" by Emilio Sbarra, kind 34139 with t=album, signed by the artist's key.
 */
export const GANGLIO = {"content":"Emilio Sbarra","created_at":1797451442,"id":"0d56acebc9820f93c05f35df28b1b8a1a96f5144a5ed834ad69ed67c8059fcc2","kind":34139,"pubkey":"ab7993a19064bce564ff76f603191ec1c7d67773391d1fc17f9c0908bed5bb2f","sig":"f8bd4833dbed8d2752ac1e039191acad1fc404f1283dc7b9e96c409d4986faa4ca76c6546b43438e734c24085f49bb7920bd6b9e129e120ad788bb40bd7f94b7","tags":[["d","37503721-4c31-4ada-8b5d-be9d06744ce7"],["title","Ganglio"],["t","album"],["alt","Album: Ganglio by Emilio Sbarra"],["h","ac4c311754e918ab9d992e93fe9f8042"],["artist","Emilio Sbarra"],["a","36787:ab7993a19064bce564ff76f603191ec1c7d67773391d1fc17f9c0908bed5bb2f:0031a8d1-5365-4113-ac26-8110326cff40",""],["a","36787:ab7993a19064bce564ff76f603191ec1c7d67773391d1fc17f9c0908bed5bb2f:0bf90eef-a420-493c-a2d1-698cbcf3f63a",""],["a","36787:ab7993a19064bce564ff76f603191ec1c7d67773391d1fc17f9c0908bed5bb2f:69ca2c87-7268-41a4-8759-133775f850b0",""],["a","36787:ab7993a19064bce564ff76f603191ec1c7d67773391d1fc17f9c0908bed5bb2f:92e897ea-f257-489e-b835-4be37f312ade",""],["a","36787:ab7993a19064bce564ff76f603191ec1c7d67773391d1fc17f9c0908bed5bb2f:fb938c10-797f-4d6a-93d1-b49c8db3ac2b",""],["a","36787:ab7993a19064bce564ff76f603191ec1c7d67773391d1fc17f9c0908bed5bb2f:29978244-2e5d-49d6-9005-2decfa2875f9",""],["a","36787:ab7993a19064bce564ff76f603191ec1c7d67773391d1fc17f9c0908bed5bb2f:9d694387-7cc0-4426-b886-aedb84582786",""],["a","36787:ab7993a19064bce564ff76f603191ec1c7d67773391d1fc17f9c0908bed5bb2f:6a16e56f-6e28-4c5d-a428-910b6ed980ca",""],["a","36787:ab7993a19064bce564ff76f603191ec1c7d67773391d1fc17f9c0908bed5bb2f:ac1313fd-b2d0-4e37-8936-cefd55ea4939",""],["a","36787:ab7993a19064bce564ff76f603191ec1c7d67773391d1fc17f9c0908bed5bb2f:3e2ca8a1-0da4-4368-89fb-16b827bfc186",""],["a","36787:ab7993a19064bce564ff76f603191ec1c7d67773391d1fc17f9c0908bed5bb2f:82cbc79b-2b07-4b2e-b034-ecee960bcf82",""],["a","36787:ab7993a19064bce564ff76f603191ec1c7d67773391d1fc17f9c0908bed5bb2f:eaab3295-318c-4ef4-ba07-4fac2952f464",""],["a","36787:ab7993a19064bce564ff76f603191ec1c7d67773391d1fc17f9c0908bed5bb2f:c2be707a-cc95-470b-9eff-28a10d09a071",""],["a","36787:ab7993a19064bce564ff76f603191ec1c7d67773391d1fc17f9c0908bed5bb2f:c08d6e2c-762b-4a8a-b39a-1f9546b0fd8f",""],["released","2023-11-10"],["published_at","1699574400"],["image","https://storage.googleapis.com/wavlake-images/migrated/05478e904d3e953c.jpg"],["t","alternative"],["total_tracks","14"],["release_type","album"],["description","Emilio Sbarra"],["i","podcast:guid:02b932db-2484-5761-915f-f53d17bd467f"],["k","podcast:guid"],["client","wavlake"]]} as const;

/** The naddr in the real redirect of https://wavlake.com/feed/music/37503721-4c31-4ada-8b5d-be9d06744ce7 (2026-12-17). */
export const GANGLIO_FEED_URL =
  'https://feeds.wavlake.com/v1/album/naddr1qqjrxde4xqenwv33956xxve3956xzerp95uxydty943x2wtyxqmrwdp5vdjnwq3q4due8gvsvj7w2e8lwmmqxxg7c8ravamn8yw3lstlnsys30k4hvhsxpqqqzz4kcsaklh';

/** A second real redirect: https://wavlake.com/feed/music/e2edbea1-f813-40c2-bdf6-1d0c4699209e ("MAKE MY DAY"). */
export const MAKE_MY_DAY = {
  pubkey: '6976630608bd43128c17280a7d44b1d3f4691738d8be98546694f01d11f91247',
  uuid: 'e2edbea1-f813-40c2-bdf6-1d0c4699209e',
  feedUrl:
    'https://feeds.wavlake.com/v1/album/naddr1qqjx2vn9v33x2cf394nrsvfn956rqcej943xge3k95ckgvrrxsmrjwfjxquk2q3qd9mxxpsgh4p39rqh9q986393606xj9ecmzlfs4rxjncp6y0ezfrsxpqqqzz4kyr8vsl',
} as const;

/** Throwaway test key (never used anywhere real). */
export const TEST_SECRET = '1111111111111111111111111111111111111111111111111111111111111111';
export const TEST_PUBKEY = bytesToHex(schnorr.getPublicKey(hexToBytes(TEST_SECRET)));

export interface UnsignedEvent {
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
}

/** NIP-01 id and BIP-340 signature, written apart from the code under test. */
export function signEvent(e: UnsignedEvent, secretHex = TEST_SECRET) {
  const pubkey = bytesToHex(schnorr.getPublicKey(hexToBytes(secretHex)));
  const serial = JSON.stringify([0, pubkey, e.created_at, e.kind, e.tags, e.content]);
  const id = createHash('sha256').update(serial, 'utf8').digest('hex');
  const sig = bytesToHex(schnorr.sign(hexToBytes(id), hexToBytes(secretHex)));
  return { id, pubkey, created_at: e.created_at, kind: e.kind, tags: e.tags, content: e.content, sig };
}

/** A signed album event like Wavlake's, for the test key. */
export function albumEvent(uuid: string, createdAt: number, extraTags: string[][] = [], kind = 34139) {
  return signEvent({
    created_at: createdAt,
    kind,
    tags: [['d', uuid], ['title', 'Test album'], ['t', 'album'], ...extraTags],
    content: 'Test artist',
  });
}
