// Run: npm test (compiles, then node --test over dist)
import test from 'node:test';
import assert from 'node:assert/strict';
import { ownPodpings, type HistoryCall } from './hive-history.js';

const DAY = 86_400;
const NOW = Date.UTC(2026, 11, 28, 8) / 1000;
const row = (index: number, at: number, iris: unknown, id = 'pp_music_update'): unknown => [
  index,
  { timestamp: new Date(at * 1000).toISOString().slice(0, 19), op: { value: { id, json: JSON.stringify({ iris }) } } },
];

/** A node with these rows (oldest first), at most `page` of them in one answer. */
function node(rows: unknown[], page = 1000): { call: HistoryCall; starts: number[] } {
  const starts: number[] = [];
  return {
    starts,
    call: async ({ start, limit }) => {
      starts.push(start);
      const upTo = rows.filter((r) => start < 0 || (r as [number])[0] <= start);
      return { history: upTo.slice(-Math.min(limit, page)) };
    },
  };
}

test('counts each podping of a URL since the given time, and no other custom_json', async () => {
  const n = node([
    row(1, NOW - 20 * DAY, ['https://a']),
    row(2, NOW - 9 * DAY, ['https://a', 'https://a', 'https://b']),
    row(3, NOW - 2 * DAY, ['https://a']),
    row(4, NOW - DAY, ['https://a'], 'sm_battle'),
  ]);
  const got = await ownPodpings(n.call, 'chadf', NOW - 10 * DAY);
  assert.deepEqual([...got], [['https://a', [NOW - 9 * DAY, NOW - 2 * DAY]], ['https://b', [NOW - 9 * DAY]]]);
});

test('pages back until the time is reached, and not further', async () => {
  const rows = Array.from({ length: 30 }, (_, i) => row(i, NOW - (30 - i) * DAY, [`https://${i}`]));
  const n = node(rows, 5);
  const got = await ownPodpings(n.call, 'chadf', NOW - 12 * DAY);
  assert.equal(got.size, 12);
  assert.deepEqual(n.starts, [-1, 24, 19]);
});

test('a broken answer throws: it must not look like "never podpinged"', async () => {
  for (const bad of [null, {}, { history: [] }, { history: 'x' }, { history: [[1, { timestamp: 'nonsense', op: { value: {} } }]] }]) {
    await assert.rejects(ownPodpings(async () => bad, 'chadf', 0), JSON.stringify(bad));
  }
  await assert.rejects(ownPodpings(() => Promise.reject(new Error('all nodes down')), 'chadf', 0), /all nodes down/);
  // A history with no end in 20 pages.
  let i = 1_000_000;
  await assert.rejects(ownPodpings(async () => ({ history: [row(i--, NOW, ['https://a'])] }), 'chadf', NOW - DAY), /longer than/);
});

test('an operation with unreadable JSON is passed over', async () => {
  const got = await ownPodpings(async () => ({ history: [[0, { timestamp: '2026-12-27T00:00:00', op: { value: { id: 'pp_music_update', json: '{' } } }]] }), 'chadf', 0);
  assert.equal(got.size, 0);
});
