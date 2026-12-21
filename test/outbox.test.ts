/**
 * Outbox tests (post-B6 review follow-ups, TASK 5): pure-logic coverage of
 * the offline queue with stubbed globals — localStorage via an in-memory Map
 * shim (Node 24 exposes it only as a getter, hence defineProperty), fetch via
 * a stub returning crafted Response objects. The compiled client module reads
 * the globals lazily inside its functions, so installing the shims at import
 * time is enough. Cases pin the B5 replay contract plus the post-B6 hardening:
 * FIFO order, 5xx/401 stop rules, 4xx drops, and the drop-failure break.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { enqueueOutbox, flushOutbox, listOutbox } from '../src/client/outbox.js';

const store = new Map<string, string>();
let setItemFails = false;

const storageShim = {
  getItem: (key: string): string | null => store.get(key) ?? null,
  setItem: (key: string, value: string): void => {
    if (setItemFails) throw new Error('QuotaExceededError');
    store.set(key, value);
  },
  removeItem: (key: string): void => {
    store.delete(key);
  },
  clear: (): void => {
    store.clear();
  },
  key: (index: number): string | null => [...store.keys()][index] ?? null,
  get length(): number {
    return store.size;
  },
};
Object.defineProperty(globalThis, 'localStorage', {
  value: storageShim,
  configurable: true,
  writable: true,
});

interface FetchCall {
  path: string;
  method: string;
}

const calls: FetchCall[] = [];
let responder: (call: FetchCall, index: number) => Response = () =>
  new Response(null, { status: 200 });

const fetchShim = async (input: unknown, init?: { method?: string }): Promise<Response> => {
  const call: FetchCall = { path: String(input), method: init?.method ?? 'GET' };
  calls.push(call);
  return responder(call, calls.length - 1);
};
Object.defineProperty(globalThis, 'fetch', {
  value: fetchShim,
  configurable: true,
  writable: true,
});

beforeEach(() => {
  store.clear();
  calls.length = 0;
  setItemFails = false;
  responder = () => new Response(null, { status: 200 });
});

test('replays queued mutations in FIFO order', async () => {
  enqueueOutbox('PATCH', '/api/docs/first', { title: 'one' });
  enqueueOutbox('PATCH', '/api/docs/second', { title: 'two' });

  const result = await flushOutbox();

  assert.deepEqual(calls, [
    { path: '/api/docs/first', method: 'PATCH' },
    { path: '/api/docs/second', method: 'PATCH' },
  ]);
  assert.equal(result.synced, 2);
  assert.deepEqual(result.dropped, []);
  assert.equal(result.relogin, false);
  assert.equal(listOutbox().length, 0);
});

test('a 5xx response stops the flush and leaves entries queued', async () => {
  enqueueOutbox('PATCH', '/api/docs/1', { title: 'a' });
  enqueueOutbox('PATCH', '/api/docs/2', { title: 'b' });
  responder = () => new Response(null, { status: 503 });

  const result = await flushOutbox();

  assert.equal(calls.length, 1, 'the flush must stop at the first failure');
  assert.equal(result.synced, 0);
  assert.deepEqual(result.dropped, []);
  assert.equal(result.relogin, false);
  assert.equal(listOutbox().length, 2, 'entries stay queued for the next trigger');
});

test('a non-401 4xx drops the entry, reports it, and the flush continues', async () => {
  enqueueOutbox('PATCH', '/api/docs/gone', { title: 'x' });
  enqueueOutbox('PATCH', '/api/docs/ok', { title: 'y' });
  responder = (_call, index) =>
    index === 0 ? new Response(null, { status: 404 }) : new Response(null, { status: 200 });

  const result = await flushOutbox();

  assert.deepEqual(result.dropped, ['PATCH /api/docs/gone → 404']);
  assert.equal(result.synced, 1);
  assert.equal(listOutbox().length, 0);
});

test('a 401 stops the flush, keeps entries queued, and sets relogin', async () => {
  enqueueOutbox('PATCH', '/api/docs/1', { title: 'a' });
  enqueueOutbox('PATCH', '/api/docs/2', { title: 'b' });
  responder = () => new Response(null, { status: 401 });

  const result = await flushOutbox();

  assert.equal(result.relogin, true);
  assert.equal(calls.length, 1, 'no further replays after the session died');
  assert.equal(result.synced, 0);
  assert.deepEqual(result.dropped, []);
  assert.equal(listOutbox().length, 2);
});

test('a drop that cannot persist breaks the loop instead of retrying forever', async () => {
  enqueueOutbox('PATCH', '/api/docs/1', { title: 'a' });
  enqueueOutbox('PATCH', '/api/docs/2', { title: 'b' });
  setItemFails = true; // quota: the removal after a successful replay cannot persist

  const result = await flushOutbox(); // must terminate — no infinite loop

  assert.equal(calls.length, 1, 'stops after the entry whose removal failed');
  assert.equal(result.synced, 0);
  assert.equal(listOutbox().length, 2, 'nothing is lost');
});