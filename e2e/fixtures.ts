/**
 * Shared e2e fixtures (PLAN §15.6; v0.4 A5 adds `page2`).
 *
 * `test` replaces the @playwright/test export in every spec. It adds:
 *  - an auto-fixture forcing `navigator.onLine === true` on `page` from the
 *    first script onward,
 *  - `page2`: a SECOND browser context (own cookies → a second signed-in
 *    user) with the same forced-online script — the sharing/pin specs run
 *    two-user round-trips through it.
 *
 * Why force online: headless Chromium in restricted containers (no
 * network-manager signals) reports navigator.onLine === false even though
 * HTTP works — observed 2026-12-25 in the agent sandbox, where the notesy
 * client then routed every mutation into the offline outbox. The e2e suite
 * exercises the ONLINE flow, so the online state is forced deterministically
 * instead of depending on host network reporting. The script is a shared
 * const so the `page` and `page2` fixtures can't drift. Offline behaviour
 * stays manual (PLAN §9).
 */
import { test as base, type Page } from '@playwright/test';

const forceOnlineScript = (): void => {
  Object.defineProperty(navigator, 'onLine', {
    get: () => true,
    configurable: true,
  });
};

export const test = base.extend<{ forceOnline: void; page2: Page }>({
  forceOnline: [
    async ({ page }, use) => {
      await page.addInitScript(forceOnlineScript);
      await use();
    },
    { auto: true },
  ],
  page2: async ({ browser }, use) => {
    const context = await browser.newContext();
    await context.addInitScript(forceOnlineScript);
    const page = await context.newPage();
    await use(page);
    await context.close();
  },
});

export { expect } from '@playwright/test';