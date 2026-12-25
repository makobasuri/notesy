/**
 * Shared e2e fixtures (PLAN §15.6).
 *
 * `test` replaces the @playwright/test export in every spec. It adds one
 * auto-fixture: pages report `navigator.onLine === true` from the first
 * script onward.
 *
 * Why: headless Chromium in restricted containers (no network-manager
 * signals) reports navigator.onLine === false even though HTTP works —
 * observed 2026-12-25 in the agent sandbox, where the notesy client then
 * routed every mutation into the offline outbox. The e2e suite exercises
 * the ONLINE flow, so the online state is forced deterministically instead
 * of depending on host network reporting. Offline behaviour stays manual
 * (PLAN §9 — it was already a manual/device checklist item).
 */
import { test as base } from '@playwright/test';

export const test = base.extend<{ forceOnline: void }>({
  forceOnline: [
    async ({ page }, use) => {
      await page.addInitScript(() => {
        Object.defineProperty(navigator, 'onLine', {
          get: () => true,
          configurable: true,
        });
      });
      await use();
    },
    { auto: true },
  ],
});

export { expect } from '@playwright/test';