/**
 * When our own account podpinged each URL, read from its Hive history: the weekly check's only
 * memory. The container keeps no state on disk, and the chain does: it survives every restart and
 * deploy, and it also holds the podpings of the relay listener and of a run by hand.
 */

/** Hive's `account_history_api.get_account_history`, through whatever client the caller has. */
export type HistoryCall = (params: {
  account: string;
  start: number;
  limit: number;
  operation_filter_low: number;
}) => Promise<unknown>;

/** Bit 18: custom_json operations only. */
const CUSTOM_JSON_BIT = 262144;
const PAGE = 1000;
const MAX_PAGES = 20;

type Entry = [number, { timestamp: string; op: { value: { id?: string; json?: string } } }];

/**
 * URL → Unix seconds of each podping by `account` since `sinceSec`. Throws when the history cannot
 * be read back that far: a short history would look like "never podpinged".
 */
export async function ownPodpings(call: HistoryCall, account: string, sinceSec: number): Promise<Map<string, number[]>> {
  const out = new Map<string, number[]>();
  let start = -1;
  for (let page = 0; page < MAX_PAGES; page++) {
    const limit = start < 0 ? PAGE : Math.min(PAGE, start + 1);
    const answer = (await call({ account, start, limit, operation_filter_low: CUSTOM_JSON_BIT })) as { history?: unknown } | null;
    if (!Array.isArray(answer?.history)) throw new Error('the Hive history has no list');
    const rows = answer.history as Entry[];
    if (rows.length === 0) {
      // Our account has a history: an empty first page is a node that does not serve it.
      if (start < 0) throw new Error('the Hive history is empty');
      return out;
    }
    let lowest = Infinity;
    let oldest = Infinity;
    for (const [index, entry] of rows) {
      const at = Date.parse(`${entry.timestamp}Z`) / 1000;
      if (!Number.isSafeInteger(index) || !Number.isFinite(at)) throw new Error('the Hive history has a bad row');
      lowest = Math.min(lowest, index);
      oldest = Math.min(oldest, at);
      if (at < sinceSec || !entry.op?.value?.id?.startsWith('pp_')) continue;
      for (const url of irisOf(entry.op.value.json)) out.set(url, [...(out.get(url) ?? []), at]);
    }
    if (oldest < sinceSec || lowest <= 0) return out;
    start = lowest - 1;
  }
  throw new Error(`the Hive history is longer than ${MAX_PAGES} pages`);
}

function irisOf(json: string | undefined): string[] {
  try {
    const iris = (JSON.parse(json ?? '') as { iris?: unknown } | null)?.iris;
    return Array.isArray(iris) ? [...new Set(iris.filter((u): u is string => typeof u === 'string'))] : [];
  } catch {
    return [];
  }
}
