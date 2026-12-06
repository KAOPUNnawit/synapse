import type { SpecialtyProfile } from '@knowsis/core';
import { type HandoutJob, type LectureSource, PLAN_WAIT, type Stage, approvePlan, newHandoutJob, nextStage, runHandout, waitingFor } from '@knowsis/pipelines';
import { reactive, ref } from 'vue';
import { gateway } from './ai.ts';
import { DRAMAS } from './dramas.ts';
import { fileBytes, fileUrl, listJobs, loadJob, putFile, saveJob } from './jobs.ts';
import { measureHandout } from './measure.ts';
import { readPaperFiles } from './papers.ts';
import { renderPdf } from './pdf.ts';

export const STAGE_TEXT: Record<Stage, [string, string]> = {
  inventory: ['Inventory and numbering', 'Printed slide numbers read from page images'],
  plan: ['Topic plan', 'Topics in the lecturer’s order, skipped pages with reasons'],
  papers: ['Past-paper pool', 'Items on this lecture, repeats merged across years'],
  pages: ['Pages', 'Cited bullets, tape targets, items and a hook'],
  build: ['Build and check', 'Page fit, diagrams and equations'],
  factcheck: ['Fact-check', 'A model from another family checks every claim blind'],
  review: ['Review', 'You approve, edit or reject each flag'],
  export: ['Export', 'GoodNotes PDF and study page'],
};

/** The step in flight, and the fraction done when the step knows it. */
export type Progress = (text: string, fraction?: number) => void;

/** Stores the lecture's and the papers' page images in this browser and returns the new Job. The caller saves it, so a screen can show it first. */
export async function startHandout(
  file: File,
  options: { subject?: string; profile: SpecialtyProfile; papers: File[]; batch?: string },
  progress: Progress,
): Promise<HandoutJob> {
  const id = `h-${Date.now().toString(36)}`;
  progress(`Reading ${file.name}`);
  const bytes = new Uint8Array(await file.arrayBuffer());
  const pages = await renderPdf(bytes, (done, total) => progress(`Rendering page ${done} of ${total}`, done / total));
  await putFile(`pdf:${id}`, bytes);
  for (const p of pages) {
    await putFile(`full:${id}:${p.info.page}`, p.full);
    await putFile(`view:${id}:${p.info.page}`, p.view);
  }
  const papers = await readPaperFiles(id, options.papers, progress, options.profile.exam);
  const source: LectureSource = { id, name: file.name, pageCount: pages.length, pages: pages.map((p) => p.info) };
  return newHandoutJob(id, source, { ...(options.subject ? { subject: options.subject } : {}), profile: options.profile, papers, ...(options.batch ? { batch: options.batch } : {}) });
}

/** Runs the Job's remaining Stages with this browser's models and files. `show` gets each state of the Job just before it is saved. */
async function runStages(job: HandoutJob, ui: { progress: Progress; show: (job: HandoutJob) => void }, until?: Stage): Promise<HandoutJob> {
  const id = job.id;
  const urls = await pageUrls(job);
  return runHandout(job, {
    gateway: await gateway(),
    pdf: () => fileBytes(`pdf:${id}`),
    image: (page, size = 'view') => fileBytes(`${size}:${id}:${page}`),
    dramas: DRAMAS,
    paperImage: (fileId, page) => fileBytes(`paper:${id}:${fileId}:${page}`),
    measure: (html) => measureHandout(html),
    imageUrl: (page) => urls.get(page),
    progress: ui.progress,
    save: async (j) => {
      ui.show(j);
      await saveJob(j);
    },
  }, until);
}

/** Blob URLs for the 1600 px page images, made once per run so the preview and the fit check share them. */
const urlCache = new Map<string, Map<number, string>>();
export async function pageUrls(j: HandoutJob): Promise<Map<number, string>> {
  const cached = urlCache.get(j.id);
  if (cached) return cached;
  const urls = new Map<number, string>();
  for (const p of j.source.pages) {
    const url = await fileUrl(`full:${j.id}:${p.page}`);
    if (url) urls.set(p.page, url);
  }
  urlCache.set(j.id, urls);
  return urls;
}

/** What this tab's runner is doing with a Job: its latest state while it runs (`step` is set), or why it stopped. Gone after a restart. */
export const live = reactive<Record<string, { job: HandoutJob; step?: string | undefined; error?: string | undefined }>>({});
/** Counts the Jobs this tab's runner has finished its turn on, so a screen knows to read the saved Jobs again. */
export const turns = ref(0);
/** The batches this tab is running. */
export const running = reactive(new Set<string>());
/** PDFs of the last queue that could not be read, with why; the rest were queued. */
export const unread = ref<string[]>([]);

/** One Job per PDF, all with one batch id, each saved as it is read. A PDF that cannot be read is listed in `unread`, and the others go on. */
export async function queueHandouts(files: File[], options: { subject?: string; profile: SpecialtyProfile; papers: File[] }, progress: Progress): Promise<string> {
  const batch = `b-${Date.now().toString(36)}`;
  unread.value = [];
  for (const [i, file] of files.entries()) {
    try {
      await saveJob(await startHandout(file, { ...options, batch }, (text, fraction) => progress(`${i + 1} of ${files.length}: ${text}`, fraction)));
    } catch (e) {
      unread.value = [...unread.value, `${file.name} (${e instanceof Error ? e.message : String(e)})`];
    }
  }
  return batch;
}

const held = new Set<string>();
const rerun = new Set<string>();

/** Acquires an exclusive lock without waiting: Web Locks across tabs, or an in-memory set when Web Locks is absent. */
async function tryLock<T>(name: string, run: () => Promise<T>): Promise<{ locked: true } | { locked: false; value: T }> {
  if (globalThis.navigator?.locks) {
    return navigator.locks.request(name, { ifAvailable: true }, async (lock) => (lock ? { locked: false as const, value: await run() } : { locked: true as const }));
  }
  if (held.has(name)) return { locked: true };
  held.add(name);
  try {
    return { locked: false, value: await run() };
  } finally {
    held.delete(name);
  }
}

export const lockedNotice = (id: string): string =>
  live[id]?.step !== undefined ? 'This handout is already running in this tab.' : 'This handout is already running in another tab of Knowsis.';

export type JobRunResult = { status: 'done'; job: HandoutJob } | { status: 'locked' | 'skipped'; job: HandoutJob | undefined };

/** Runs a Job under its per-Job Web Lock, reading the fresh Job from IndexedDB inside the lock so no Stage runs twice. */
export async function runJob(
  id: string,
  options: { progress?: Progress; show?: (job: HandoutJob) => void; stopAtWait?: boolean } = {},
): Promise<JobRunResult> {
  const attempt = await tryLock(`knowsis-job-${id}`, async (): Promise<JobRunResult> => {
    const fresh = await loadJob(id);
    if (!fresh || (options.stopAtWait && waitingFor(fresh))) return { status: 'skipped', job: fresh };
    if (!nextStage(fresh)) {
      options.show?.(fresh);
      return { status: 'skipped', job: fresh };
    }
    const until: Stage | undefined = options.stopAtWait && !fresh.done.includes('plan') ? 'plan' : undefined;
    live[id] = { job: fresh, step: '' };
    const entry = live[id]!;
    options.show?.(fresh);
    try {
      const done = await runStages(
        fresh,
        {
          progress: (text, fraction) => {
            entry.step = text;
            options.progress?.(text, fraction);
          },
          show: (j) => {
            entry.job = j;
            options.show?.(j);
          },
        },
        until,
      );
      entry.job = done;
      return { status: 'done', job: done };
    } catch (e) {
      entry.error = e instanceof Error ? e.message : String(e);
      throw e;
    } finally {
      entry.step = undefined;
      turns.value++;
    }
  });
  return attempt.locked ? { status: 'locked', job: await loadJob(id) } : attempt.value;
}

export type ApproveResult = 'approved' | 'stale' | 'locked';

/** Approves a Job's topic plan under its per-Job Web Lock after re-reading it from IndexedDB, so a stale tab cannot overwrite a newer Job. */
export async function approveJobPlan(id: string): Promise<ApproveResult> {
  const attempt = await tryLock(`knowsis-job-${id}`, async (): Promise<ApproveResult> => {
    const fresh = await loadJob(id);
    if (!fresh || waitingFor(fresh) !== PLAN_WAIT) return 'stale';
    await saveJob(approvePlan(fresh));
    return 'approved';
  });
  return attempt.locked ? 'locked' : attempt.value;
}

/**
 * Runs the batch one Job at a time: a new Job to its topic plan, an approved one on to the Review. A Job that fails is
 * marked and the next one runs; `retry` tries the marked ones again. Each Job takes its own Web Lock (`knowsis-job-<id>`),
 * and only one tab runs a batch (`knowsis-batch-<id>`).
 */
export async function runBatch(batch: string, retry = false): Promise<boolean> {
  const clearErrors = () => {
    if (retry) for (const entry of Object.values(live)) if (entry.job.batch === batch) entry.error = undefined;
  };
  if (running.has(batch)) {
    clearErrors();
    rerun.add(batch);
    return true;
  }
  const attempt = await tryLock(`knowsis-batch-${batch}`, async () => {
    running.add(batch);
    clearErrors();
    try {
      for (;;) {
        const jobs = (await listJobs())
          .filter((j) => j.batch === batch && !waitingFor(j) && !live[j.id]?.error)
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
        let ran = false;
        for (const candidate of jobs) {
          try {
            if ((await runJob(candidate.id, { stopAtWait: true })).status !== 'done') continue;
          } catch {
            // Marked on `live[id].error` by `runJob`; move on to the next Job.
          }
          ran = true;
          break;
        }
        if (!ran && !rerun.delete(batch)) break;
      }
    } finally {
      running.delete(batch);
      rerun.delete(batch);
    }
  });
  return !attempt.locked;
}

/** The Job as the runner has it while it runs this Job, else as saved. */
export const current = (saved: HandoutJob): HandoutJob => (live[saved.id]?.step === undefined ? saved : live[saved.id]!.job);

/** One line for the Library: what a Job of a batch is doing, why it stopped, or what it waits for. */
export function stateLine(saved: HandoutJob): string {
  const entry = live[saved.id];
  const job = current(saved);
  const next = nextStage(job);
  const stage = STAGE_TEXT[next ?? 'review'][0];
  if (entry?.error) return `Stopped at ${stage}: ${entry.error}`;
  if (entry?.step !== undefined) return `Running: ${stage}${entry.step ? `, ${entry.step}` : ''}`;
  const waits = waitingFor(job);
  return waits ? `Waiting for you to ${waits}` : `Queued: ${stage} is next`;
}
