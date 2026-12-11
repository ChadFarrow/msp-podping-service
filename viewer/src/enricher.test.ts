import { describe, it, expect, vi } from 'vitest';
import { enrichBatch, enricherTimings, nextDelay } from './enricher';

const META = { piFeedId: 1, title: 'A', author: null, image: null, medium: 'music' };

describe('enrichBatch', () => {
  it('caches found feeds, marks not-found feeds, and leaves transient failures queued', async () => {
    const upserts: any[] = [];
    const deps = {
      db: {
        irisNeedingEnrichment: vi.fn(async () => ({ iris: ['https://a/f.xml', 'http://10.0.0.1/?feed=podcast', 'podcast:guid:g1'], drained: false })),
        upsertFeed: vi.fn(async (iri: string, meta: any) => { upserts.push([iri, meta]); }),
      },
      lookup: vi.fn(async (iri: string) => {
        if (iri.includes('a/f')) return { kind: 'found' as const, meta: META };
        if (iri.includes('10.0.0.1')) return { kind: 'not_found' as const };
        return { kind: 'transient' as const, reason: 'HTTP 429' };
      }),
    };
    const r = await enrichBatch(deps as any, 50, 7);
    expect(r).toEqual({ pending: 3, cached: 1, notFound: 1, transient: 1, transientReason: 'HTTP 429', drained: false });
    expect(deps.db.irisNeedingEnrichment).toHaveBeenCalledWith(50, 7);
    // not found → upsertFeed(iri, null), which stores not_found = true; transient → no write.
    expect(upserts).toEqual([['https://a/f.xml', META], ['http://10.0.0.1/?feed=podcast', null]]);
  });

  it('passes the drained flag of the queue query through', async () => {
    const deps = {
      db: { irisNeedingEnrichment: vi.fn(async () => ({ iris: ['https://a/f.xml'], drained: true })), upsertFeed: vi.fn(async () => {}) },
      lookup: vi.fn(async () => ({ kind: 'found' as const, meta: META })),
    };
    const r = await enrichBatch(deps as any, 4, 7);
    expect(r.drained).toBe(true);
    expect(r.cached).toBe(1);
  });

  it('returns 0 when nothing pending', async () => {
    const deps = {
      db: { irisNeedingEnrichment: vi.fn(async () => ({ iris: [], drained: true })), upsertFeed: vi.fn() },
      lookup: vi.fn(),
    };
    expect(await enrichBatch(deps as any, 50, 7)).toEqual({ pending: 0, cached: 0, notFound: 0, transient: 0, transientReason: null, drained: true });
    expect(deps.lookup).not.toHaveBeenCalled();
  });
});

describe('nextDelay', () => {
  const t = { baseMs: 1000, idleMs: 60_000, maxMs: 300_000 };
  const r = (o: Partial<{ pending: number; cached: number; notFound: number; transient: number; drained: boolean }>) =>
    ({ pending: 4, cached: 0, notFound: 0, transient: 0, transientReason: null, drained: false, ...o });

  it('a batch of only not-found feeds is progress: full speed, no backoff', () => {
    // Before the fix this case backed off to 300 s and the queue moved 4 feeds per 5 minutes.
    expect(nextDelay(t.maxMs, r({ notFound: 4 }), t)).toBe(t.baseMs);
  });
  it('found feeds reset the delay', () => {
    expect(nextDelay(64_000, r({ cached: 1, transient: 3 }), t)).toBe(t.baseMs);
  });
  it('an empty queue waits the idle delay, not the base delay', () => {
    // 2026-11-28 to 2026-12-10: a drained queue was queried again every 1 s. Each such query
    // scans all of podping_iris, and pp_database sat at about 0.44 vCPU.
    expect(nextDelay(t.baseMs, r({ pending: 0, drained: true }), t)).toBe(t.idleMs);
  });
  it('a batch that drained the queue waits the idle delay, after its progress', () => {
    expect(nextDelay(t.baseMs, r({ pending: 1, notFound: 1, drained: true }), t)).toBe(t.idleMs);
  });
  it('fewer distinct feeds than asked, with the queue not drained, keeps the base pace', () => {
    // One often-pinged feed can fill the whole overfetch: 2 distinct feeds, a backlog behind them.
    expect(nextDelay(t.baseMs, r({ pending: 2, cached: 2, drained: false }), t)).toBe(t.baseMs);
  });
  it('the idle delay is never shorter than the base delay', () => {
    expect(nextDelay(15_000, r({ pending: 0, drained: true }), { ...t, baseMs: 90_000 })).toBe(90_000);
  });
  it('backs off exponentially, to the cap, when every lookup was transient', () => {
    expect(nextDelay(1000, r({ transient: 4 }), t)).toBe(2000);
    expect(nextDelay(200_000, r({ transient: 4 }), t)).toBe(t.maxMs);
  });
  it('a transient-only batch that drained the queue waits at least the idle delay', () => {
    expect(nextDelay(1000, r({ pending: 1, transient: 1, drained: true }), t)).toBe(t.idleMs);
    expect(nextDelay(200_000, r({ pending: 1, transient: 1, drained: true }), t)).toBe(t.maxMs);
  });
});

describe('enricherTimings', () => {
  it('defaults: 1 s while feeds wait, 60 s when the queue is drained, 5 min backoff cap', () => {
    expect(enricherTimings({})).toEqual({ baseMs: 1000, idleMs: 60_000, maxMs: 300_000 });
  });
  it('reads ENRICH_INTERVAL_MS, ENRICH_IDLE_MS and ENRICH_MAX_BACKOFF_MS', () => {
    expect(enricherTimings({ ENRICH_INTERVAL_MS: '15000', ENRICH_IDLE_MS: '120000', ENRICH_MAX_BACKOFF_MS: '600000' }))
      .toEqual({ baseMs: 15_000, idleMs: 120_000, maxMs: 600_000 });
  });
  it('a value that is not a positive number falls back to the default (NaN would loop at 1 ms)', () => {
    expect(enricherTimings({ ENRICH_INTERVAL_MS: '15s', ENRICH_IDLE_MS: '0', ENRICH_MAX_BACKOFF_MS: '-5' }))
      .toEqual({ baseMs: 1000, idleMs: 60_000, maxMs: 300_000 });
  });
  it('a value above the setTimeout limit falls back to the default (Node would wait 1 ms)', () => {
    expect(enricherTimings({ ENRICH_IDLE_MS: '2147483648' }).idleMs).toBe(60_000);
    expect(enricherTimings({ ENRICH_IDLE_MS: '2147483647' }).idleMs).toBe(2_147_483_647);
  });
});
