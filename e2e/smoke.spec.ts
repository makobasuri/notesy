/**
 * E2E smoke test — the worked example for future specs (PLAN §15.6).
 *
 * Pattern to copy for new specs:
 *  - every spec starts fresh: the scratch server reseeds per run, and each
 *    spec should create its own docs (no shared fixtures between specs),
 *  - drive the UI the way a user does (clicks, fills, keyboard) — selectors
 *    via roles/labels/text first, data-* attributes where the DOM contract
 *    in PLAN §15.5 prescribes them,
 *  - assert on visible state after actions (Playwright's expect auto-retries;
 *    never sleep),
 *  - reload at the end of mutation specs to prove persistence.
 *
 * Shared gestures (login, table creation, cell editing, …) live in
 * e2e/helpers.ts — e2e/table.spec.ts (v0.3, batch T3) is the worked example
 * at scale.
 */
import { test, expect } from './fixtures.js';
import { login } from './helpers.js';

test('seeded user logs in and creates a note end-to-end', async ({ page }) => {
  await login(page);

  // App shell: the doc-list toolbar.
  await expect(page.getByRole('button', { name: '+ Note' })).toBeVisible();
  await expect(page.getByRole('button', { name: '+ Checklist' })).toBeVisible();

  // Create a note and follow the navigation the client performs.
  await page.getByRole('button', { name: '+ Note' }).click();
  await expect(page.getByLabel('Document title')).toHaveValue('Untitled note');

  // Back to the list: the new doc card is there.
  await page.getByRole('link', { name: '← All documents' }).click();
  await expect(page.locator('.doc-list .card-title', { hasText: 'Untitled note' })).toBeVisible();
});