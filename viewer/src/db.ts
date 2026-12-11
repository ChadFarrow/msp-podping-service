import { Pool, type PoolClient } from 'pg';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PodpingRecord } from './podping';
import type { FeedMeta } from './pi';

export interface SearchParams { feed?: string; signer?: string; medium?: string; limit?: number; beforeTs?: string; beforeId?: number; }
/**
 * A feed whose most recent live-ish podping (in the window) says `live`.
 * `ts` is the time of that podping's block.
 */
export interface LiveFeedRow {
  iri: string;
  ts: string;
  piFeedId: number | null;
  title: string | null;
  image: string | null;
  medium: string | null;
}

export interface PodpingRow extends PodpingRecord {
  id: number;
  feed?: (FeedMeta & { iri: string }) | null;
}

/**
 * Keeps a lost connection from killing the process while a client is out of the pool.
 *
 * pg-pool's listener only covers idle clients, and pool.query() adds its own, so a
 * client from pool.connect() is the one case with none: a drop during a query emits an
 * 'error' event nobody hears, and Node exits. The query still rejects, so the caller
 * finds out either way. Ten of those exits used up Railway's restart limit and left the
 * viewer down from 2026-10-10 to 2026-10-23.
 *
 * Call the returned function before release(). Pooled clients are reused, so a listener
 * left on one would pile up.
 */
export function guardCheckedOutClient(client: PoolClient): () => void {
  const onError = (err: Error) => console.error('[db] connection lost during a query:', err.message);
  client.on('error', onError);
  return () => { client.removeListener('error', onError); };
}

export class Db {
  private pool: Pool;
  constructor(databaseUrl: string, poolMax?: number) {
    this.pool = new Pool({ connectionString: databaseUrl, max: poolMax });
    // Without this handler, an idle-client connection drop (e.g. Postgres
    // restarting) emits an unhandled 'error' event and crashes the process.
    this.pool.on('error', (err) => console.error('[db] pool error (ignored):', err.message));
  }

  async migrate(): Promise<void> {
    const sql = readFileSync(join(__dirname, 'schema.sql'), 'utf8');
    await this.pool.query(sql);
  }

  async insertPodping(r: PodpingRecord): Promise<number | null> {
    const client = await this.pool.connect();
    const stopGuarding = guardCheckedOutClient(client);
    try {
      await client.query('BEGIN');
      const res = await client.query(
        `INSERT INTO podpings (tx_id, op_idx, block_num, ts, signer, op_id, medium, reason, iris, raw)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT (tx_id, op_idx) DO NOTHING
         RETURNING id`,
        [r.txId, r.opIdx, r.blockNum, r.ts, r.signer, r.opId, r.medium, r.reason, r.iris, JSON.stringify(r.raw)],
      );
      if (res.rowCount === 0) { await client.query('ROLLBACK'); return null; }
      const id = Number(res.rows[0].id);
      for (const iri of r.iris) {
        await client.query('INSERT INTO podping_iris (podping_id, iri) VALUES ($1,$2)', [id, iri]);
      }
      await client.query('COMMIT');
      return id;
    } catch (e) {
      // On a dead connection this rejects too, and must not replace the real error.
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      stopGuarding();
      client.release();
    }
  }

  async searchPodpings(p: SearchParams): Promise<PodpingRow[]> {
    const limit = Math.min(p.limit ?? 50, 200);
    const where: string[] = ['cardinality(p.iris) > 0']; // hide heartbeats (pp_startup) with no feed
    const args: unknown[] = [];
    if (p.feed) {
      args.push(p.feed);
      where.push(`p.id IN (SELECT podping_id FROM podping_iris WHERE iri = $${args.length})`);
    }
    if (p.signer) { args.push(p.signer); where.push(`p.signer = $${args.length}`); }
    // Filter by the feed's ACTUAL medium (from Podcast Index enrichment), not the
    // signer-declared op_id — a podping qualifies if any of its iris is that medium.
    if (p.medium) {
      args.push(p.medium);
      where.push(`p.id IN (SELECT pim.podping_id FROM podping_iris pim JOIN feeds fm ON fm.iri = pim.iri WHERE fm.medium = $${args.length})`);
    }
    // Keyset cursor over (ts, id) so pagination matches the time ordering below.
    if (p.beforeTs && p.beforeId) {
      args.push(p.beforeTs); const tsIdx = args.length;
      args.push(p.beforeId); const idIdx = args.length;
      where.push(`(p.ts, p.id) < ($${tsIdx}, $${idIdx})`);
    }
    args.push(limit);
    const sql = `
      SELECT p.*, f.iri AS f_iri, f.pi_feed_id, f.title, f.author, f.image, f.medium AS f_medium
      FROM podpings p
      LEFT JOIN LATERAL (
        SELECT fe.* FROM podping_iris pi JOIN feeds fe ON fe.iri = pi.iri
        WHERE pi.podping_id = p.id AND fe.not_found = false LIMIT 1
      ) f ON true
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY p.ts DESC, p.id DESC
      LIMIT $${args.length}`;
    const res = await this.pool.query(sql, args);
    return res.rows.map((row) => ({
      id: Number(row.id), txId: row.tx_id, opIdx: row.op_idx, blockNum: Number(row.block_num),
      ts: row.ts instanceof Date ? row.ts.toISOString() : row.ts,
      signer: row.signer, opId: row.op_id, medium: row.medium, reason: row.reason,
      iris: row.iris, raw: row.raw,
      feed: row.f_iri ? { iri: row.f_iri, piFeedId: row.pi_feed_id == null ? null : Number(row.pi_feed_id), title: row.title, author: row.author, image: row.image, medium: row.f_medium } : null,
    }));
  }

  /**
   * Feeds currently live according to podping: the NEWEST `live`/`liveEnd`
   * podping for each iri inside the window is a `live`. A `liveEnd` after it
   * takes the feed off; a feed that never sends `liveEnd` ages out with the
   * window. Podping is a hint, not proof — consumers should still read the
   * feed's own `<podcast:liveItem status>`.
   *
   * `lower()` because the reason is copied from the op id verbatim
   * (`pp_podcast_liveEnd` → `liveEnd`), and signers do not agree on case.
   */
  async liveFeeds(hours: number, limit: number): Promise<LiveFeedRow[]> {
    const res = await this.pool.query(
      `SELECT latest.iri, latest.ts, f.pi_feed_id, f.title, f.image, f.medium
       FROM (
         SELECT DISTINCT ON (pi.iri) pi.iri, lower(p.reason) AS reason, p.ts
         FROM podpings p JOIN podping_iris pi ON pi.podping_id = p.id
         WHERE lower(p.reason) IN ('live', 'liveend')
           AND p.ts > now() - make_interval(hours => $1)
         ORDER BY pi.iri, p.ts DESC, p.id DESC
       ) latest
       LEFT JOIN feeds f ON f.iri = latest.iri AND f.not_found = false
       WHERE latest.reason = 'live'
       ORDER BY latest.ts DESC
       LIMIT $2`,
      [hours, limit],
    );
    return res.rows.map((r) => ({
      iri: r.iri,
      ts: r.ts instanceof Date ? r.ts.toISOString() : r.ts,
      piFeedId: r.pi_feed_id == null ? null : Number(r.pi_feed_id),
      title: r.title ?? null,
      image: r.image ?? null,
      medium: r.medium ?? null,
    }));
  }

  /**
   * Up to `limit` distinct pending feeds. `drained` is true when the query returned fewer
   * rows than it asked for: it scanned to the end of podping_iris, so no other feed waits.
   * Decide "drained" on the rows, not on `iris.length`: one often-pinged feed can fill the
   * whole overfetch, so a short `iris` list does not mean the queue is empty.
   */
  async irisNeedingEnrichment(limit: number, notFoundRecheckDays = 7): Promise<{ iris: string[]; drained: boolean }> {
    // NOT EXISTS + no DISTINCT lets Postgres short-circuit at LIMIT (~50ms vs ~6s
    // for a DISTINCT anti-join over the whole podping_iris table). Overfetch and
    // dedupe in app, since the same iri can appear on multiple podpings.
    // A feed is "pending" if it has no row, or a not_found row older than the
    // recheck window (Podcast Index may index it later). A not_found row inside
    // the window is NOT pending: the query has no ORDER BY, so a feed that stayed
    // pending came back on every tick: no feed was stored after 2026-09-30, and on
    // 2026-11-28 the queue head was four feeds that Podcast Index answers with HTTP 400.
    // Only a real not-found answer writes not_found = true; a 429/5xx/network failure
    // writes nothing.
    const want = limit * 5;
    const res = await this.pool.query(
      `SELECT pi.iri FROM podping_iris pi
       WHERE NOT EXISTS (
         SELECT 1 FROM feeds f WHERE f.iri = pi.iri
           AND (f.not_found = false OR f.last_checked > now() - $2::float8 * interval '1 day'))
       LIMIT $1`, [want, notFoundRecheckDays]);
    const seen = new Set<string>();
    for (const r of res.rows) {
      seen.add(r.iri as string);
      if (seen.size >= limit) break;
    }
    return { iris: [...seen], drained: res.rows.length < want };
  }

  async upsertFeed(iri: string, meta: FeedMeta | null): Promise<void> {
    const m = meta ?? { piFeedId: null, title: null, author: null, image: null, medium: null };
    await this.pool.query(
      `INSERT INTO feeds (iri, pi_feed_id, title, author, image, medium, last_checked, not_found)
       VALUES ($1,$2,$3,$4,$5,$6, now(), $7)
       ON CONFLICT (iri) DO UPDATE SET
         pi_feed_id = EXCLUDED.pi_feed_id, title = EXCLUDED.title, author = EXCLUDED.author,
         image = EXCLUDED.image, medium = EXCLUDED.medium, last_checked = now(), not_found = EXCLUDED.not_found`,
      [iri, m.piFeedId, m.title, m.author, m.image, m.medium, meta === null],
    );
  }

  async getFeed(iri: string): Promise<(FeedMeta & { iri: string }) | null> {
    const res = await this.pool.query('SELECT * FROM feeds WHERE iri = $1', [iri]);
    if (res.rowCount === 0) return null;
    const r = res.rows[0];
    return { iri: r.iri, piFeedId: r.pi_feed_id == null ? null : Number(r.pi_feed_id), title: r.title, author: r.author, image: r.image, medium: r.medium };
  }

  async prune(retentionDays: number | null): Promise<number> {
    if (retentionDays === null) return 0;
    const res = await this.pool.query(
      `DELETE FROM podpings WHERE ts < now() - ($1 || ' days')::interval`, [String(retentionDays)]);
    return res.rowCount ?? 0;
  }

  /** Distinct feed mediums present (from enrichment), most common first. */
  async mediums(): Promise<string[]> {
    const res = await this.pool.query(
      `SELECT medium, count(*) AS c FROM feeds
       WHERE medium IS NOT NULL AND medium <> ''
       GROUP BY medium ORDER BY c DESC, medium ASC`,
    );
    return res.rows.map((r) => r.medium as string);
  }

  async lastBlock(): Promise<number | null> {
    const res = await this.pool.query('SELECT max(block_num) AS b FROM podpings');
    return res.rows[0].b === null ? null : Number(res.rows[0].b);
  }

  async close(): Promise<void> { await this.pool.end(); }
}
