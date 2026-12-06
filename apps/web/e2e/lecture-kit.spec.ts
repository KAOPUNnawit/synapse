import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Page, expect, test } from '@playwright/test';
import { build } from 'vite';

// The Lecture Kit as a player developer gets it: the built file, on a page with no bundler.
const KIT = fileURLToPath(new URL('../../../packages/lecture-kit/', import.meta.url));
let dist: string;
test.beforeAll(async () => {
  dist = mkdtempSync(join(tmpdir(), 'lecture-kit-'));
  await build({ root: KIT, logLevel: 'error', build: { outDir: dist } });
});

async function openStarter(page: Page) {
  await page.route('http://lecture-kit.test/**', (route) => {
    const { pathname } = new URL(route.request().url());
    const file = pathname.startsWith('/dist/') ? join(dist, pathname.slice('/dist/'.length)) : join(KIT, pathname);
    return existsSync(file) ? route.fulfill({ path: file }) : route.fulfill({ status: 404 });
  });
  await page.goto('http://lecture-kit.test/examples/html/index.html');
}

const time = (page: Page) => page.locator('video').evaluate((video: HTMLVideoElement) => video.currentTime);
const playTo = (page: Page, seconds: number) =>
  page.locator('video').evaluate((video: HTMLVideoElement, at) => {
    video.currentTime = at;
    video.dispatchEvent(new Event('timeupdate'));
  }, seconds);

test('the transcript, chapters and summary seek the video, and follow it as it plays', async ({ page }) => {
  await openStarter(page);
  const line = page.locator('knowsis-transcript button');
  await expect(line).toHaveCount(4);
  await line.filter({ hasText: 'Press a line' }).click();
  expect(await time(page)).toBe(8);
  await page.locator('knowsis-chapters').getByRole('button', { name: '0:18 Following along' }).click();
  expect(await time(page)).toBe(18);
  await page.locator('knowsis-summary').getByRole('button', { name: 'The components share one file' }).click();
  expect(await time(page)).toBe(0);
  await expect(page.locator('knowsis-summary li', { hasText: 'A player needs three methods' }).getByRole('button')).toHaveCount(0);

  await playTo(page, 20);
  await expect(page.locator('knowsis-transcript [aria-current]')).toHaveText('0:18 The line being spoken is marked as the video plays.');
  await expect(page.locator('knowsis-chapters [aria-current]')).toHaveText('0:18 Following along');
  await playTo(page, 1);
  await expect(page.locator('knowsis-chapters [aria-current]')).toHaveText('0:00 One file');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
});

test('a quiz answer shows its explanation, which plays the moment it was taught', async ({ page }) => {
  await openStarter(page);
  const quiz = page.locator('knowsis-quiz');
  const explanation = quiz.getByRole('button', { name: 'Each line seeks the player' });
  await quiz.getByRole('button', { name: 'The page reloads' }).click();
  await expect(quiz.locator('.wrong')).toHaveText('The page reloads');
  await expect(explanation).toBeHidden();
  await quiz.getByRole('button', { name: 'The video plays from that line' }).click();
  await expect(quiz.locator('.right')).toHaveText('The video plays from that line');
  // The pointer is still on it, and the mark shows through the hover style.
  await expect(quiz.locator('.right')).toHaveCSS('background-color', 'rgb(207, 234, 203)');
  await explanation.click();
  expect(await time(page)).toBe(8);
});

test('text from a lecture is shown as text, and a removed component stops following the video', async ({ page }) => {
  await openStarter(page);
  await expect(page.locator('knowsis-transcript button')).toHaveCount(4);
  const marked = await page.evaluate(() => {
    const transcript = document.querySelector('knowsis-transcript')!;
    transcript.lecture = { ...transcript.lecture!, segments: [{ start: 0, end: 5, text: '<img src=x onerror="document.title = 1">' }, { start: 5, end: 9, text: 'two' }] };
    transcript.remove();
    const video = document.querySelector('video')!;
    video.currentTime = 6;
    video.dispatchEvent(new Event('timeupdate'));
    const text = transcript.querySelector('[aria-current]')!.textContent;
    document.body.append(transcript);
    return { removed: text, back: transcript.querySelector('[aria-current]')!.textContent };
  });
  expect(marked).toEqual({ removed: '0:00 <img src=x onerror="document.title = 1">', back: '0:05 two' });
  await expect(page.locator('knowsis-transcript img')).toHaveCount(0);
});
