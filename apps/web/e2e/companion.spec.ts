import { expect, test } from '@playwright/test';
import { CORS, claudeJson, connect } from './fixtures.ts';

const ANALYSIS = {
  title: 'NS I tutoring',
  overview: 'ติว NS',
  topics: [
    { start: '00:00:00', end: '00:01:00', title: 'Intro', summary: 'แนะนำ', subtopics: [] },
    { start: '00:01:00', end: '00:02:00', title: 'Reflexes', summary: 'reflex', subtopics: [] },
    { start: '00:02:00', end: '00:03:00', title: 'Tracts', summary: 'tract', subtopics: [] },
  ],
  youtube: { intro: 'ติว NS', chapters: [{ time: '00:00:00', title: 'Intro' }, { time: '00:01:00', title: 'Reflexes' }, { time: '00:02:00', title: 'Tracts' }], hashtags: ['NS'] },
  issues: [],
  summary: [{ text: 'Reflex arcs', time: '00:01:00' }],
  quiz: [{ question: 'Which tract carries pain?', options: ['Spinothalamic', 'Corticospinal', 'DCML', 'Spinocerebellar'], answer: 'A', explanation: 'Spinothalamic.', start: '00:02:00', end: '00:02:30' }],
};

test('shows Knowsis Web when no Companion answers', async ({ page }) => {
  await page.route('http://127.0.0.1:8780/**', (route) => route.abort('connectionrefused'));
  let probes = 0;
  page.on('request', (r) => r.url().endsWith(':8780/health') && probes++);
  await page.goto('#/');
  await expect(page.getByText('Knowsis Web')).toBeVisible();
  // Each probe with no Companion logs an error in the console, so other screens do not probe again.
  for (const screen of ['Peer Tutoring Studio', 'Handout Pro Max', 'Playground', 'Review', 'Library']) {
    const link = page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: screen });
    await link.click();
    await expect(link).toHaveAttribute('aria-current', 'page');
  }
  expect(probes).toBe(1);
});

test('the Library opens on the Jobs in this browser, with no sample courses', async ({ page }) => {
  await page.goto('#/');
  await expect(page.getByRole('heading')).toHaveText(['Library', 'Your Jobs']);
  await expect(page.getByRole('main')).not.toContainText(/preview|Phase/i);
});

test('switches to Knowsis Local and transcribes a lecture file on this computer', async ({ page }) => {
  await connect(page);
  let polls = 0;
  await page.route('http://127.0.0.1:8780/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/health') return route.fulfill({ json: { ok: true, name: 'knowsis-companion', version: '0.1.0', runMode: 'Knowsis Local' }, headers: CORS });
    if (url.pathname === '/capabilities') return route.fulfill({ json: { gpus: ['AMD Radeon RX 9070 XT'], auto: 'whisper.cpp-vulkan', whisperCpp: ['vulkan'] }, headers: CORS });
    if (url.pathname === '/transcribe' && route.request().method() === 'POST') return route.fulfill({ json: { id: 'job1' }, headers: CORS });
    polls++;
    return route.fulfill({
      json: polls < 2
        ? { status: 'running', progress: 0.4, message: 'Transcribing 40%', segments: [] }
        : { status: 'done', progress: 1, message: 'Done', segments: [{ start: 0, end: 4, text: 'สวัสดีครับ' }, { start: 60, end: 64, text: 'reflex arc มีห้าส่วน' }, { start: 120, end: 125, text: 'spinothalamic tract ส่ง pain' }] },
      headers: CORS,
    });
  });
  await page.route('https://api.anthropic.com/**', (route) => route.fulfill({ json: claudeJson(ANALYSIS), headers: CORS }));

  await page.goto('#/lecture');
  await expect(page.getByText('Knowsis Local · Companion 0.1.0')).toBeVisible();
  await expect(page.getByText(/runs Whisper with whisper.cpp-vulkan/)).toBeVisible();
  await page.getByLabel('Lecture file', { exact: true }).setInputFiles({ name: 'NS tutoring.mp4', mimeType: 'video/mp4', buffer: Buffer.from('not a real video') });
  await page.getByRole('button', { name: 'Start: transcribe on this computer' }).click();

  await expect(page.getByRole('heading', { level: 1 })).toHaveText('NS I tutoring', { timeout: 20_000 });
  await expect(page.getByText('transcribed on this computer by the Companion')).toBeVisible();
  await expect(page.locator('.tx-line')).toHaveCount(3);
  await expect(page.locator('.chapters li')).toHaveCount(3);
  expect(polls).toBeGreaterThanOrEqual(2);
});

const BROWSERS = ['chrome', 'firefox', 'safari'];
const DRIVE = 'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456/view?usp=sharing';

/** A Companion that can fetch links: `start` answers the POST, `poll` answers each progress request (1-based). */
async function fakeCompanion(page: import('@playwright/test').Page, start: (body: string) => object | { status: number; detail: string }, poll: (n: number) => Promise<object>) {
  const posted: string[] = [];
  let polls = 0;
  await page.route('http://127.0.0.1:8780/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/health') return route.fulfill({ json: { ok: true, name: 'knowsis-companion', version: '0.1.0', runMode: 'Knowsis Local' }, headers: CORS });
    if (url.pathname === '/capabilities') return route.fulfill({ json: { gpus: [], auto: 'faster-whisper-cpu', whisperCpp: [], cookieBrowsers: BROWSERS }, headers: CORS });
    if (url.pathname === '/transcribe' && route.request().method() === 'POST') {
      const body = route.request().postData() ?? '';
      posted.push(body);
      const answer = start(body);
      return 'status' in answer ? route.fulfill({ status: answer.status, json: { detail: answer.detail }, headers: CORS }) : route.fulfill({ json: answer, headers: CORS });
    }
    return route.fulfill({ json: await poll(++polls), headers: CORS });
  });
  await page.route('https://api.anthropic.com/**', (route) => route.fulfill({ json: claudeJson(ANALYSIS), headers: CORS }));
  return posted;
}

test('fetches a Google Drive link through the Companion, shows its progress, then analyses the transcript', async ({ page }) => {
  await connect(page);
  let release!: () => void;
  const gate = new Promise<void>((done) => (release = done));
  const posted = await fakeCompanion(page, () => ({ id: 'job1' }), async (n) => {
    if (n === 1) return { status: 'running', progress: 0.5, message: 'Downloading from Google Drive: 50%', segments: [], title: null, durationSec: null };
    await gate;
    return {
      status: 'done', progress: 1, message: 'Done', title: 'NS EP.10', durationSec: 180,
      segments: [{ start: 0, end: 4, text: 'สวัสดีครับ' }, { start: 60, end: 64, text: 'reflex arc มีห้าส่วน' }, { start: 120, end: 125, text: 'spinothalamic tract ส่ง pain' }],
    };
  });
  const asked: string[] = [];
  await page.route('https://api.anthropic.com/**', (route) => {
    asked.push(route.request().postData() ?? '');
    return route.fulfill({ json: claudeJson(ANALYSIS), headers: CORS });
  });

  await page.goto('#/lecture');
  await expect(page.getByLabel('YouTube link')).toBeVisible();
  await page.getByLabel('YouTube link').fill(DRIVE);
  await page.getByRole('button', { name: 'Start: fetch and transcribe on this computer' }).click();

  await expect(page.getByRole('heading', { name: 'Downloading from Google Drive: 50%' })).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('.bar i')).toHaveAttribute('style', /width: 40%/);
  release();

  await expect(page.getByRole('heading', { level: 1 })).toHaveText('NS I tutoring', { timeout: 20_000 });
  await expect(page.getByText('NS EP.10 · 3:00 · transcribed on this computer by the Companion')).toBeVisible();
  expect(asked.join()).toContain('File: NS EP.10\\n');
  await expect(page.locator('.tx-line')).toHaveCount(3);
  await expect(page.locator('.chapters li')).toHaveCount(3);
  expect(posted).toHaveLength(1);
  expect(posted[0]).toContain(DRIVE);
  expect(posted[0]).not.toContain('name="browser"');
});

test('shows the Companion’s plain message as it is when a link cannot be read', async ({ page }) => {
  await connect(page);
  const PRIVATE = 'That video is private. If your own account can watch it, choose the browser you are signed in with and try again.';
  const NOT_A_FILE = 'That Google Drive link is not a single file. Open the video in Drive and copy its share link.';
  const posted = await fakeCompanion(
    page,
    (body) => (body.includes('/drive/folders/') ? { status: 400, detail: NOT_A_FILE } : { id: 'job1' }),
    async () => ({ status: 'error', progress: 0.05, message: PRIVATE, segments: [], title: null, durationSec: null }),
  );

  await page.goto('#/lecture');
  await page.getByLabel('YouTube link').fill(DRIVE);
  await page.getByRole('button', { name: 'Check link' }).click();
  await expect(page.getByRole('alert')).toHaveText('Gemini reads only public YouTube links. To fetch this link, press “Start: fetch and transcribe on this computer”.');

  await page.getByLabel('YouTube link').fill('https://www.youtube.com/watch?v=QYNaUkXtS-E');
  await page.getByLabel('Sign-in to use').selectOption('firefox');
  await page.getByRole('button', { name: 'Start: fetch and transcribe on this computer' }).click();
  await expect(page.getByRole('alert')).toHaveText(PRIVATE, { timeout: 10_000 });
  expect(posted[0]).toContain('name="browser"');
  expect(posted[0]).toContain('firefox');

  await page.getByLabel('YouTube link').fill('https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456');
  await page.getByLabel('Sign-in to use').selectOption('');
  await page.getByRole('button', { name: 'Start: fetch and transcribe on this computer' }).click();
  await expect(page.getByRole('alert')).toHaveText(NOT_A_FILE);
  await expect(page.locator('.tx-line')).toHaveCount(0);
});
