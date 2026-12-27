/**
 * Shared e2e helpers (PLAN §15.7, batch T3).
 *
 * One helper = one user gesture, wired to the PLAN §15.5 DOM contract.
 * The specs keep doing the asserting (expect auto-retries — no sleeps in
 * here either); these just keep the gesture code DRY across the table specs.
 */
import type { Page } from '@playwright/test';
import { expect } from './fixtures.js';

/** Log in as a seeded user (default: `e2e`) and wait for the app shell.
 *  v0.4 A5: parameterized for the two-user specs — existing callers pass
 *  nothing and keep the original account. */
export const login = async (
  page: Page,
  { username = 'e2e', password = 'e2e-password' } = {},
): Promise<void> => {
  await page.goto('/');
  // Login screen (aria-labels from main.ts's loginView).
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Log in' }).click();
  await expect(page.getByRole('button', { name: '+ Note' })).toBeVisible();
};

/** Open the burger menu and click its Sharing item (owner doc view only —
 *  the item exists only there, P-A4). Ends with the Sharing dialog open. */
export const openSharing = async (page: Page): Promise<void> => {
  await page.locator('.btn-burger').click();
  await page.locator('.burger-menu .menu-item[data-action="sharing"]').click();
};

/** Grant `username` RW access from the open Sharing dialog: check their row
 *  and Save; waits for the "Access saved" toast. Uncheck instead to revoke. */
export const saveAccess = async (
  page: Page,
  username: string,
  grant: boolean,
): Promise<void> => {
  const dialog = page.locator('.access-dialog');
  await expect(dialog).toBeVisible();
  const check = dialog
    .locator('.access-row')
    .filter({ hasText: new RegExp(`^${username}$`) })
    .locator('.access-check');
  if (grant) await check.check();
  else await check.uncheck();
  await dialog.getByRole('button', { name: 'Save' }).click();
  // .last(): a previous Save's toast may still be on screen (they live 4 s) —
  // the newest one is appended last.
  await expect(
    page.locator('.toast', { hasText: 'Access saved' }).last(),
  ).toBeVisible();
  await expect(dialog).toHaveCount(0);
};

/**
 * Create a table doc through the setup dialog: set the column count, type
 * titles if given (untouched inputs keep their "Column 1..N" defaults),
 * click Create. Ends in the new doc's table view.
 */
export const createTable = async (
  page: Page,
  columnCount: number,
  titles?: string[],
): Promise<void> => {
  await page.getByRole('button', { name: '+ Table' }).click();
  const dialog = page.locator('.table-setup-dialog');
  await expect(dialog).toBeVisible();
  await page.locator('#setup-columns').fill(String(columnCount));
  if (titles) {
    for (const [index, title] of titles.entries()) {
      await page.locator('.setup-col-title').nth(index).fill(title);
    }
  }
  await dialog.getByRole('button', { name: 'Create' }).click();
  await expect(page.locator('.table-view')).toBeVisible();
};

/**
 * Click "+ Row" and wait until exactly `expectedCount` real rows exist.
 * The optimistic temp row carries [data-temp-id], not [data-row-id], so it
 * can't fake the count. Table mode only — card mode has no <tr>s.
 *
 * Retry: a click can be swallowed when a view rebuild replaces the button
 * between Playwright's actionability check and the dispatch (the known
 * gesture race — PLAN §15.9 "e2e flakiness"). Detection is via the NETWORK,
 * not the DOM: a swallowed click fires no POST, a landed one always does —
 * even when rendering stalls (host memory pressure made DOM-based detection
 * double-create rows: a landed click whose temp row the 2 s check missed got
 * retried). So: wait for the POST, retry only when none fired; a landed-but-
 * slow click is never retried, so no double-create. The final count assert
 * still fails loudly on an over-count.
 */
export const addRow = async (page: Page, expectedCount: number): Promise<void> => {
  const rows = page.locator('tr.table-row[data-row-id]');
  for (let attempt = 0; ; attempt++) {
    const posted = page
      .waitForResponse(
        (res) => res.request().method() === 'POST' && res.url().endsWith('/table/rows'),
        { timeout: 3000 },
      )
      .then(
        (res) => res,
        () => null,
      );
    await page.locator('.btn-add-row').click();
    const response = await posted;
    if (response && !response.ok()) {
      // Surface server errors at once instead of waiting out the count below.
      throw new Error(`createRow failed: HTTP ${response.status()}`);
    }
    if (response || attempt >= 2) break; // final assert reports anomalies
  }
  await expect(rows).toHaveCount(expectedCount, { timeout: 15_000 });
};

/** Tap a cell (table mode), type `value`, commit with Enter. Same swallowed-
 *  click retry as addRow: the editor opens locally, so "no editor after the
 *  wait" means the tap never landed. */
export const setCell = async (
  page: Page,
  rowIndex: number,
  columnIndex: number,
  value: string,
): Promise<void> => {
  const cell = page
    .locator('tr.table-row[data-row-id]')
    .nth(rowIndex)
    .locator('td.table-cell[data-cell]')
    .nth(columnIndex);
  const edit = cell.locator('input.cell-edit');
  for (let attempt = 0; ; attempt++) {
    await cell.click();
    const opened = await expect(edit)
      .toBeVisible({ timeout: 3000 })
      .then(
        () => true,
        () => false,
      );
    if (opened || attempt >= 2) {
      await expect(edit).toBeVisible({ timeout: 5000 }); // final: throws if never opened
      break;
    }
  }
  await edit.fill(value);
  await edit.press('Enter');
  await expect(edit).toHaveCount(0);
};

/** Confirm the open destructive dialog (Delete button) and wait for it
 *  to close. */
export const confirmDelete = async (page: Page): Promise<void> => {
  const dialog = page.locator('.confirm-dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Delete' }).click();
  await expect(dialog).toHaveCount(0);
};