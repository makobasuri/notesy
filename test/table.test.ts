/**
 * Table API contract tests (v0.3, PLAN §15.4) + the v1→v2 migration test
 * (§15.3). Same fixture pattern as the B13 reorder tests: self-contained
 * in-memory db, recording hub, two users — so published `doc.upsert` events
 * and the private-doc 404 rule can be asserted without touching other
 * suites' apps.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/server/app.js';
import { openDb, type Db } from '../src/server/db.js';
import * as store from '../src/server/db.js';
import { SESSION_COOKIE, hashPassword, newSalt } from '../src/server/auth.js';
import type { ServerEvent, TableData } from '../src/shared/types.js';
import type { EventHub } from '../src/server/events.js';

const PASSWORD = 'table-password';
/** Mirrors MAX_TABLE_COLUMNS in app.ts (§15.4). */
const MAX_TABLE_COLUMNS = 50;

const JSON_HEADERS = { 'content-type': 'application/json' } as const;

const body = async (res: Response): Promise<unknown> =>
  res.status === 204 ? null : await res.json();

interface TableFixture {
  db: Db;
  app: ReturnType<typeof buildApp>;
  events: ServerEvent[];
  cookie: (username: string) => Promise<string>;
}

const tableFixture = (): TableFixture => {
  const tdb = openDb(':memory:');
  const events: ServerEvent[] = [];
  const hub: EventHub = {
    publish: (event) => {
      events.push(event);
    },
    subscribe: () => () => {},
  };
  const tapp = buildApp({ db: tdb, secret: 'test-secret', hub });
  const cookie = async (username: string): Promise<string> => {
    const salt = newSalt();
    store.createUser(tdb, {
      username,
      pwHash: hashPassword(PASSWORD, salt),
      pwSalt: salt,
    });
    const res = await tapp.request('/api/login', {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ username, password: PASSWORD }),
    });
    assert.equal(res.status, 200);
    const setCookie = res.headers
      .getSetCookie()
      .find((entry) => entry.startsWith(`${SESSION_COOKIE}=`));
    assert.ok(setCookie);
    return setCookie.split(';')[0];
  };
  return { db: tdb, app: tapp, events, cookie };
};

/** Creates a table doc with the given column titles; returns its id. */
const createTable = async (
  fixture: TableFixture,
  cookie: string,
  titles: string[],
  options: { private?: boolean } = {},
): Promise<string> => {
  const res = await fixture.app.request('/api/docs', {
    method: 'POST',
    headers: { cookie, ...JSON_HEADERS },
    body: JSON.stringify({
      kind: 'table',
      title: 'Groceries',
      private: options.private ?? false,
      columns: titles,
    }),
  });
  assert.equal(res.status, 201);
  return ((await body(res)) as { id: string }).id;
};

const getTable = async (
  fixture: TableFixture,
  cookie: string,
  docId: string,
): Promise<Response> =>
  fixture.app.request(`/api/docs/${docId}/table`, { headers: { cookie } });

const addRow = async (
  fixture: TableFixture,
  cookie: string,
  docId: string,
): Promise<{ id: string; position: number; cells: Record<string, string> }> => {
  const res = await fixture.app.request(`/api/docs/${docId}/table/rows`, {
    method: 'POST',
    headers: { cookie },
  });
  assert.equal(res.status, 201);
  return (await body(res)) as {
    id: string;
    position: number;
    cells: Record<string, string>;
  };
};

const setCells = async (
  fixture: TableFixture,
  cookie: string,
  rowId: string,
  cells: unknown,
  headers: Record<string, string> = JSON_HEADERS,
): Promise<Response> =>
  fixture.app.request(`/api/table-rows/${rowId}`, {
    method: 'PATCH',
    headers: { cookie, ...headers },
    body: JSON.stringify({ cells }),
  });

// --- POST /api/docs (table extension) ---

test('table creation: columns ride along in order, doc.upsert published', async () => {
  const fixture = tableFixture();
  try {
    const alice = await fixture.cookie('alice');
    const docId = await createTable(fixture, alice, ['Item', 'Qty', '  Padded  ']);

    const res = await getTable(fixture, alice, docId);
    assert.equal(res.status, 200);
    const data = (await body(res)) as TableData;
    assert.equal(data.columns.length, 3);
    assert.deepEqual(data.columns.map((column) => column.title), ['Item', 'Qty', 'Padded']);
    assert.deepEqual(data.columns.map((column) => column.position), [0, 1, 2]);
    assert.deepEqual(data.rows, []);
    assert.ok(
      fixture.events.some((event) => event.type === 'doc.upsert' && event.docId === docId),
      'expected a doc.upsert event',
    );
  } finally {
    fixture.db.close();
  }
});

test('table creation: no columns → one empty-title column', async () => {
  const fixture = tableFixture();
  try {
    const alice = await fixture.cookie('alice');
    const res = await fixture.app.request('/api/docs', {
      method: 'POST',
      headers: { cookie: alice, ...JSON_HEADERS },
      body: JSON.stringify({ kind: 'table', title: 'Bare' }),
    });
    assert.equal(res.status, 201);
    const doc = (await body(res)) as { id: string };
    const data = (await body(await getTable(fixture, alice, doc.id))) as TableData;
    assert.equal(data.columns.length, 1);
    assert.equal(data.columns[0].title, '');
  } finally {
    fixture.db.close();
  }
});

test('table creation: invalid columns payloads → 400', async () => {
  const fixture = tableFixture();
  try {
    const alice = await fixture.cookie('alice');
    const post = async (payload: unknown): Promise<number> => {
      const res = await fixture.app.request('/api/docs', {
        method: 'POST',
        headers: { cookie: alice, ...JSON_HEADERS },
        body: JSON.stringify(payload),
      });
      return res.status;
    };
    // columns on a non-table kind → 400 (§15.4)
    assert.equal(await post({ kind: 'note', columns: ['A'] }), 400);
    assert.equal(await post({ kind: 'checklist', columns: ['A'] }), 400);
    // empty array, non-string entry, over the cap → 400
    assert.equal(await post({ kind: 'table', columns: [] }), 400);
    assert.equal(await post({ kind: 'table', columns: ['ok', 42] }), 400);
    assert.equal(
      await post({ kind: 'table', columns: Array.from({ length: MAX_TABLE_COLUMNS + 1 }, (_, i) => `C${i}`) }),
      400,
    );
    // unknown kind still 400
    assert.equal(await post({ kind: 'bogus', columns: ['A'] }), 400);
  } finally {
    fixture.db.close();
  }
});

// --- GET /api/docs/:id/table ---

test('GET table: wrong kind 400, missing 404, private non-owner 404', async () => {
  const fixture = tableFixture();
  try {
    const alice = await fixture.cookie('alice');
    const bob = await fixture.cookie('bob');

    // wrong kind: the doc exists and is accessible → 400, not 404 (§15.4)
    const noteRes = await fixture.app.request('/api/docs', {
      method: 'POST',
      headers: { cookie: alice, ...JSON_HEADERS },
      body: JSON.stringify({ kind: 'note', title: 'Just a note' }),
    });
    const note = (await body(noteRes)) as { id: string };
    assert.equal((await getTable(fixture, alice, note.id)).status, 400);

    // missing doc → 404
    assert.equal((await getTable(fixture, alice, 'nope')).status, 404);

    // private table to a non-owner → 404, never 403 (§5.3)
    const privateDocId = await createTable(fixture, alice, ['A'], { private: true });
    assert.equal((await getTable(fixture, bob, privateDocId)).status, 404);
    assert.equal((await getTable(fixture, alice, privateDocId)).status, 200);
  } finally {
    fixture.db.close();
  }
});

// --- POST /api/docs/:id/table/columns ---

test('POST columns: appends at the end, trims titles, empty allowed, 50-cap', async () => {
  const fixture = tableFixture();
  try {
    const alice = await fixture.cookie('alice');
    const docId = await createTable(fixture, alice, ['A']);

    const add = async (bodyValue: unknown): Promise<Response> =>
      fixture.app.request(`/api/docs/${docId}/table/columns`, {
        method: 'POST',
        headers: { cookie: alice, ...JSON_HEADERS },
        body: JSON.stringify(bodyValue),
      });

    assert.equal((await add({ title: '  B  ' })).status, 201);
    assert.equal((await add({})).status, 201); // missing title → empty allowed
    const data = (await body(await getTable(fixture, alice, docId))) as TableData;
    assert.deepEqual(data.columns.map((column) => column.title), ['A', 'B', '']);
    assert.deepEqual(data.columns.map((column) => column.position), [0, 1, 2]);

    // fill to the cap, then one more → 400
    for (let i = 0; i < MAX_TABLE_COLUMNS - 3; i++) {
      assert.equal((await add({ title: `C${i}` })).status, 201);
    }
    assert.equal((await add({ title: 'one too many' })).status, 400);
  } finally {
    fixture.db.close();
  }
});

test('POST columns: wrong kind 400, missing/private 404', async () => {
  const fixture = tableFixture();
  try {
    const alice = await fixture.cookie('alice');
    const bob = await fixture.cookie('bob');
    const post = async (docId: string, cookie: string): Promise<number> =>
      (
        await fixture.app.request(`/api/docs/${docId}/table/columns`, {
          method: 'POST',
          headers: { cookie, ...JSON_HEADERS },
          body: JSON.stringify({ title: 'X' }),
        })
      ).status;

    const noteRes = await fixture.app.request('/api/docs', {
      method: 'POST',
      headers: { cookie: alice, ...JSON_HEADERS },
      body: JSON.stringify({ kind: 'note' }),
    });
    const note = (await body(noteRes)) as { id: string };
    assert.equal(await post(note.id, alice), 400);
    assert.equal(await post('nope', alice), 404);
    const privateDocId = await createTable(fixture, alice, ['A'], { private: true });
    assert.equal(await post(privateDocId, bob), 404);
  } finally {
    fixture.db.close();
  }
});

// --- PATCH /api/table-columns/:id ---

test('PATCH column: rename trims, empty allowed; invalid → 400; inaccessible → 404', async () => {
  const fixture = tableFixture();
  try {
    const alice = await fixture.cookie('alice');
    const bob = await fixture.cookie('bob');
    const docId = await createTable(fixture, alice, ['A', 'B']);
    const { columns } = (await body(await getTable(fixture, alice, docId))) as TableData;

    const patch = async (
      columnId: string,
      payload: unknown,
      cookie = alice,
      headers: Record<string, string> = JSON_HEADERS,
    ): Promise<Response> =>
      fixture.app.request(`/api/table-columns/${columnId}`, {
        method: 'PATCH',
        headers: { cookie, ...headers },
        body: JSON.stringify(payload),
      });

    const renamed = await patch(columns[0].id, { title: '  Renamed  ' });
    assert.equal(renamed.status, 200);
    assert.equal(((await body(renamed)) as { title: string }).title, 'Renamed');

    // empty-after-trim is allowed on columns (unlike items)
    const emptied = await patch(columns[1].id, { title: '   ' });
    assert.equal(emptied.status, 200);
    assert.equal(((await body(emptied)) as { title: string }).title, '');

    // missing / non-string title → 400
    assert.equal((await patch(columns[0].id, {})).status, 400);
    assert.equal((await patch(columns[0].id, { title: 42 })).status, 400);
    // wrong content type → 400 (§5.5)
    assert.equal(
      (await patch(columns[0].id, { title: 'X' }, alice, { 'content-type': 'text/plain' })).status,
      400,
    );
    // missing column / private doc to non-owner → 404
    assert.equal((await patch('nope', { title: 'X' })).status, 404);
    const privateDocId = await createTable(fixture, alice, ['P'], { private: true });
    const privateColumn = ((await body(await getTable(fixture, alice, privateDocId))) as TableData)
      .columns[0];
    assert.equal((await patch(privateColumn.id, { title: 'X' }, bob)).status, 404);
  } finally {
    fixture.db.close();
  }
});

// --- DELETE /api/table-columns/:id ---

test('DELETE column: removes column + cascades its cells; last column → 400', async () => {
  const fixture = tableFixture();
  try {
    const alice = await fixture.cookie('alice');
    const docId = await createTable(fixture, alice, ['A', 'B', 'C']);
    const { columns } = (await body(await getTable(fixture, alice, docId))) as TableData;
    const row = await addRow(fixture, alice, docId);
    const set = await setCells(fixture, alice, row.id, {
      [columns[0].id]: 'va',
      [columns[1].id]: 'vb',
      [columns[2].id]: 'vc',
    });
    assert.equal(set.status, 200);

    const del = await fixture.app.request(`/api/table-columns/${columns[1].id}`, {
      method: 'DELETE',
      headers: { cookie: alice },
    });
    assert.equal(del.status, 204);

    const after = (await body(await getTable(fixture, alice, docId))) as TableData;
    assert.deepEqual(after.columns.map((column) => column.title), ['A', 'C']);
    // the deleted column's cell is gone; the others survive
    assert.deepEqual(after.rows[0].cells, { [columns[0].id]: 'va', [columns[2].id]: 'vc' });

    // last remaining column cannot be deleted
    await fixture.app.request(`/api/table-columns/${columns[0].id}`, {
      method: 'DELETE',
      headers: { cookie: alice },
    });
    const lastRes = await fixture.app.request(`/api/table-columns/${columns[2].id}`, {
      method: 'DELETE',
      headers: { cookie: alice },
    });
    assert.equal(lastRes.status, 400);

    // missing column → 404; private doc to non-owner → 404
    assert.equal(
      (
        await fixture.app.request('/api/table-columns/nope', {
          method: 'DELETE',
          headers: { cookie: alice },
        })
      ).status,
      404,
    );
    const bob = await fixture.cookie('bob');
    const privateDocId = await createTable(fixture, alice, ['A', 'B'], { private: true });
    const privateColumns = ((await body(await getTable(fixture, alice, privateDocId))) as TableData)
      .columns;
    assert.equal(
      (
        await fixture.app.request(`/api/table-columns/${privateColumns[0].id}`, {
          method: 'DELETE',
          headers: { cookie: bob },
        })
      ).status,
      404,
    );
  } finally {
    fixture.db.close();
  }
});

// --- PATCH /api/docs/:id/table/columns/reorder ---

test('column reorder: permutation repositions + publishes doc.upsert', async () => {
  const fixture = tableFixture();
  try {
    const alice = await fixture.cookie('alice');
    const docId = await createTable(fixture, alice, ['A', 'B', 'C']);
    const { columns } = (await body(await getTable(fixture, alice, docId))) as TableData;
    const ids = columns.map((column) => column.id);

    const res = await fixture.app.request(`/api/docs/${docId}/table/columns/reorder`, {
      method: 'PATCH',
      headers: { cookie: alice, ...JSON_HEADERS },
      body: JSON.stringify({ ids: [ids[2], ids[0], ids[1]] }), // C, A, B
    });
    assert.equal(res.status, 204);

    const after = (await body(await getTable(fixture, alice, docId))) as TableData;
    assert.deepEqual(after.columns.map((column) => column.title), ['C', 'A', 'B']);
    assert.deepEqual(after.columns.map((column) => column.position), [0, 1, 2]);
    assert.ok(
      fixture.events.some((event) => event.type === 'doc.upsert' && event.docId === docId),
      'expected a doc.upsert event',
    );
  } finally {
    fixture.db.close();
  }
});

test('column reorder: non-permutation → 400, order unchanged; empty/oversized → 400', async () => {
  const fixture = tableFixture();
  try {
    const alice = await fixture.cookie('alice');
    const docId = await createTable(fixture, alice, ['A', 'B', 'C']);
    const { columns } = (await body(await getTable(fixture, alice, docId))) as TableData;
    const ids = columns.map((column) => column.id);

    const reorder = async (idsValue: unknown): Promise<Response> =>
      fixture.app.request(`/api/docs/${docId}/table/columns/reorder`, {
        method: 'PATCH',
        headers: { cookie: alice, ...JSON_HEADERS },
        body: JSON.stringify({ ids: idsValue }),
      });

    assert.equal((await reorder([ids[0], ids[1]])).status, 400); // missing
    assert.equal((await reorder([ids[0], ids[1], 'nope'])).status, 400); // foreign
    assert.equal((await reorder([ids[0], ids[0], ids[1]])).status, 400); // duplicate
    assert.equal((await reorder([])).status, 400); // empty
    assert.equal((await reorder(Array.from({ length: 501 }, (_, i) => `x${i}`))).status, 400); // > 500

    const after = (await body(await getTable(fixture, alice, docId))) as TableData;
    assert.deepEqual(after.columns.map((column) => column.title), ['A', 'B', 'C']);
  } finally {
    fixture.db.close();
  }
});

test('column reorder: another user cannot reorder a private table → 404', async () => {
  const fixture = tableFixture();
  try {
    const alice = await fixture.cookie('alice');
    const bob = await fixture.cookie('bob');
    const docId = await createTable(fixture, alice, ['A', 'B'], { private: true });
    const { columns } = (await body(await getTable(fixture, alice, docId))) as TableData;
    const res = await fixture.app.request(`/api/docs/${docId}/table/columns/reorder`, {
      method: 'PATCH',
      headers: { cookie: bob, ...JSON_HEADERS },
      body: JSON.stringify({ ids: columns.map((column) => column.id).reverse() }),
    });
    assert.equal(res.status, 404);
  } finally {
    fixture.db.close();
  }
});

// --- POST /api/docs/:id/table/rows ---

test('POST rows: appends empty rows with incrementing positions', async () => {
  const fixture = tableFixture();
  try {
    const alice = await fixture.cookie('alice');
    const docId = await createTable(fixture, alice, ['A']);
    const first = await addRow(fixture, alice, docId);
    const second = await addRow(fixture, alice, docId);
    assert.equal(first.position, 0);
    assert.equal(second.position, 1);
    assert.deepEqual(first.cells, {});

    const data = (await body(await getTable(fixture, alice, docId))) as TableData;
    assert.equal(data.rows.length, 2);
    assert.deepEqual(data.rows.map((row) => row.position), [0, 1]);
  } finally {
    fixture.db.close();
  }
});

test('POST rows: wrong kind 400, missing/private 404', async () => {
  const fixture = tableFixture();
  try {
    const alice = await fixture.cookie('alice');
    const bob = await fixture.cookie('bob');
    const post = async (docId: string, cookie: string): Promise<number> =>
      (
        await fixture.app.request(`/api/docs/${docId}/table/rows`, {
          method: 'POST',
          headers: { cookie },
        })
      ).status;

    const noteRes = await fixture.app.request('/api/docs', {
      method: 'POST',
      headers: { cookie: alice, ...JSON_HEADERS },
      body: JSON.stringify({ kind: 'note' }),
    });
    const note = (await body(noteRes)) as { id: string };
    assert.equal(await post(note.id, alice), 400);
    assert.equal(await post('nope', alice), 404);
    const privateDocId = await createTable(fixture, alice, ['A'], { private: true });
    assert.equal(await post(privateDocId, bob), 404);
  } finally {
    fixture.db.close();
  }
});

// --- PATCH /api/table-rows/:id ---

test("PATCH cells: partial upsert, '' clears, verbatim storage", async () => {
  const fixture = tableFixture();
  try {
    const alice = await fixture.cookie('alice');
    const docId = await createTable(fixture, alice, ['A', 'B', 'C']);
    const { columns } = (await body(await getTable(fixture, alice, docId))) as TableData;
    const row = await addRow(fixture, alice, docId);

    const first = await setCells(fixture, alice, row.id, {
      [columns[0].id]: 'one',
      [columns[1].id]: 'two',
    });
    assert.equal(first.status, 200);
    assert.deepEqual(((await body(first)) as { cells: Record<string, string> }).cells, {
      [columns[0].id]: 'one',
      [columns[1].id]: 'two',
    });

    // partial: only the given key changes; verbatim (no trim); '' clears
    const second = await setCells(fixture, alice, row.id, {
      [columns[1].id]: '  padded  ',
      [columns[2].id]: '',
    });
    assert.equal(second.status, 200);
    assert.deepEqual(((await body(second)) as { cells: Record<string, string> }).cells, {
      [columns[0].id]: 'one',
      [columns[1].id]: '  padded  ',
      [columns[2].id]: '',
    });

    const after = (await body(await getTable(fixture, alice, docId))) as TableData;
    assert.deepEqual(after.rows[0].cells, {
      [columns[0].id]: 'one',
      [columns[1].id]: '  padded  ',
      [columns[2].id]: '',
    });
  } finally {
    fixture.db.close();
  }
});

test('PATCH cells: unknown column / non-string value / missing cells → 400', async () => {
  const fixture = tableFixture();
  try {
    const alice = await fixture.cookie('alice');
    const docId = await createTable(fixture, alice, ['A']);
    const { columns } = (await body(await getTable(fixture, alice, docId))) as TableData;
    const row = await addRow(fixture, alice, docId);

    // unknown column id (also covers a foreign column of another table)
    assert.equal((await setCells(fixture, alice, row.id, { nope: 'x' })).status, 400);
    // non-string value
    assert.equal((await setCells(fixture, alice, row.id, { [columns[0].id]: 42 })).status, 400);
    // missing cells → 400
    const noCells = await fixture.app.request(`/api/table-rows/${row.id}`, {
      method: 'PATCH',
      headers: { cookie: alice, ...JSON_HEADERS },
      body: JSON.stringify({}),
    });
    assert.equal(noCells.status, 400);
    // wrong content type → 400 (§5.5)
    assert.equal(
      (
        await setCells(fixture, alice, row.id, { [columns[0].id]: 'x' }, { 'content-type': 'text/plain' })
      ).status,
      400,
    );
    // missing row → 404
    assert.equal((await setCells(fixture, alice, 'nope', { [columns[0].id]: 'x' })).status, 404);

    // nothing was written by the rejected calls
    const data = (await body(await getTable(fixture, alice, docId))) as TableData;
    assert.deepEqual(data.rows[0].cells, {});
  } finally {
    fixture.db.close();
  }
});

test('PATCH cells: another user cannot write a private table → 404', async () => {
  const fixture = tableFixture();
  try {
    const alice = await fixture.cookie('alice');
    const bob = await fixture.cookie('bob');
    const docId = await createTable(fixture, alice, ['A'], { private: true });
    const { columns } = (await body(await getTable(fixture, alice, docId))) as TableData;
    const row = await addRow(fixture, alice, docId);
    assert.equal((await setCells(fixture, bob, row.id, { [columns[0].id]: 'x' })).status, 404);
  } finally {
    fixture.db.close();
  }
});

// --- DELETE /api/table-rows/:id ---

test('DELETE row: removes the row and cascades its cells', async () => {
  const fixture = tableFixture();
  try {
    const alice = await fixture.cookie('alice');
    const docId = await createTable(fixture, alice, ['A', 'B']);
    const { columns } = (await body(await getTable(fixture, alice, docId))) as TableData;
    const row = await addRow(fixture, alice, docId);
    await addRow(fixture, alice, docId);
    await setCells(fixture, alice, row.id, { [columns[0].id]: 'gone soon' });

    const del = await fixture.app.request(`/api/table-rows/${row.id}`, {
      method: 'DELETE',
      headers: { cookie: alice },
    });
    assert.equal(del.status, 204);

    const cellCount = Number(
      (
        fixture.db.raw
          .prepare('SELECT COUNT(*) AS n FROM table_cells WHERE row_id = ?')
          .get(row.id) as { n: number }
      ).n,
    );
    assert.equal(cellCount, 0);
    const data = (await body(await getTable(fixture, alice, docId))) as TableData;
    assert.equal(data.rows.length, 1);

    // missing row → 404; private doc to non-owner → 404
    assert.equal(
      (
        await fixture.app.request('/api/table-rows/nope', {
          method: 'DELETE',
          headers: { cookie: alice },
        })
      ).status,
      404,
    );
    const bob = await fixture.cookie('bob');
    const privateDocId = await createTable(fixture, alice, ['A'], { private: true });
    const privateRow = await addRow(fixture, alice, privateDocId);
    assert.equal(
      (
        await fixture.app.request(`/api/table-rows/${privateRow.id}`, {
          method: 'DELETE',
          headers: { cookie: bob },
        })
      ).status,
      404,
    );
  } finally {
    fixture.db.close();
  }
});

// --- DocSummary.rowCount + doc-delete cascade ---

test('DocSummary.rowCount tracks table rows; 0 for other kinds', async () => {
  const fixture = tableFixture();
  try {
    const alice = await fixture.cookie('alice');
    const docId = await createTable(fixture, alice, ['A']);
    const noteRes = await fixture.app.request('/api/docs', {
      method: 'POST',
      headers: { cookie: alice, ...JSON_HEADERS },
      body: JSON.stringify({ kind: 'note', title: 'N' }),
    });
    const note = (await body(noteRes)) as { id: string };

    const listDocs = async (): Promise<Record<string, { kind: string; rowCount: number }>> => {
      const res = await fixture.app.request('/api/docs', { headers: { cookie: alice } });
      return Object.fromEntries(
        ((await body(res)) as Array<{ id: string; kind: string; rowCount: number }>).map(
          (doc) => [doc.id, doc],
        ),
      );
    };

    assert.equal((await listDocs())[docId].rowCount, 0);
    await addRow(fixture, alice, docId);
    const second = await addRow(fixture, alice, docId);
    assert.equal((await listDocs())[docId].rowCount, 2);
    assert.equal((await listDocs())[note.id].rowCount, 0);

    await fixture.app.request(`/api/table-rows/${second.id}`, {
      method: 'DELETE',
      headers: { cookie: alice },
    });
    assert.equal((await listDocs())[docId].rowCount, 1);
  } finally {
    fixture.db.close();
  }
});

test('deleting a table doc cascades columns, rows and cells', async () => {
  const fixture = tableFixture();
  try {
    const alice = await fixture.cookie('alice');
    const docId = await createTable(fixture, alice, ['A', 'B']);
    const { columns } = (await body(await getTable(fixture, alice, docId))) as TableData;
    const row = await addRow(fixture, alice, docId);
    await setCells(fixture, alice, row.id, { [columns[0].id]: 'x' });

    const del = await fixture.app.request(`/api/docs/${docId}`, {
      method: 'DELETE',
      headers: { cookie: alice },
    });
    assert.equal(del.status, 204);

    const count = (sql: string): number =>
      Number((fixture.db.raw.prepare(sql).get() as { n: number }).n);
    assert.equal(count(`SELECT COUNT(*) AS n FROM table_columns WHERE doc_id = '${docId}'`), 0);
    assert.equal(count(`SELECT COUNT(*) AS n FROM table_rows WHERE doc_id = '${docId}'`), 0);
    assert.equal(count(`SELECT COUNT(*) AS n FROM table_cells WHERE row_id = '${row.id}'`), 0);
  } finally {
    fixture.db.close();
  }
});

// --- v1→v2 migration (PLAN §15.3) ---

/**
 * Builds a true v1 fixture db (pre-v0.3 schema: docs.kind CHECK without
 * 'table', no schema_version row) with raw SQL — the only way to get a v1
 * database, since openDb migrates on open. The "db.ts is the only node:sqlite
 * importer" boundary is about app code; this test deliberately reaches past
 * it to prove the migration works on a real v1 file.
 */
const seedV1Db = (path: string): { userId: string; noteId: string; listId: string } => {
  const seed = new DatabaseSync(path);
  seed.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE users (
      id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE,
      pw_hash TEXT NOT NULL, pw_salt TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE docs (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id),
      private INTEGER NOT NULL DEFAULT 0,
      kind TEXT NOT NULL CHECK (kind IN ('note', 'checklist')),
      title TEXT NOT NULL DEFAULT '', content TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE items (
      id TEXT PRIMARY KEY, doc_id TEXT NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
      text TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0, position INTEGER NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE INDEX idx_items_doc ON items(doc_id, position);
  `);
  const now = Date.now();
  seed
    .prepare('INSERT INTO users (id, username, pw_hash, pw_salt, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('u1', 'alice', 'hash', 'salt', now);
  seed
    .prepare(
      'INSERT INTO docs (id, owner_id, private, kind, title, content, created_at, updated_at) VALUES (?, ?, 0, ?, ?, ?, ?, ?)',
    )
    .run('d-note', 'u1', 'note', 'Old note', 'still here', now, now);
  seed
    .prepare(
      'INSERT INTO docs (id, owner_id, private, kind, title, content, created_at, updated_at) VALUES (?, ?, 0, ?, ?, ?, ?, ?)',
    )
    .run('d-list', 'u1', 'checklist', 'Old list', '', now, now);
  seed
    .prepare(
      'INSERT INTO items (id, doc_id, text, done, position, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?, ?)',
    )
    .run('i1', 'd-list', 'Milk', 0, now, now);
  seed
    .prepare(
      'INSERT INTO items (id, doc_id, text, done, position, created_at, updated_at) VALUES (?, ?, ?, 1, 1, ?, ?)',
    )
    .run('i2', 'd-list', 'Bread', now, now);

  // the fixture really is v1: kind='table' must be rejected by the CHECK
  assert.throws(() =>
    seed
      .prepare(
        'INSERT INTO docs (id, owner_id, private, kind, title, content, created_at, updated_at) VALUES (?, ?, 0, ?, ?, ?, ?, ?)',
      )
      .run('d-table', 'u1', 'table', 'Nope', '', now, now),
  );
  seed.close();
  return { userId: 'u1', noteId: 'd-note', listId: 'd-list' };
};

test('migration v1→v2: v1 db survives openDb, keeps docs/items, accepts tables (§15.3)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'notesy-t1-'));
  const path = join(dir, 'v1.db');
  try {
    const fixtureIds = seedV1Db(path);

    const migrated = openDb(path);
    try {
      // version stamped to 2
      const version = (
        migrated.raw
          .prepare("SELECT value FROM meta WHERE key = 'schema_version'")
          .get() as { value: string }
      ).value;
      assert.equal(version, '2');

      // old docs intact (kinds, titles, contents). node:sqlite rows have a
      // null prototype — spread into plain objects for deepStrictEqual.
      const docs = (
        migrated.raw.prepare('SELECT id, kind, title, content FROM docs ORDER BY id').all() as
          Array<{ id: string; kind: string; title: string; content: string }>
      ).map((doc) => ({ ...doc }));
      assert.deepEqual(docs, [
        { id: 'd-list', kind: 'checklist', title: 'Old list', content: '' },
        { id: 'd-note', kind: 'note', title: 'Old note', content: 'still here' },
      ]);

      // items intact (the FK-cascade trap the probe caught — DROP TABLE with
      // FKs ON would have wiped them)
      const itemCount = Number(
        (migrated.raw.prepare('SELECT COUNT(*) AS n FROM items').get() as { n: number }).n,
      );
      assert.equal(itemCount, 2);
      assert.deepEqual(migrated.raw.prepare('PRAGMA foreign_key_check').all(), []);

      // kind='table' is now accepted
      const tableDoc = store.createDoc(migrated, {
        kind: 'table',
        ownerId: fixtureIds.userId,
        columns: ['A', 'B'],
      });
      assert.equal(tableDoc.kind, 'table');
      const table = store.listTable(migrated, tableDoc.id);
      assert.deepEqual(table.columns.map((column) => column.title), ['A', 'B']);
    } finally {
      migrated.close();
    }

    // idempotent: reopening a v2 db is a no-op, everything survives
    const reopened = openDb(path);
    try {
      const version = (
        reopened.raw
          .prepare("SELECT value FROM meta WHERE key = 'schema_version'")
          .get() as { value: string }
      ).value;
      assert.equal(version, '2');
      const docCount = Number(
        (reopened.raw.prepare('SELECT COUNT(*) AS n FROM docs').get() as { n: number }).n,
      );
      assert.equal(docCount, 3); // note + checklist + the table created above
      const columnCount = Number(
        (
          reopened.raw
            .prepare('SELECT COUNT(*) AS n FROM table_columns')
            .get() as { n: number }
        ).n,
      );
      assert.equal(columnCount, 2);
      assert.deepEqual(reopened.raw.prepare('PRAGMA foreign_key_check').all(), []);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});