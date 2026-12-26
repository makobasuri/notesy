/**
 * Shared e2e helpers (PLAN §15.7, batch T3).
 *
 * One helper = one user gesture, wired to the PLAN §15.5 DOM contract.
 * The specs keep doing the asserting (expect auto-retries — no sleeps in
 * here either); these just keep the gesture code DRY across the table specs.
 */
import type { Page } from '@playwright/test';
import { expect } from './fixtures.js';

/** Log in as the seeded e2e user and wait for the app shell. */
export const login = async (page: Page): Promise<void> => {
  await page.goto('/');
  // Login screen (aria-labels from main.ts's loginView).
  await page.getByLabel('Username').fill('e2e');
  await page.getByLabel('Password').fill('e2e-password');
  await page.getByRole('button', { name: 'Log in' }).click();
  await expect(page.getByRole('button', { name: '+ Note' })).toBeVisible();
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
 */
export const addRow = async (page: Page, expectedCount: number): Promise<void> => {
  await page.locator('.btn-add-row').click();
  await expect(page.locator('tr.table-row[data-row-id]')).toHaveCount(expectedCount);
};

/** Tap a cell (table mode), type `value`, commit with Enter. */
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
  await cell.click();
  const edit = cell.locator('input.cell-edit');
  await expect(edit).toBeVisible();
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