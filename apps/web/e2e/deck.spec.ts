import { expect, test } from '@playwright/test';

test('renders the student and tutor decks from deck data, and the tutor deck follows the student', async ({ page, context }) => {
  await page.goto('e2e/deck/fixture.html?view=student');
  await expect(page.locator('.secard h2')).toHaveText('CVS I: Regulation of blood pressure');
  await expect(page.locator('.qrlink small')).toHaveText('Scan to open the interactive deck');
  await expect(page.locator('.qrlink svg')).toHaveCount(1);

  // The concept card: Space reveals the next blank, Enter the rest.
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('#pos')).toContainText('R-C1');
  await expect(page.locator('#stage .cz')).toHaveCount(3);
  await expect(page.locator('#stage .cz.on')).toHaveCount(0);
  await page.keyboard.press(' ');
  await expect(page.locator('#stage .cz.on')).toHaveCount(1);
  await page.keyboard.press('Enter');
  await expect(page.locator('#stage .cz.on')).toHaveCount(3);
  await expect(page.locator('#stage figure.scan img')).toHaveAttribute('alt', 'Baroreceptor reflex arc');

  // A question: choosing an option shows the key and the Thai answer bullets at once.
  const tutor = await context.newPage();
  await tutor.goto('e2e/deck/fixture.html?view=tutor');
  await expect(tutor.locator('#follow')).toBeChecked();
  await expect(tutor.locator('#pos')).toContainText('R-C1');
  await expect(tutor.locator('#stage pre.tdiag')).toHaveText('BP -> sinus -> NTS -> vagus');
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('#pos')).toContainText('R1');
  await expect(tutor.locator('#pos')).toContainText('R1');
  await page.locator('#stage .opt', { hasText: 'Glossopharyngeal nerve' }).click();
  await expect(page.locator('#stage .opt.sel')).toContainText('Glossopharyngeal nerve');
  await expect(page.locator('#stage')).toContainText('เฉลย B · Glossopharyngeal nerve');
  await expect(page.locator('#stage')).toContainText('Carotid sinus nerve มาจาก CN IX');

  // The tutor deck shows the same card with its answer marked and the SAY line.
  await expect(tutor.locator('#stage .opt.isans')).toContainText('Glossopharyngeal nerve');
  await expect(tutor.locator('#stage')).toContainText('Which nerve is it?');

  // Browse mode lists every card, then Reset progress clears what this deck saved and starts again.
  await page.locator('#vBrowse').click();
  await expect(page.locator('#blist')).toContainText('Why does standing up not drop blood pressure for long?');
  await page.locator('#coreOnly').check();
  expect(await page.evaluate(() => localStorage.getItem('cvs1-fixture:deck:core'))).toBe('true');
  page.once('dialog', (dialog) => dialog.accept());
  await page.locator('#resetBtn').click();
  await expect(page.locator('#pos')).toContainText('Start');
  await expect(page.locator('#present')).toBeVisible();
  await expect(page.locator('#coreOnly')).not.toBeChecked();
  expect(await page.evaluate(() => [localStorage.getItem('cvs1-fixture:deck:core'), localStorage.getItem('cvs1-fixture:deck:view')])).toEqual([null, '"present"']);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  expect(await tutor.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  // The tutor deck's subtitle is whole at this width and at an iPad's.
  const subtitleCut = () => tutor.locator('.brand small').evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(await subtitleCut()).toBeLessThanOrEqual(0);
  await tutor.setViewportSize({ width: 820, height: 1180 });
  expect(await subtitleCut()).toBeLessThanOrEqual(0);
});
