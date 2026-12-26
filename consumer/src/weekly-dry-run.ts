#!/usr/bin/env node
/**
 * One run of the weekly Wavlake check that sends NOTHING: it prints what a real run would send.
 *
 *   npm run weekly-dry-run
 *
 * PODCASTINDEX_API_KEY and PODCASTINDEX_API_SECRET must be in the environment. Do not type them in
 * the command: it stays in the shell history. Let a script read them from the Keychain.
 *
 * It reads live data (Wavlake's relay and feeds, Podcast Index, the Hive history of
 * HIVE_ACCOUNT_NAME, default chadf), a bit faster than the real run: about 35 minutes. It holds no
 * podpinger, so there is no path from here to hivepinger.
 */
import { Client } from '@hiveio/dhive';
import { listAlbums } from './wavlake-list.js';
import { ownPodpings, type HistoryCall } from './hive-history.js';
import { WeeklyCheck } from './wavlake-weekly.js';

const { PODCASTINDEX_API_KEY: piKey, PODCASTINDEX_API_SECRET: piSecret, HIVE_ACCOUNT_NAME = 'chadf' } = process.env;
if (!piKey || !piSecret) {
  console.error('PODCASTINDEX_API_KEY and PODCASTINDEX_API_SECRET are needed');
  process.exit(2);
}
const hive = new Client(['https://api.hive.blog', 'https://api.deathwing.me'], { timeout: 15_000 });
const call: HistoryCall = (params) => hive.call('account_history_api', 'get_account_history', params);

new WeeklyCheck({
  piKey,
  piSecret,
  dryRun: true,
  piGapMs: 5_000,
  feedGapMs: 2_000,
  list: listAlbums,
  history: (since) => ownPodpings(call, HIVE_ACCOUNT_NAME, since),
  podpinger: { sendKnown: () => Promise.reject(new Error('a dry run sends nothing')) },
})
  .run()
  .then((r) => process.exit(r.finished ? 0 : 1));
