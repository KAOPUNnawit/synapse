import { type Gateway, GatewayError } from '@knowsis/ai';
import { JobEvent, LectureFormat, Review } from '@knowsis/core';
import { z } from 'zod';
import { logAnswers } from '../handout/job.ts';
import { LectureAnalysis, analyzeLecture, toLectureFormat } from './analyze.ts';
import { LectureCheck } from './check.ts';
import { NOT_PUBLIC } from './link.ts';
import { Segment, transcribeWindow, windows } from './transcribe.ts';
import { buildDescription, stamp } from './youtube.ts';

export const LECTURE_STAGES = ['transcribe', 'analyze'] as const;

export const LectureJob = z.object({
  id: z.string().min(1),
  kind: z.literal('lecture'),
  createdAt: z.iso.datetime(),
  /** A public YouTube video, or a file on this computer transcribed by the Companion (Knowsis Local). */
  source: z.enum(['youtube', 'file']).default('youtube'),
  /** The YouTube link, or the file's name. */
  url: z.string().min(1),
  videoId: z.string().optional(),
  title: z.string().min(1),
  channel: z.string().optional(),
  durationSec: z.number().positive(),
  /** The Handout Job whose key terms spell the transcript, kept here so a resumed Job sends the same hints. */
  handout: z.object({ id: z.string().min(1), title: z.string().min(1), terms: z.array(z.string().min(1)) }).optional(),
  done: z.array(z.enum(LECTURE_STAGES)),
  /** Transcribed windows so far, so a reload resumes mid-transcript. */
  windowsDone: z.number().int().nonnegative().default(0),
  segments: z.array(Segment).default([]),
  analysis: LectureAnalysis.optional(),
  lecture: LectureFormat.optional(),
  /** The session checked against the linked handout (see checkAgainstHandout); absent until that check runs. */
  check: LectureCheck.optional(),
  reviews: z.array(Review).default([]),
  log: z.array(JobEvent).default([]),
});
export type LectureJob = z.infer<typeof LectureJob>;

export interface LectureDeps {
  gateway: Gateway;
  save: (job: LectureJob) => Promise<void>;
  progress?: (text: string, fraction: number) => void;
  now?: () => Date;
}

export function newLectureJob(input: {
  id: string;
  url: string;
  videoId?: string;
  title: string;
  channel?: string;
  durationSec: number;
  handout?: { id: string; title: string; terms: string[] };
  now?: Date;
}): LectureJob {
  const { now, ...rest } = input;
  return LectureJob.parse({ ...rest, kind: 'lecture', createdAt: (now ?? new Date()).toISOString(), done: [] });
}

/**
 * A lecture file, or a link the Companion fetched, already transcribed on this computer: only the analysis is left to run.
 * A fetched link passes its own title, kept as it is; without one, the title is the file's name less its extension.
 */
export function fileLectureJob(input: { id: string; name: string; title?: string; durationSec: number; segments: Segment[]; backend: string; now?: Date }): LectureJob {
  const at = (input.now ?? new Date()).toISOString();
  return LectureJob.parse({
    id: input.id,
    kind: 'lecture',
    createdAt: at,
    source: 'file',
    url: input.name,
    title: input.title ?? input.name.replace(/\.[^.]+$/, ''),
    durationSec: input.durationSec,
    done: ['transcribe'],
    segments: input.segments,
    log: [{ at, stage: 'transcribe', kind: 'call', message: `Transcribed on this computer by ${input.backend}`, model: `companion:${input.backend}` }],
  });
}

const CANNOT_READ = new Set(['bad-key', 'unknown', 'no-model', 'bad-output']);

/** Transcribes window by window, then analyses; saves after every window and Stage. */
export async function runLecture(job: LectureJob, deps: LectureDeps): Promise<LectureJob> {
  let current = job;
  const clock = () => deps.now?.() ?? new Date();
  if (!current.done.includes('transcribe')) {
    const parts = windows(current.durationSec);
    const hints = current.handout?.terms.join(', ');
    for (let i = current.windowsDone; i < parts.length; i++) {
      deps.progress?.(`Transcribing ${stamp(parts[i]!.start)}–${stamp(parts[i]!.end)} of ${stamp(current.durationSec)}`, i / parts.length);
      try {
        const { segments, answer } = await transcribeWindow(deps.gateway, { url: current.url, window: parts[i]!, ...(hints ? { hints } : {}) });
        current = {
          ...current,
          segments: [...current.segments, ...segments],
          windowsDone: i + 1,
          log: [...current.log, ...logAnswers('pages', [answer], clock()).map((e) => ({ ...e, stage: 'transcribe' }))],
        };
      } catch (error) {
        // A video Gemini cannot open (unlisted, private, removed) fails on the first window.
        if (i === 0 && error instanceof GatewayError && CANNOT_READ.has(error.problem)) {
          throw new GatewayError(error.problem, `${error.message} ${NOT_PUBLIC}`, error.provider);
        }
        throw error;
      }
      await deps.save(current);
    }
    current = { ...current, done: [...current.done, 'transcribe'] };
    await deps.save(current);
  }
  if (!current.done.includes('analyze')) {
    deps.progress?.('Writing chapters, summary, quiz and flags…', 0.9);
    const { analysis, answer } = await analyzeLecture(deps.gateway, { title: current.title, segments: current.segments });
    const transcriber = current.log.find((e) => e.kind === 'call' && e.stage === 'transcribe')?.model;
    const lecture = toLectureFormat(
      {
        id: current.id,
        title: current.title,
        ...(current.source === 'youtube' ? { url: current.url } : {}),
        durationSec: current.durationSec,
        models: { ...(transcriber ? { transcriber } : {}), writer: `${answer.model.provider}:${answer.model.model}` },
        createdAt: clock().toISOString(),
      },
      current.segments,
      analysis,
    );
    current = {
      ...current,
      analysis,
      lecture,
      done: [...current.done, 'analyze'],
      log: [...current.log, ...logAnswers('pages', [answer], clock()).map((e) => ({ ...e, stage: 'analyze' }))],
    };
    await deps.save(current);
  }
  return current;
}

/** Records a tutor's decision on a lecture Flag: approve pins its correction into the description, reject dismisses it. */
export function reviewLectureFlag(job: LectureJob, review: Review): LectureJob {
  return { ...job, reviews: [...job.reviews.filter((r) => r.flagId !== review.flagId), review] };
}

/** The corrections a tutor approved and pinned, as the block that goes above the chapters. */
export function pinnedCorrections(job: LectureJob): string {
  const pinned = (job.lecture?.flags ?? []).filter((f) => job.reviews.some((r) => r.flagId === f.id && r.decision !== 'reject'));
  if (!pinned.length) return '';
  const lines = pinned.map((f) => {
    const review = job.reviews.find((r) => r.flagId === f.id)!;
    const text = review.decision === 'edit' ? review.editedText : f.suggestion ?? f.message;
    return `${stamp(f.locator?.kind === 'time' ? f.locator.start : 0)} ${text}`;
  });
  return ['📌 แก้ไขจากผู้สอน (Corrections)', ...lines].join('\n');
}

/** The YouTube description, with pinned corrections, that passes YouTube's rules. */
export function lectureDescription(job: LectureJob): string {
  const a = job.analysis;
  if (!a) return '';
  return buildDescription({ ...a.youtube, topics: a.topics, overview: a.overview }, pinnedCorrections(job), job.durationSec);
}

const vttTime = (sec: number, comma = false) => {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  const ms = Math.round((sec % 1) * 1000);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}${comma ? ',' : '.'}${String(ms).padStart(3, '0')}`;
};

export function toVtt(segments: Segment[]): string {
  return `WEBVTT\n\n${segments.map((s) => `${vttTime(s.start)} --> ${vttTime(Math.max(s.end, s.start + 0.5))}\n${s.text}`).join('\n\n')}\n`;
}

export function toSrt(segments: Segment[]): string {
  return `${segments.map((s, i) => `${i + 1}\n${vttTime(s.start, true)} --> ${vttTime(Math.max(s.end, s.start + 0.5), true)}\n${s.text}`).join('\n\n')}\n`;
}
