import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { strFromU8, unzipSync } from 'fflate';
import { DECK, anthropicRouter, connect, deckPdf, geminiRouter } from './fixtures.ts';

test.setTimeout(90_000);

test('reviews flags by keyboard, re-renders the page and unlocks publishing', async ({ page, browser }) => {
  await connect(page);
  await page.route('https://generativelanguage.googleapis.com/**', geminiRouter(DECK));
  await page.route('https://api.anthropic.com/**', anthropicRouter({
    2: 'Lead inhibits [[⟨ALA synthase⟩]] (contradict).',
    3: 'Barbiturates induce [[ALAS2]] in the liver (unsupported-claim).',
  }));

  await page.goto('#/handout');
  await page.getByLabel('Lecture PDF', { exact: true }).setInputFiles({ name: 'heme_metabolism_2026.pdf', mimeType: 'application/pdf', buffer: await deckPdf(browser) });
  await page.getByRole('button', { name: 'Start the handout' }).click();
  await page.getByRole('link', { name: 'Review 2 flags' }).click({ timeout: 60_000 });

  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Heme metabolism');
  await expect(page.getByRole('status').filter({ hasText: 'Publishing stays locked until the high-severity flag is approved, edited or rejected.' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Publish' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Print to PDF' })).toBeDisabled();
  await expect(page.locator('nav .count')).toHaveText('2');

  // The high flag comes first, with the verifier's rationale and its suggested fix.
  const flags = page.locator('.flag');
  await expect(flags.first()).toHaveAttribute('aria-pressed', 'true');
  await expect(flags.first()).toContainText('Contradicted');
  await expect(page.getByText('The cited page says the opposite.')).toBeVisible();
  await expect(page.getByText('The corrected wording from the page.')).toBeVisible();
  await expect(page.getByAltText('Lecture page 4')).toBeVisible();

  await page.getByLabel('Your name, for the review log').fill('Tutor Ploy');
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('e');
  await page.getByLabel('Your wording').fill('Lead inhibits [[⟨ALA dehydratase⟩]] and ⟨ferrochelatase⟩.');
  await page.getByRole('button', { name: 'Save edit' }).click();

  const handoutPage = page.frameLocator('iframe.preview').locator('section.page').nth(2);
  await expect(handoutPage).toContainText('Lead inhibits ⟨ALA dehydratase⟩ and ⟨ferrochelatase⟩.');
  await expect(handoutPage.locator('.k', { hasText: '⟨ALA dehydratase⟩' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Publish' })).toBeEnabled();

  // J moved to the next open flag; R rejects it.
  await expect(flags.filter({ hasText: 'Unsupported' })).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('r');
  await expect(flags.filter({ hasText: 'Rejected' })).toHaveCount(1);
  await expect(flags.filter({ hasText: 'Edited' })).toHaveCount(1);

  const downloads: string[] = [];
  page.on('download', async (d) => downloads.push(readFileSync((await d.path())!, 'utf8')));
  const report = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download report' }).click();
  const md = readFileSync((await (await report).path())!, 'utf8');
  expect(md).toContain('Publish gate: open.');
  expect(md).toMatch(/\| high \| contradicted \| Topic 2, “Part 2” \| .* \| Edited \| Tutor Ploy \|/);
  expect(md).toMatch(/\| medium \| unsupported \| Topic 3, “Part 3” \| .* \| Rejected the flag \| Tutor Ploy \|/);

  // The Job file holds the Job and the page images its fact-check reads, for the evals harness.
  const jobDownload = page.waitForEvent('download', (d) => d.suggestedFilename() === 'heme-metabolism.job.json');
  await page.getByRole('button', { name: 'Job file' }).click();
  const jobPath = test.info().outputPath('heme-metabolism.job.json');
  await (await jobDownload).saveAs(jobPath);
  const saved = JSON.parse(readFileSync(jobPath, 'utf8'));
  expect(saved.version).toBe(1);
  expect(saved.job.reviews.map((r: { decision: string }) => r.decision)).toEqual(['edit', 'reject']);
  expect(Object.keys(saved.images)).toEqual(['1', '2', '3', '4', '5', '6', '7', '8']);
  expect(Object.values(saved.images).every((b) => String(b).startsWith('/9j/'))).toBe(true);

  // Without a GitHub token, Publish offers the ZIP: the study page, the report and the steps to publish them by hand.
  await page.getByRole('button', { name: 'Publish', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('add a GitHub token in AI connections');
  const zipDownload = page.waitForEvent('download', (d) => d.suggestedFilename() === 'heme-metabolism-handout.zip');
  await page.getByRole('button', { name: 'Download ZIP' }).click();
  const files = unzipSync(readFileSync((await (await zipDownload).path())!));
  expect(Object.keys(files).sort()).toEqual(['README.md', 'heme-metabolism-fact-check.md', 'heme-metabolism-handout.html']);
  expect(strFromU8(files['README.md']!)).toContain('Deploy from a branch');
  const html = strFromU8(files['heme-metabolism-handout.html']!);
  await page.getByRole('button', { name: 'Close' }).click();
  expect(html).toContain('Reveal next');
  expect(html).toContain('Lead inhibits <span class="k">⟨ALA dehydratase⟩</span> and ⟨ferrochelatase⟩.');
  expect(html).toContain('src="data:image/jpeg;base64,');

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});

test('the sidebar opens the newest handout that still has a flag to review', async ({ page, browser }) => {
  await connect(page);
  await page.route('https://generativelanguage.googleapis.com/**', geminiRouter(DECK));
  await page.route('https://api.anthropic.com/**', anthropicRouter({ 2: 'Lead inhibits [[⟨ALA synthase⟩]] (contradict).' }));
  await page.goto('#/handout');
  await page.getByLabel('Lecture PDF', { exact: true }).setInputFiles({ name: 'heme_metabolism_2026.pdf', mimeType: 'application/pdf', buffer: await deckPdf(browser) });
  await page.getByRole('button', { name: 'Start the handout' }).click();
  const reviewNewest = page.getByRole('link', { name: 'Review 1 flag' });
  await expect(reviewNewest).toBeVisible({ timeout: 60_000 });
  // An older handout whose flag nobody has reviewed yet.
  await page.evaluate(async () => {
    const { listJobs, saveJob } = await import(/* @vite-ignore */ '/knowsis/src/jobs.ts');
    const job = (await listJobs())[0];
    await saveJob({ ...job, id: 'older', createdAt: '2026-01-01T00:00:00.000Z', plan: { ...job.plan, lecture: { ...job.plan.lecture, title: 'Older lecture' } } });
  });
  const heading = page.getByRole('heading', { level: 1 });
  const savedReviews = () => page.evaluate(async () => {
    const { listJobs } = await import(/* @vite-ignore */ '/knowsis/src/jobs.ts');
    return (await listJobs()).flatMap((j: { reviews: unknown[] }) => j.reviews).length;
  });
  const approve = async (total: number) => {
    await expect(page.locator('.flag').first()).toHaveAttribute('aria-pressed', 'true');
    await page.locator('body').click({ position: { x: 5, y: 5 } });
    await page.keyboard.press('a');
    await expect.poll(savedReviews).toBe(total);
  };

  await reviewNewest.click();
  await expect(heading).toHaveText('Heme metabolism');
  await approve(1);
  // From a Review screen that is already open, and from a fresh one.
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Review' }).click();
  await expect(heading).toHaveText('Older lecture');
  await page.reload();
  await expect(heading).toHaveText('Older lecture');
  await approve(2);

  // With nothing left to review anywhere, it opens the newest handout with flags.
  await page.reload();
  await expect(heading).toHaveText('Heme metabolism');
});
