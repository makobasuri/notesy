/**
 * Access-control e2e (v0.4 A5, PLAN §16.7): private-on-creation, the
 * Sharing grant/revoke round-trip between two accounts, the owner-only
 * Sharing item (P-A4), and the logout move into the burger menu (A1).
 *
 * Two browser contexts: `page` signs in as `e2e`, `page2` as `e2e2`
 * (seeded by scripts/e2e-server.mjs). Selectors per the §16.6 DOM contract.
 */
import { test, expect } from './fixtures.js';
import { login, openSharing, saveAccess } from './helpers.js';
import type { Page } from '@playwright/test';

const E2E2 = { username: 'e2e2', password: 'e2e2-password' };

/** Create a note with the given title; ends in its doc view; returns its id.
 *  Waits for the debounced autosave to land before the caller navigates. */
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

test('new docs are private on creation: 🔒 badge, invisible to others, direct URL 404s', async ({
  page,
  page2,
}) => {
  await login(page);
  const id = await createNote(page, 'Secret plan');
  await backToList(page);

  // the owner's card carries the 🔒 badge (accessCount === 0, P-A8)
  await expect(
    page.locator('.doc-list .card').filter({ hasText: 'Secret plan' })
      .locator('.badge-private'),
  ).toBeVisible();

  // e2e2's list lacks the doc entirely
  await login(page2, E2E2);
  await expect(
    page2.locator('.doc-list .card').filter({ hasText: 'Secret plan' }),
  ).toHaveCount(0);

  // direct URL → the error view (404-never-403, §5.3)
  await page2.goto(`/#/doc/${id}`);
  await expect(page2.locator('.error')).toBeVisible();
});

test('Sharing: grant → grantee sees the doc, edits it, persists across reload', async ({
  page,
  page2,
}) => {
  await login(page);
  // a checklist so e2e2's edit is an item add (§16.7 case 2)
  await page.getByRole('button', { name: '+ Checklist' }).click();
  await page.getByLabel('Document title').fill('Shared groceries');
  await expect(page.locator('.save-indicator')).toHaveAttribute(
    'data-state',
    'saved',
  );

  // owner: burger → Sharing → check e2e2 → Save
  await openSharing(page);
  await saveAccess(page, 'e2e2', true);

  await login(page2, E2E2);
  await page2.locator('.doc-list .card').filter({ hasText: 'Shared groceries' }).click();
  const add = page2.getByPlaceholder('Add item…');
  await add.fill('oat milk');
  await add.press('Enter');
  await expect(page2.locator('.item .item-text', { hasText: 'oat milk' })).toBeVisible();

  // reload proves the edit persisted (not just the optimistic row)
  await page2.reload();
  await expect(page2.locator('.item .item-text', { hasText: 'oat milk' })).toBeVisible();
});

test('Sharing: revoke → the grantee loses the doc', async ({ page, page2 }) => {
  await login(page);
  const id = await createNote(page, 'Revoke me');
  await openSharing(page);
  await saveAccess(page, 'e2e2', true);
  await openSharing(page); // the dialog closed after the grant's Save
  await saveAccess(page, 'e2e2', false); // revoke

  await login(page2, E2E2);
  await expect(
    page2.locator('.doc-list .card').filter({ hasText: 'Revoke me' }),
  ).toHaveCount(0);
  await page2.goto(`/#/doc/${id}`);
  await expect(page2.locator('.error')).toBeVisible();
});

test('a grantee\'s burger menu has NO Sharing item (owner-only, P-A4)', async ({
  page,
  page2,
}) => {
  await login(page);
  await createNote(page, 'Owner only menu');
  await openSharing(page);
  await saveAccess(page, 'e2e2', true);

  await login(page2, E2E2);
  await page2.locator('.doc-list .card').filter({ hasText: 'Owner only menu' }).click();
  await page2.locator('.btn-burger').click();
  const menu = page2.locator('.burger-menu');
  await expect(menu.locator('.menu-item[data-action="sharing"]')).toHaveCount(0);
  await expect(menu.locator('.menu-item[data-action="logout"]')).toBeVisible();
});

test('Log out lives in the burger menu (A1)', async ({ page }) => {
  await login(page);
  await page.locator('.btn-burger').click();
  await page.locator('.burger-menu .menu-item[data-action="logout"]').click();
  // the logout flow lands back on the login screen
  await expect(page.getByLabel('Username')).toBeVisible();
});