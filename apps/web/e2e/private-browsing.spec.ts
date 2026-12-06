import { chromium, expect, test } from '@playwright/test';
import { DECK, anthropicRouter, connect, deckPdf, geminiRouter } from './fixtures.ts';

test.setTimeout(90_000);

// The lecture PDF is printed by Chromium, since WebKit cannot print a page to PDF.
let lecturePdf: Buffer;
test.beforeAll(async () => {
  const printer = await chromium.launch();
  lecturePdf = await deckPdf(printer);
  await printer.close();
});

test('starts a handout in a private window and shows its pages', async ({ page }) => {
  await connect(page);
  await page.route('https://generativelanguage.googleapis.com/**', geminiRouter(DECK));
  await page.route('https://api.anthropic.com/**', anthropicRouter());

  await page.goto('#/handout');
  await page.getByLabel('Lecture PDF', { exact: true }).setInputFiles({ name: 'heme_metabolism_2026.pdf', mimeType: 'application/pdf', buffer: lecturePdf });
  await page.getByRole('button', { name: 'Start the handout' }).click();
  await page.getByRole('button', { name: 'Preview pages' }).click({ timeout: 60_000 });
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.frameLocator('iframe.preview').locator('figure.slide img').first()).toHaveJSProperty('complete', true);
  expect(await page.frameLocator('iframe.preview').locator('figure.slide img').first().evaluate((img) => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
});

test('starts a deck in a private window', async ({ page }) => {
  await connect(page);
  // The models never answer, so the deck stays at its first model Stage.
  await page.route('https://generativelanguage.googleapis.com/**', () => {});
  await page.route('https://api.anthropic.com/**', () => {});

  await page.goto('#/tutoring');
  await page.getByLabel('Course or block').fill('Heme I');
  await page.getByLabel('Lecture handouts and lab manuals (PDF)').setInputFiles({ name: 'Heme metabolism.pdf', mimeType: 'application/pdf', buffer: lecturePdf });
  await page.getByRole('button', { name: 'Build the deck' }).click();
  await expect(page.getByRole('heading', { name: 'Stages' })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('still opens the files that earlier versions stored as Blobs', async ({ page, browserName }) => {
  test.skip(browserName === 'webkit', 'Private Browsing cannot hold a Blob, so no earlier version stored one there.');
  await page.goto('#/');
  const read = await page.evaluate(async () => {
    const jobs = '/knowsis/src/jobs.ts';
    const { putFile, fileBytes, fileUrl } = await import(/* @vite-ignore */ jobs);
    await putFile('view:old:1', new Uint8Array([1]));
    // Put a Blob where an earlier version would have, next to the file just stored.
    const db = await new Promise<IDBDatabase>((done) => (indexedDB.open('synapse-files').onsuccess = (e) => done((e.target as IDBOpenDBRequest).result)));
    await new Promise((done) => {
      const tx = db.transaction('files', 'readwrite');
      tx.objectStore('files').put(new Blob([new Uint8Array([7, 8, 9])], { type: 'image/jpeg' }), 'view:old:2');
      tx.oncomplete = done;
    });
    const url = await fileUrl('view:old:2');
    return {
      bytes: [...(await fileBytes('view:old:2'))],
      fromUrl: [...new Uint8Array(await (await fetch(url)).arrayBuffer())],
      stored: [...(await fileBytes('view:old:1'))],
    };
  });
  expect(read).toEqual({ bytes: [7, 8, 9], fromUrl: [7, 8, 9], stored: [1] });
});
