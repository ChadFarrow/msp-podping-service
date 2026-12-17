/**
 * The Podcast Index API: its base URL and its auth headers, shared by the
 * resolve-feed CLI and the Wavlake podping path.
 *
 * Auth is the standard Podcast Index scheme: Authorization is
 * sha1(apiKey + apiSecret + unixTime), sent with X-Auth-Key and X-Auth-Date.
 * The key and the secret come from PODCASTINDEX_API_KEY and
 * PODCASTINDEX_API_SECRET; never log either.
 */
import { createHash } from 'node:crypto';
import { USER_AGENT } from './user-agent.js';

export const PI_API_BASE = 'https://api.podcastindex.org/api/1.0';

export function piAuthHeaders(key: string, secret: string, nowSec: number): Record<string, string> {
  const date = String(Math.floor(nowSec));
  return {
    'User-Agent': USER_AGENT,
    'X-Auth-Key': key,
    'X-Auth-Date': date,
    Authorization: createHash('sha1').update(key + secret + date).digest('hex'),
  };
}
