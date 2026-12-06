import { expect, test } from '@playwright/test';
import { DECK, anthropicRouter, connect, deckPdf, geminiRouter } from './fixtures.ts';

test.setTimeout(90_000);

test('prints the handout at A4 size whatever the screen width, once the high-severity flag is decided', async ({ page, browser }) => {
  // Every frame's print() records what it would have printed instead of opening the dialog.
  await page.addInitScript(() => {
    window.print = () => {
      const doc = document.documentElement;
      (window.top as unknown as { printed: unknown[] }).printed ??= [];
      (window.top as unknown as { printed: unknown[] }).printed.push({
        zoom: doc.style.zoom,
        pages: doc.querySelectorAll('section.page').length,
        fitted: doc.querySelectorAll('section.page[data-fit]').length,
      });
    };
  });
  await connect(page);
  await page.route('https://generativelanguage.googleapis.com/**', geminiRouter(DECK));
  await page.route('https://api.anthropic.com/**', anthropicRouter({ 2: 'Lead inhibits [[⟨ALA synthase⟩]] (contradict).' }));

  await page.goto('#/handout');
  await page.getByLabel('Lecture PDF', { exact: true }).setInputFiles({ name: 'heme_metabolism_2026.pdf', mimeType: 'application/pdf', buffer: await deckPdf(browser) });
  await page.getByRole('button', { name: 'Start the handout' }).click();
  await page.getByRole('button', { name: 'Preview pages' }).click({ timeout: 60_000 });
  const print = page.getByRole('button', { name: 'Print to PDF' });
  await expect(print).toBeDisabled();
  await expect(print).toHaveAttribute('title', 'Review the high-severity flags first');

  await page.getByRole('link', { name: 'Review 1 flag' }).click();
  await expect(page.locator('.flag').first()).toHaveAttribute('aria-pressed', 'true');
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('a');
  await expect(page.locator('.flag').first()).toContainText('Approved');
  await page.goBack();

  await page.getByRole('button', { name: 'Preview pages' }).click();
  // The cover, three topic pages and the Summary page.
  const pages = 5;
  await expect(page.frameLocator('iframe.preview').locator('section.page')).toHaveCount(pages);
  await expect(print).toBeEnabled();
  await print.click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { printed?: unknown[] }).printed)).toEqual([{ zoom: '', pages, fitted: pages }]);
});
