import { type Gateway, OpenedPage } from '@knowsis/ai';
import { Flag, JobEvent, Review } from '@knowsis/core';
import { CheckedVerdict } from '@knowsis/factcheck';
import { z } from 'zod';
import { logAnswers } from '../handout/job.ts';
import { LectureSource } from '../handout/source.ts';
import { factcheckCase } from './factcheck.ts';
import { CasePlan, WrittenFlow, WrittenSlide, planCase, writeFlow, writeSlide } from './write.ts';

/** The case Pipeline's Stages, in order: web pages to open, the slide plan, the flowchart, each slide, then the blind fact-check. */
export const CASE_STAGES = ['web', 'plan', 'flow', 'slides', 'factcheck'] as const;
export type CaseStage = (typeof CASE_STAGES)[number];

/** A rule a written flowchart or slide still breaks after the writer's repairs. `slide` is its id, or "flow". */
export const CaseIssue = z.object({ slide: z.string().min(1), severity: z.enum(['high', 'medium']), message: z.string().min(1) });

export const CaseJob = z.object({
  id: z.string().min(1),
  kind: z.literal('case'),
  createdAt: z.iso.datetime(),
  course: z.string().min(1),
  text: z.string().min(1),
  /** The course's assigned questions and pasted rules, and the minutes each person has, when the course gives them. */
  questions: z.string().optional(),
  rules: z.string().optional(),
  minutes: z.number().positive().optional(),
  /** The course files. The id "case" is the case's own. */
  sources: z.array(LectureSource).min(1),
  done: z.array(z.enum(CASE_STAGES)),
  /** The web pages a provider's fetch tool returned text for. A slide may cite a web page only if it is here. */
  opened: z.array(OpenedPage).default([]),
  plan: CasePlan.optional(),
  flow: WrittenFlow.optional(),
  /** One entry per planned slide; null until written, so a reload resumes mid-Stage. */
  slides: z.array(WrittenSlide.nullable()).default([]),
  verdicts: z.array(CheckedVerdict).default([]),
  flags: z.array(Flag).default([]),
  reviews: z.array(Review).default([]),
  issues: z.array(CaseIssue).default([]),
  log: z.array(JobEvent).default([]),
});
export type CaseJob = z.infer<typeof CaseJob>;

export interface CaseDeps {
  gateway: Gateway;
  pdf: (sourceId: string) => Promise<Uint8Array>;
  image: (sourceId: string, page: number, size?: 'view' | 'full') => Promise<Uint8Array>;
  save: (job: CaseJob) => Promise<void>;
  progress?: (text: string, fraction: number) => void;
  now?: () => Date;
}

/** A presenter's name, ID and group have no field here (they go on the PDF cover only), and a caller's extra fields are dropped. */
export function newCaseJob(id: string, sources: LectureSource[], { now, ...input }: { course: string; text: string; questions?: string; rules?: string; minutes?: number; now?: Date }): CaseJob {
  if (sources.some((s) => s.id === 'case')) throw new Error('A course file cannot be called "case": that id is the case itself.');
  return CaseJob.parse({ id, kind: 'case', createdAt: (now ?? new Date()).toISOString(), ...input, sources, done: [] });
}

const logged = (job: CaseJob, stage: CaseStage, answers: Parameters<typeof logAnswers>[1], deps: CaseDeps) => [...job.log, ...logAnswers('plan', answers, deps.now?.() ?? new Date()).map((e) => ({ ...e, stage }))];
/** A slide's issues replace those of its last try. */
const issuesOf = (job: CaseJob, slide: string, problems: Array<{ severity: 'high' | 'medium'; message: string }>) => [...job.issues.filter((i) => i.slide !== slide), ...problems.map((p) => ({ slide, ...p }))];

const BROWSE =
  "You find credible web pages for a medical case presentation. Search the case's topic, then fetch each page you would cite: guidelines, review articles, standard textbooks and reputable medical sites. Open at most six. Only a page you fetch can be cited later, so never rely on a search snippet. Say in one line what you opened.";

const RUNNERS: Record<CaseStage, (job: CaseJob, deps: CaseDeps) => Promise<CaseJob>> = {
  async web(job, deps) {
    if (!deps.gateway.browse) return job;
    const content = [{ type: 'text' as const, text: `The case:\n${job.text}\n\nThe course files already given (look beyond them): ${job.sources.map((s) => s.name).join('; ')}` }];
    const answer = await deps.gateway.browse({ role: 'writer', task: 'case.web', system: BROWSE, content });
    return { ...job, opened: answer.data, log: logged(job, 'web', [answer], deps) };
  },
  async plan(job, deps) {
    const { plan, answers } = await planCase(deps.gateway, job, deps);
    return { ...job, plan, slides: plan.slides.map(() => null), log: logged(job, 'plan', answers, deps) };
  },
  async flow(job, deps) {
    const { written, problems, answers } = await writeFlow(deps.gateway, job, deps);
    return { ...job, flow: written, issues: issuesOf(job, 'flow', problems), log: logged(job, 'flow', answers, deps) };
  },
  async slides(job, deps) {
    let current = job;
    for (const [i, planned] of job.plan!.slides.entries()) {
      if (current.slides[i]) continue;
      deps.progress?.(`Writing slide ${planned.id}, ${i + 1} of ${job.plan!.slides.length}`, i / job.plan!.slides.length);
      const { written, problems, answers } = await writeSlide(deps.gateway, current, i, deps);
      current = { ...current, slides: current.slides.map((s, k) => (k === i ? written : s)), issues: issuesOf(current, planned.id, problems), log: logged(current, 'slides', answers, deps) };
      await deps.save(current);
    }
    return current;
  },
  factcheck: factcheckCase,
};

export const nextCaseStage = (job: CaseJob) => CASE_STAGES.find((s) => !job.done.includes(s));

/** Runs the remaining Stages in order and saves after each one; stops after `until` when given. */
export async function runCase(job: CaseJob, deps: CaseDeps, until?: CaseStage): Promise<CaseJob> {
  let current = job;
  for (let stage = nextCaseStage(current); stage; stage = nextCaseStage(current)) {
    current = await RUNNERS[stage](current, deps);
    current = { ...current, done: [...current.done, stage] };
    await deps.save(current);
    if (stage === until) break;
  }
  return current;
}
