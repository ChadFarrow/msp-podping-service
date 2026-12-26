// Run: npm test (compiles, then node --test over dist)
import test from 'node:test';
import assert from 'node:assert/strict';
import { wavlakeConfig } from './wavlake-config.js';

const KEYS = { PODCASTINDEX_API_KEY: 'k', PODCASTINDEX_API_SECRET: 's' };

test('by default the listener and the podpings are on, with a three-hour rewind', () => {
  const c = wavlakeConfig({ ...KEYS });
  assert.equal(c.enabled, true);
  assert.equal(c.rewindSec, 10_800);
  assert.equal(c.podping.enabled, true);
  assert.equal(c.podping.key, 'k');
  assert.equal(c.podping.secret, 's');
});

test('CONSUMER_WAVLAKE_ENABLED=false turns the whole Wavlake path off', () => {
  for (const v of ['false', 'FALSE', ' false ']) assert.equal(wavlakeConfig({ ...KEYS, CONSUMER_WAVLAKE_ENABLED: v }).enabled, false, v);
  for (const v of ['true', '', '1']) assert.equal(wavlakeConfig({ ...KEYS, CONSUMER_WAVLAKE_ENABLED: v }).enabled, true, v);
});

test('CONSUMER_WAVLAKE_PODPING=false turns only the podpings off', () => {
  const c = wavlakeConfig({ ...KEYS, CONSUMER_WAVLAKE_PODPING: 'false' });
  assert.equal(c.enabled, true);
  assert.equal(c.podping.enabled, false);
  assert.match(c.podping.reason, /CONSUMER_WAVLAKE_PODPING/);
});

test('no Podcast Index key or secret: podpings off, with the reason', () => {
  for (const env of [{}, { PODCASTINDEX_API_KEY: 'k' }, { PODCASTINDEX_API_SECRET: 's' }, { PODCASTINDEX_API_KEY: ' ', PODCASTINDEX_API_SECRET: 's' }]) {
    const c = wavlakeConfig(env);
    assert.equal(c.podping.enabled, false, JSON.stringify(env));
    assert.match(c.podping.reason, /PODCASTINDEX_API_KEY/);
  }
});

test('CONSUMER_WAVLAKE_REWIND_SECONDS is read, and kept between 0 and 24 hours', () => {
  assert.equal(wavlakeConfig({ CONSUMER_WAVLAKE_REWIND_SECONDS: '600' }).rewindSec, 600);
  assert.equal(wavlakeConfig({ CONSUMER_WAVLAKE_REWIND_SECONDS: '0' }).rewindSec, 0);
  assert.equal(wavlakeConfig({ CONSUMER_WAVLAKE_REWIND_SECONDS: '999999' }).rewindSec, 86400);
  assert.equal(wavlakeConfig({ CONSUMER_WAVLAKE_REWIND_SECONDS: '-5' }).rewindSec, 0);
  assert.equal(wavlakeConfig({ CONSUMER_WAVLAKE_REWIND_SECONDS: 'abc' }).rewindSec, 10_800);
});

test('CONSUMER_WAVLAKE_WEEKLY=false turns only the weekly check off; it also needs the podpings', () => {
  assert.deepEqual(wavlakeConfig({ ...KEYS }).weekly, { enabled: true, reason: '' });
  const off = wavlakeConfig({ ...KEYS, CONSUMER_WAVLAKE_WEEKLY: ' False ' });
  assert.equal(off.weekly.enabled, false);
  assert.match(off.weekly.reason, /CONSUMER_WAVLAKE_WEEKLY/);
  assert.equal(off.podping.enabled, true);
  for (const env of [{}, { ...KEYS, CONSUMER_WAVLAKE_PODPING: 'false' }]) assert.equal(wavlakeConfig(env).weekly.enabled, false);
});
