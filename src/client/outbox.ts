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
  method: 'POST' | 'PATCH' | 'DELETE';
  path: string;
  body: unknown | null;
  createdAt: number;
}

const KEY = 'notesy.outbox.v1';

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

const write = (entries: OutboxEntry[]): void => {
  try {
    localStorage.setItem(KEY, JSON.stringify(entries));
  } catch {
    /* storage full/unavailable — the outbox is best-effort */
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

const drop = (id: string): void =>
  write(read().filter((entry) => entry.id !== id));

export interface FlushResult {
  synced: number;
  /** Human-readable reasons for entries the server rejected (4xx). */
  dropped: string[];
}

/**
 * Replay queued mutations in order. Stops on network failure or 5xx (entries
 * stay queued for the next trigger — never lose a write); entries the server
 * rejects with 4xx are dropped (e.g. the doc was deleted while offline).
 * Re-reads storage each step, so mutations enqueued during a flush are picked
 * up by the same pass.
 */
export const flushOutbox = async (): Promise<FlushResult> => {
  const result: FlushResult = { synced: 0, dropped: [] };
  for (let entries = read(); entries.length > 0; entries = read()) {
    const entry = entries[0];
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
    if (response.ok) {
      drop(entry.id);
      result.synced += 1;
    } else {
      drop(entry.id);
      result.dropped.push(`${entry.method} ${entry.path} → ${response.status}`);
    }
  }
  return result;
};