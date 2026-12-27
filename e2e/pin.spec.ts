/**
 * Pinned-documents e2e (v0.4 A5, PLAN §16.12): the burger Pin/Unpin flow,
 * the float-to-top + 📌 badge, persistence, and per-user isolation (P-A10 —
 * e2e2's list is untouched by e2e's pin). Offline pinning stays manual (§9).
 */
import { test, expect } from './fixtures.js';
import { login, openSharing, saveAccess } from './helpers.js';
import type { Page } from '@playwright/test';

const E2E2 = { username: 'e2e2', password: 'e2e2-password' };

/** Create a note with the given title; ends in its doc view; returns its id. */
const createNote = async (page: Page, title: string): Promise<string> => {
  await page.getByRole('button', { name: '+ Note' }).click();
  await page.getByLabel('Document title').fill(title);
  await expect(page.locator('.save-indicator')).toHaveAttribute(
    'data-state',
    'saved',
  );
  return new URL(page.url()).hash.replace('#/doc/', '');
};

const backToList = async (page: Page): Promise<void> => {
  await page.getByRole('link', { name: '← All documents' }).click();
  await expect(page.locator('.doc-list')).toBeVisible();
};

/** The two spec docs' titles, in list order (other specs' docs filtered out;
 *  the server is shared across specs in a run). */
const specTitles = (page: Page, names: string[]) =>
  page
    .locator('.doc-list .card-title')
    .filter({ hasText: new RegExp(`^(${names.join('|')})$`) });

const pinItem = (page: Page) =>
  page.locator('.burger-menu .menu-item[data-action="pin"]');

test('Pin floats a doc to the top + 📌 badge, persists; unpin restores the order', async ({
  page,
}) => {
  await login(page);
  await createNote(page, 'PinA');
  await backToList(page);
  await createNote(page, 'PinB'); // newer → first by default
  await backToList(page);

  // default order: most recently updated first
  await expect(specTitles(page, ['PinA', 'PinB']).nth(0)).toHaveText('PinB');
  await expect(specTitles(page, ['PinA', 'PinB']).nth(1)).toHaveText('PinA');

  // pin A from its doc view
  await page.locator('.doc-list .card').filter({ hasText: 'PinA' }).click();
  await page.locator('.btn-burger').click();
  await expect(pinItem(page)).toHaveText('Pin');
  await pinItem(page).click();
  await backToList(page);

  // A jumps to first even though B is newer (P-A11), with the 📌 badge
  await expect(specTitles(page, ['PinA', 'PinB']).nth(0)).toHaveText('PinA');
  await expect(specTitles(page, ['PinA', 'PinB']).nth(1)).toHaveText('PinB');
  await expect(
    page.locator('.doc-list .card').filter({ hasText: 'PinA' }).locator('.badge-pin'),
  ).toBeVisible();
  await expect(
    page.locator('.doc-list .card').filter({ hasText: 'PinB' }).locator('.badge-pin'),
  ).toHaveCount(0);

  // reload → the pin persists
  await page.reload();
  await expect(specTitles(page, ['PinA', 'PinB']).nth(0)).toHaveText('PinA');
  await expect(
    page.locator('.doc-list .card').filter({ hasText: 'PinA' }).locator('.badge-pin'),
  ).toBeVisible();

  // unpin → B is first again, badge gone; the menu item's label flipped
  await page.locator('.doc-list .card').filter({ hasText: 'PinA' }).click();
  await page.locator('.btn-burger').click();
  await expect(pinItem(page)).toHaveText('Unpin');
  await pinItem(page).click();
  await backToList(page);
  await expect(specTitles(page, ['PinA', 'PinB']).nth(0)).toHaveText('PinB');
  await expect(
    page.locator('.doc-list .card').filter({ hasText: 'PinA' }).locator('.badge-pin'),
  ).toHaveCount(0);
});

test('pins are per-user: e2e2\'s list is untouched by e2e\'s pin (P-A10)', async ({
  page,
  page2,
}) => {
  await login(page);
  await createNote(page, 'IsoA');
  await backToList(page);
  await page.locator('.doc-list .card').filter({ hasText: 'IsoA' }).click();
  await openSharing(page);
  await saveAccess(page, 'e2e2', true);

  // e2e2 creates their own doc (newer than IsoA)
  await login(page2, E2E2);
  await createNote(page2, 'IsoC');
  await backToList(page2);
  const e2e2Titles = specTitles(page2, ['IsoA', 'IsoC']);
  // before the pin: C newer → first; no badges anywhere for e2e2
  await expect(e2e2Titles.nth(0)).toHaveText('IsoC');
  await expect(e2e2Titles.nth(1)).toHaveText('IsoA');
  await expect(page2.locator('.badge-pin')).toHaveCount(0);

  // e2e pins IsoA (page sits in IsoA's doc view after the share)
  await page.locator('.btn-burger').click();
  await pinItem(page).click();

  // e2e2 reloads: order AND badges untouched — pins are viewer-local
  await page2.reload();
  await expect(e2e2Titles.nth(0)).toHaveText('IsoC');
  await expect(e2e2Titles.nth(1)).toHaveText('IsoA');
  await expect(page2.locator('.badge-pin')).toHaveCount(0);
});