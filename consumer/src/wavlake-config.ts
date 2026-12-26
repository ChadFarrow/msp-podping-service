/**
 * The Wavlake path's settings, from the environment (Railway service variables).
 * A change on Railway restarts the container with the same code: no redeploy.
 *
 * - CONSUMER_WAVLAKE_ENABLED=false: no relay listener (no refreshes, no podpings).
 * - CONSUMER_WAVLAKE_PODPING=false: the listener still refreshes stablekraft, but
 *   sends no podpings. Podpings also stay off without PODCASTINDEX_API_KEY and
 *   PODCASTINDEX_API_SECRET (needed to find the URL that Podcast Index holds).
 * - CONSUMER_WAVLAKE_WEEKLY=false: no weekly check (wavlake-weekly.ts). It is also off
 *   whenever the listener or its podpings are off.
 * - CONSUMER_WAVLAKE_REWIND_SECONDS: how far back the first relay request after a
 *   start reaches (default 10800, at most 86400). It must be longer than
 *   WAVLAKE_DELAY_SEC (7500): the albums that wait are in memory only, and after a
 *   restart this rewind is what finds them again.
 */
export interface WavlakeConfig {
  enabled: boolean;
  rewindSec: number;
  podping: { enabled: boolean; reason: string; key: string; secret: string };
  weekly: { enabled: boolean; reason: string };
}

const DEFAULT_REWIND_SEC = 3 * 60 * 60;
const MAX_REWIND_SEC = 24 * 60 * 60;

function isOff(value: string | undefined): boolean {
  return (value ?? '').trim().toLowerCase() === 'false';
}

export function wavlakeConfig(env: Record<string, string | undefined>): WavlakeConfig {
  const rewindRaw = (env.CONSUMER_WAVLAKE_REWIND_SECONDS ?? '').trim();
  const parsed = /^-?\d+$/.test(rewindRaw) ? Number(rewindRaw) : DEFAULT_REWIND_SEC;
  const rewindSec = Math.min(MAX_REWIND_SEC, Math.max(0, parsed));

  const key = (env.PODCASTINDEX_API_KEY ?? '').trim();
  const secret = (env.PODCASTINDEX_API_SECRET ?? '').trim();
  let reason = '';
  if (isOff(env.CONSUMER_WAVLAKE_PODPING)) reason = 'CONSUMER_WAVLAKE_PODPING=false';
  else if (!key || !secret) reason = 'PODCASTINDEX_API_KEY or PODCASTINDEX_API_SECRET is not set';

  const weeklyReason = isOff(env.CONSUMER_WAVLAKE_WEEKLY) ? 'CONSUMER_WAVLAKE_WEEKLY=false' : reason;

  return {
    enabled: !isOff(env.CONSUMER_WAVLAKE_ENABLED),
    rewindSec,
    podping: { enabled: reason === '', reason, key, secret },
    weekly: { enabled: weeklyReason === '', reason: weeklyReason },
  };
}
