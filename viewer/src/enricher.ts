import { lookupFeed, type LookupResult } from './pi';
import type { Db } from './db';
import type { Config } from './config';

export interface BatchResult {
  pending: number;
  /** Found in Podcast Index and stored. */
  cached: number;
  /** Podcast Index does not know the feed; stored as not_found, so the queue goes on. */
  notFound: number;
  /** Rate limit, 5xx, network or credentials; left queued, nothing stored. */
  transient: number;
  /** The reason of one transient failure in the batch, for the log. */
  transientReason: string | null;
  /** The queue query found no other pending feed: wait idleMs before the next query. */
  drained: boolean;
}

export interface EnricherTimings {
  /** Wait between batches while feeds wait (ENRICH_INTERVAL_MS). */
  baseMs: number;
  /** Wait after a batch that drained the queue (ENRICH_IDLE_MS). */
  idleMs: number;
  /** Cap of the backoff when Podcast Index answers nothing (ENRICH_MAX_BACKOFF_MS). */
  maxMs: number;
}

/**
 * Each queue query on a drained queue scans all of podping_iris (it cannot stop at LIMIT).
 * At a 1 s pace that held pp_database at about 0.44 vCPU from 2026-11-28 (after #12 drained
 * the queue) to 2026-12-10. So a drained queue waits idleMs; the base pace is for a backlog.
 */
export function enricherTimings(env: NodeJS.ProcessEnv): EnricherTimings {
  return {
    baseMs: ms(env.ENRICH_INTERVAL_MS, 1000),
    idleMs: ms(env.ENRICH_IDLE_MS, 60 * 1000),
    maxMs: ms(env.ENRICH_MAX_BACKOFF_MS, 5 * 60 * 1000),
  };
}

/** The longest delay setTimeout takes; Node runs a longer one after 1 ms. */
const MAX_TIMEOUT_MS = 2_147_483_647;

/** A wait in ms from the environment. A value that is not a positive number up to
 * MAX_TIMEOUT_MS (a typo gives NaN, and setTimeout treats NaN, or a value above the limit,
 * as 1 ms: a back-to-back full-table scan) falls back to the default. */
function ms(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 && n <= MAX_TIMEOUT_MS ? n : fallback;
}

export async function enrichBatch(
  deps: {
    db: Pick<Db, 'irisNeedingEnrichment' | 'upsertFeed'>;
    lookup: (iri: string) => Promise<LookupResult>;
  },
  batchSize: number,
  notFoundRecheckDays: number,
): Promise<BatchResult> {
  const { iris: pending, drained } = await deps.db.irisNeedingEnrichment(batchSize, notFoundRecheckDays);
  const r: BatchResult = { pending: pending.length, cached: 0, notFound: 0, transient: 0, transientReason: null, drained };
  // Look feeds up concurrently. A found feed is cached. A not-found feed is stored
  // as not_found (upsertFeed with null), which takes it out of the queue until the
  // recheck window passes. A transient failure stores nothing, so it stays queued.
  await Promise.all(
    pending.map(async (iri) => {
      const res = await deps.lookup(iri);
      if (res.kind === 'transient') {
        r.transient++;
        r.transientReason = res.reason;
        return;
      }
      if (res.kind === 'found') {
        await deps.db.upsertFeed(iri, res.meta);
        r.cached++;
      } else {
        await deps.db.upsertFeed(iri, null);
        r.notFound++;
      }
    }),
  );
  return r;
}

/** A batch with feeds in which every lookup failed transiently (no answer stored). */
export function stalled(r: BatchResult): boolean {
  return r.pending > 0 && r.cached + r.notFound === 0;
}

/**
 * The wait before the next batch. Any stored answer (found or not found) is progress
 * and resets to full speed; only a batch in which every lookup failed transiently
 * (e.g. Podcast Index throttles or blocks us) backs off, exponentially, to the cap.
 * A batch that drained the queue waits at least idleMs (and never less than baseMs).
 */
export function nextDelay(prev: number, r: BatchResult, t: EnricherTimings): number {
  const next = stalled(r) ? Math.min(prev * 2, t.maxMs) : t.baseMs;
  return r.drained ? Math.max(next, t.idleMs) : next;
}

export function startEnricher(cfg: Config, db: Db): void {
  const lookup = (iri: string) => lookupFeed(cfg.pi, iri);
  const batch = Number(process.env.ENRICH_BATCH || 4); // concurrent lookups/tick; keep modest to stay under PI rate limits
  const t = enricherTimings(process.env);
  const recheckDays = Number(process.env.ENRICH_NOT_FOUND_RECHECK_DAYS || 7);
  let delay = t.baseMs;
  let wasStalled = false;

  // Self-scheduling loop with adaptive backoff (see nextDelay).
  async function tick(): Promise<void> {
    try {
      const r = await enrichBatch({ db, lookup }, batch, recheckDays);
      delay = nextDelay(delay, r, t);
      const prevStalled = wasStalled;
      wasStalled = stalled(r);
      if (r.pending === 0) return;
      if (!wasStalled) {
        if (prevStalled) console.log(`[enricher] recovered, resuming full speed`);
        console.log(`[enricher] cached ${r.cached}/${r.pending}, not found ${r.notFound}, transient ${r.transient}`);
      } else {
        console.warn(`[enricher] 0/${r.pending} resolved (${r.transientReason}) — backing off ${Math.round(delay / 1000)}s`);
      }
    } catch (err) {
      delay = Math.min(delay * 2, t.maxMs);
      wasStalled = true;
      console.error('[enricher] batch error, backing off:', (err as Error).message);
    } finally {
      setTimeout(tick, delay);
    }
  }
  void tick();
}
