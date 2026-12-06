import { DeckJob, HandoutJob, LectureJob, Workspace } from '@knowsis/pipelines';
import { createStore, get, set, del, keys } from 'idb-keyval';
import { type AnyJob, MAX_BYTES, TOO_BIG, fileKeys, fileType, packJob, unpackJob } from './job-zip.ts';

// Jobs, lecture PDFs and page images live in this browser's IndexedDB, never on a server.
const jobs = createStore('synapse-jobs', 'jobs');
const files = createStore('synapse-files', 'files');

export async function saveJob(job: HandoutJob): Promise<void> {
  await set(job.id, JSON.parse(JSON.stringify(job)), jobs);
}

export async function loadJob(id: string): Promise<HandoutJob | undefined> {
  const raw = await get(id, jobs);
  const parsed = HandoutJob.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

export async function listJobs(): Promise<HandoutJob[]> {
  const ids = (await keys(jobs)) as string[];
  const all = await Promise.all(ids.map(loadJob));
  return all.filter((j): j is HandoutJob => Boolean(j)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function deleteJob(job: HandoutJob): Promise<void> {
  await del(job.id, jobs);
  await del(`pdf:${job.id}`, files);
  for (const p of job.source.pages) {
    await del(`full:${job.id}:${p.page}`, files);
    await del(`view:${job.id}:${p.page}`, files);
  }
}

/** Stores a file as bytes: Safari Private Browsing refuses to store a Blob in IndexedDB. */
export const putFile = async (key: string, file: Blob | Uint8Array<ArrayBuffer>) => set(key, file instanceof Blob ? new Uint8Array(await file.arrayBuffer()) : file, files);

/** A stored file's bytes, also from the Blobs that earlier versions stored. */
async function storedBytes(key: string): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const file = (await get(key, files)) as Blob | Uint8Array<ArrayBuffer> | undefined;
  return file instanceof Blob ? new Uint8Array(await file.arrayBuffer()) : file;
}

export async function fileBytes(key: string): Promise<Uint8Array> {
  const bytes = await storedBytes(key);
  if (!bytes) throw new Error(`This Job's file ${key} is missing from this browser. Start the handout again.`);
  return bytes;
}

export async function fileUrl(key: string): Promise<string | undefined> {
  const bytes = await storedBytes(key);
  return bytes ? URL.createObjectURL(new Blob([bytes], { type: fileType(key) })) : undefined;
}

const lectures = createStore('synapse-lectures', 'lectures');

export async function saveLecture(job: LectureJob): Promise<void> {
  await set(job.id, JSON.parse(JSON.stringify(job)), lectures);
}

export async function listLectures(): Promise<LectureJob[]> {
  const ids = (await keys(lectures)) as string[];
  const all = await Promise.all(ids.map(async (id) => LectureJob.safeParse(await get(id, lectures))));
  return all.flatMap((r) => (r.success ? [r.data] : [])).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

const decks = createStore('synapse-decks', 'decks');

export async function saveDeck(job: DeckJob): Promise<void> {
  await set(job.id, JSON.parse(JSON.stringify(job)), decks);
}

export async function listDecks(): Promise<DeckJob[]> {
  const ids = (await keys(decks)) as string[];
  const all = await Promise.all(ids.map(async (id) => DeckJob.safeParse(await get(id, decks))));
  return all.flatMap((r) => (r.success ? [r.data] : [])).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

const playground = createStore('synapse-playground', 'workspaces');

export async function saveWorkspace(ws: Workspace): Promise<void> {
  await set(ws.id, JSON.parse(JSON.stringify(ws)), playground);
}

export async function listWorkspaces(): Promise<Workspace[]> {
  const ids = (await keys(playground)) as string[];
  const all = await Promise.all(ids.map(async (id) => Workspace.safeParse(await get(id, playground))));
  return all.flatMap((r) => (r.success ? [r.data] : [])).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

const stores = { handout: jobs, deck: decks, lecture: lectures } as const;

/** The Job a screen opens: the one its link names, else the newest. */
export const opened = <T extends { id: string }>(all: T[], id: unknown): T | undefined => all.find((j) => j.id === id) ?? all[0];

/** Every saved handout, deck and lecture, newest first. */
export async function listAllJobs(): Promise<AnyJob[]> {
  const all = [...(await listJobs()), ...(await listDecks()), ...(await listLectures())];
  return all.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** The Job and its stored files as one ZIP. */
export async function exportJob(job: AnyJob): Promise<Blob> {
  const bytes = new Map<string, Uint8Array>();
  for (const key of fileKeys(job)) {
    const file = await storedBytes(key);
    if (file) bytes.set(key, file);
  }
  return new Blob([packJob(job, bytes)], { type: 'application/zip' });
}

/**
 * Stores the Job and files of a Job ZIP, after the whole ZIP has been read and checked. When this browser already
 * holds a Job with the same id, `replace` decides: declining stores nothing and returns undefined; accepting replaces
 * the Job and its files, never merges.
 */
export async function importJob(zip: Blob, replace: (job: AnyJob) => boolean): Promise<AnyJob | undefined> {
  if (zip.size > MAX_BYTES) throw new Error(TOO_BIG);
  const { job, files: incoming } = unpackJob(new Uint8Array(await zip.arrayBuffer()));
  if ((await get(job.id, stores[job.kind])) && !replace(job)) return undefined;
  for (const [key, bytes] of incoming) await putFile(key, bytes);
  await set(job.id, job, stores[job.kind]);
  return job;
}
