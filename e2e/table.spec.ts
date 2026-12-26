/**
 * E2E specs for the table feature (v0.3, PLAN §15.7 batch T3) — the eight
 * scenarios of the T3 acceptance row, in order.
 *
 * Patterns per e2e/smoke.spec.ts's header: fresh docs per spec (the scratch
 * server reseeds per run), role/label selectors first + the §15.5 DOM
 * contract where it prescribes them, no sleeps (expect auto-retries),
 * reload-to-prove-persistence at the end of mutation specs.
 *
 * Scoping note: BOTH layouts (table + cards) are always in the DOM — every
 * `.col-title` exists twice per column. Selectors here are scoped to the
 * layout they mean (th.table-col for table mode, .table-card for cards) or
 * to real rows via [data-row-id] (temp rows carry [data-temp-id] instead).
 */
import { test, expect } from './fixtures.js';
import { login, createTable, addRow, setCell, confirmDelete } from './helpers.js';

test.beforeEach(async ({ page }) => {
  await login(page);
});

test('1. setup dialog creates a table with N titled columns', async ({ page }) => {
  // Dialog mechanics: default 3 title inputs; the count input syncs the
  // list and preserves already-typed titles.
  await page.getByRole('button', { name: '+ Table' }).click();
  const dialog = page.locator('.table-setup-dialog');
  await expect(dialog).toBeVisible();
  await expect(page.locator('.setup-col-title')).toHaveCount(3);
  await page.locator('#setup-columns').fill('2');
  await expect(page.locator('.setup-col-title')).toHaveCount(2);
  await page.locator('.setup-col-title').nth(0).fill('Kept');
  await page.locator('#setup-columns').fill('4');
  await expect(page.locator('.setup-col-title')).toHaveCount(4);
  await expect(page.locator('.setup-col-title').nth(0)).toHaveValue('Kept');
  // Cancel closes without creating.
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);

  // Create with explicit titles → the table view.
  await createTable(page, 3, ['Item', 'Price', 'Notes']);
  await expect(page.locator('.table-view')).toHaveAttribute('data-cols', '3');
  await expect(page.locator('th.table-col .col-title')).toHaveText(['Item', 'Price', 'Notes']);
  await expect(page.getByLabel('Document title')).toHaveValue('Untitled table');
  await expect(page.locator('.empty')).toHaveText('No rows yet — add the first one.');
});

test('2. column rename, add and delete (last column protected)', async ({ page }) => {
  await createTable(page, 2, ['A', 'B']);
  const headers = page.locator('th.table-col');

  // Rename: click the title → inline input; Enter commits.
  const titleA = headers.nth(0).locator('.col-title');
  await titleA.click();
  const rename = page.locator('input.col-title-edit');
  await expect(rename).toBeVisible();
  await rename.fill('Alpha');
  await rename.press('Enter');
  await expect(titleA).toHaveText('Alpha');

  // Escape cancels — the title stays.
  await titleA.click();
  await rename.fill('Nope');
  await rename.press('Escape');
  await expect(rename).toHaveCount(0);
  await expect(titleA).toHaveText('Alpha');

  // Add column → untitled.
  await page.locator('.btn-add-column').click();
  await expect(headers).toHaveCount(3);
  await expect(headers.nth(2).locator('.col-title')).toHaveText('(untitled)');

  // Delete via the confirm dialog (message names the column + value count).
  await headers.nth(2).locator('.btn-col-delete').click();
  await expect(page.locator('.confirm-message')).toHaveText(
    'Delete column "(untitled)" and its 0 values?',
  );
  await confirmDelete(page);
  await expect(headers).toHaveCount(2);

  // Last-column guard: on a 1-column table the ✕ is disabled.
  await page.getByRole('link', { name: '← All documents' }).click();
  await createTable(page, 1, ['Solo']);
  await expect(page.locator('th.table-col .btn-col-delete')).toBeDisabled();
});

test('3. column reorder persists across reload', async ({ page }) => {
  await createTable(page, 3, ['A', 'B', 'C']);
  const titles = page.locator('th.table-col .col-title');
  await expect(titles).toHaveText(['A', 'B', 'C']);

  // › on the first column = adjacent swap → B, A, C.
  await page.locator('th.table-col').nth(0).locator('.btn-col-move-right').click();
  await expect(titles).toHaveText(['B', 'A', 'C']);

  // Edge buttons disable at the boundaries.
  await expect(page.locator('th.table-col').nth(0).locator('.btn-col-move-left')).toBeDisabled();
  await expect(page.locator('th.table-col').nth(2).locator('.btn-col-move-right')).toBeDisabled();

  // The server is the truth: reload keeps the new order.
  await page.reload();
  await expect(page.locator('.table-view')).toBeVisible();
  await expect(titles).toHaveText(['B', 'A', 'C']);
});

test('4. rows and cell edits persist across reload', async ({ page }) => {
  await createTable(page, 3, ['A', 'B', 'C']);
  await addRow(page, 1);
  await addRow(page, 2);
  const rows = page.locator('tr.table-row[data-row-id]');
  await expect(rows).toHaveCount(2);

  await setCell(page, 0, 1, 'hello');
  await setCell(page, 1, 2, 'world');
  await expect(rows.nth(0).locator('td.table-cell').nth(1).locator('.cell-text')).toHaveText('hello');
  await expect(rows.nth(1).locator('td.table-cell').nth(2).locator('.cell-text')).toHaveText('world');

  // Reload: rows + values come back from the server.
  await page.reload();
  await expect(page.locator('.table-view')).toBeVisible();
  await expect(page.locator('tr.table-row[data-row-id]')).toHaveCount(2);
  await expect(rows.nth(0).locator('td.table-cell').nth(1).locator('.cell-text')).toHaveText('hello');
  await expect(rows.nth(1).locator('td.table-cell').nth(2).locator('.cell-text')).toHaveText('world');
});

test('5. URL cells become underlined links; other text stays plain', async ({ page }) => {
  await createTable(page, 2, ['A', 'B']);
  await addRow(page, 1);
  const row = page.locator('tr.table-row[data-row-id]').first();
  const cellA = row.locator('td.table-cell').nth(0);
  const cellB = row.locator('td.table-cell').nth(1);

  await setCell(page, 0, 0, 'https://example.com/pricelist');
  const link = cellA.locator('a.cell-link');
  await expect(link).toHaveAttribute('href', 'https://example.com/pricelist');
  await expect(link).toHaveAttribute('target', '_blank');
  await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  // Computed style (Playwright has no computed-style matcher): the underline
  // is a user requirement (P-T4) — assert it as the browser computes it.
  const decoration = await link.evaluate((el) => getComputedStyle(el).textDecorationLine);
  expect(decoration).toBe('underline');

  // A non-http(s) scheme is not a link (P-T4: whole-cell http(s) only).
  await setCell(page, 0, 1, 'ftp://example.com/file');
  await expect(cellB.locator('.cell-text')).toHaveText('ftp://example.com/file');
  await expect(cellB.locator('a.cell-link')).toHaveCount(0);
});

test('6. numeric columns sum; text-only columns do not', async ({ page }) => {
  await createTable(page, 2, ['Qty', 'Notes']);
  await addRow(page, 1);
  await addRow(page, 2);
  await addRow(page, 3);
  await setCell(page, 0, 0, '1');
  await setCell(page, 1, 0, '2');
  await setCell(page, 2, 0, 'abc'); // non-numeric: ignored, not disqualifying
  await setCell(page, 0, 1, 'x');
  await setCell(page, 1, 1, 'y');

  const sums = page.locator('tfoot .table-sums');
  await expect(sums).toBeVisible();
  // No label column: each total sits under its own column with a small
  // "sum" hint (user 2026-12-26); the trailing filler covers the delete col.
  await expect(sums.locator('.sum-label')).toHaveCount(0);
  await expect(page.locator('thead th.table-filler')).toHaveCount(1);
  const qtyCol = await page.locator('th.table-col').nth(0).getAttribute('data-col-id');
  const notesCol = await page.locator('th.table-col').nth(1).getAttribute('data-col-id');
  // Strict majority (2 of 3 non-empty cells numeric) → sums numeric cells only.
  await expect(sums.locator(`td[data-col="${qtyCol}"] .sum-hint`)).toHaveText('sum');
  await expect(sums.locator(`td[data-col="${qtyCol}"] .sum-value`)).toHaveText('3');
  // All-text column → no total, no hint.
  await expect(sums.locator(`td[data-col="${notesCol}"]`)).toHaveText('');

  // Float noise is formatted away: 1 + 2 + 0.1 → "3.1".
  await setCell(page, 2, 0, '0.1');
  await expect(sums.locator(`td[data-col="${qtyCol}"] .sum-value`)).toHaveText('3.1');

  // No qualifying column anywhere → no tfoot at all.
  await page.getByRole('link', { name: '← All documents' }).click();
  await createTable(page, 1, ['Text']);
  await addRow(page, 1);
  await setCell(page, 0, 0, 'hello');
  await expect(page.locator('tfoot')).toHaveCount(0);
});

test('7. narrow viewport: >3 columns show cards, 3 columns stay a table', async ({ page }) => {
  await createTable(page, 4, ['A', 'B', 'C', 'D']);
  await addRow(page, 1);
  const view = page.locator('.table-view');

  // 390 px (phone) + 4 columns → stacked cards (P-T3: ≤640 px AND >3 cols).
  await page.setViewportSize({ width: 390, height: 800 });
  await expect(view).toHaveClass(/is-cards/);
  await expect(page.locator('.table-cards')).toBeVisible();
  await expect(page.locator('.table-scroll')).toBeHidden();
  await expect(page.locator('.table-card[data-row-id]')).toHaveCount(1);

  // Back to desktop → the real table again.
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(view).not.toHaveClass(/is-cards/);
  await expect(page.locator('.table-scroll')).toBeVisible();
  await expect(page.locator('.table-cards')).toBeHidden();

  // 3 columns never card — even at 390 px.
  await page.setViewportSize({ width: 390, height: 800 });
  await page.getByRole('link', { name: '← All documents' }).click();
  await createTable(page, 3, ['A', 'B', 'C']);
  await expect(view).not.toHaveClass(/is-cards/);
  await expect(page.locator('.table-scroll')).toBeVisible();
});

test('8. row deletion goes through the confirm dialog', async ({ page }) => {
  await createTable(page, 2, ['A', 'B']);
  await addRow(page, 1);
  await addRow(page, 2);
  const rows = page.locator('tr.table-row[data-row-id]');
  await expect(rows).toHaveCount(2);

  // Cancel keeps the row.
  await rows.nth(0).locator('.btn-row-delete').click();
  await expect(page.locator('.confirm-message')).toHaveText('Delete this row?');
  await page.locator('.confirm-dialog').getByRole('button', { name: 'Cancel' }).click();
  await expect(page.locator('.confirm-dialog')).toHaveCount(0);
  await expect(rows).toHaveCount(2);

  // Delete removes it.
  await rows.nth(0).locator('.btn-row-delete').click();
  await confirmDelete(page);
  await expect(rows).toHaveCount(1);
});