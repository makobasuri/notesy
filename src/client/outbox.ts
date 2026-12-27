/**
 * Offline outbox (PLAN §7/§8, batch B5). Mutations made while offline are
 * stored in localStorage and replayed in order (FIFO — action order gives
 * last-write-wins semantics) when connectivity returns. Best-effort (P6):
 * conflicts on note bodies resolve to the replayed write.
 *
 * Trust model: bodies (note content) sit in localStorage plaintext — the same
 * device trust model as the session cookie; the outbox is never more exposed
 * than the app itself.
 */

export interface OutboxEntry {
  id: string;
  method: 'POST' | 'PATCH' | 'DELETE' | 'PUT'; // v0.4 A3: PUT — queued access changes (PLAN §16.6)
  path: string;
  body: unknown | null;
  createdAt: number;
}

const KEY = 'notesy.outbox.v1';

/** Belt-and-braces bound on entries processed per flush call. */
const MAX_ENTRIES_PER_FLUSH = 200;

const read = (): OutboxEntry[] => {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as OutboxEntry[]) : [];
  } catch {
    return []; // corrupted storage — start clean rather than crash the client
  }
};

/** Persists the queue; false when the write failed (e.g. quota exceeded). */
const write = (entries: OutboxEntry[]): boolean => {
  try {
    localStorage.setItem(KEY, JSON.stringify(entries));
    return true;
  } catch {
    return false; // storage full/unavailable — the caller decides what to do
  }
};

export const listOutbox = (): OutboxEntry[] => read();

export const outboxCount = (): number => read().length;

export const enqueueOutbox = (
  method: OutboxEntry['method'],
  path: string,
  body: unknown | null,
): void => {
  write([
    ...read(),
    { id: crypto.randomUUID(), method, path, body, createdAt: Date.now() },
  ]);
};

/** Removes an entry; false when the removal could not be persisted (entry stays queued). */
const drop = (id: string): boolean =>
  write(read().filter((entry) => entry.id !== id));

export interface FlushResult {
  synced: number;
  /** Human-readable reasons for entries the server rejected (4xx). */
  dropped: string[];
  /** true when the server answered 401 mid-flush: the session expired, the rest of the queue stays. */
  relogin: boolean;
}

/**
 * Replay queued mutations in order. Stops on network failure, 5xx, or 401 —
 * entries stay queued for the next trigger (never lose a write). A 401 also
 * sets `relogin`: the session expired, so replaying further would only keep
 * failing — the client should ask for a re-login. Entries the server rejects
 * with a 4xx other than 401 are dropped (e.g. the doc was deleted while
 * offline). A drop that cannot be persisted (storage quota) also stops the
 * flush — otherwise the same entry would be re-read and re-fetched forever.
 * Re-reads storage each step, so mutations enqueued during a flush are picked
 * up by the same pass. Processes at most MAX_ENTRIES_PER_FLUSH entries per call.
 */
export const flushOutbox = async (): Promise<FlushResult> => {
  const result: FlushResult = { synced: 0, dropped: [], relogin: false };
  let processed = 0;
  for (
    let entries = read();
    entries.length > 0 && processed < MAX_ENTRIES_PER_FLUSH;
    entries = read()
  ) {
    const entry = entries[0];
    processed += 1;
    let response: Response;
    try {
      response = await fetch(entry.path, {
        method: entry.method,
        headers: entry.body === null ? {} : { 'content-type': 'application/json' },
        body: entry.body === null ? undefined : JSON.stringify(entry.body),
      });
    } catch {
      break; // still offline — keep the rest for the next trigger
    }
    if (response.status >= 500) break; // server unhappy — retry later
    if (response.status === 401) {
      result.relogin = true; // session expired — stop; entries stay queued
      break;
    }
    if (response.ok) {
      if (!drop(entry.id)) break; // removal not persisted — stop, entry stays queued
      result.synced += 1;
    } else {
      if (!drop(entry.id)) break; // removal not persisted — stop, entry stays queued
      result.dropped.push(`${entry.method} ${entry.path} → ${response.status}`);
    }
  }
  return result;
};
