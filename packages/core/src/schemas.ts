import { z } from 'zod';

// Domain schemas. Names follow GLOSSARY.md; parse external data (model output, files) with these at the boundary.

export const SourceKind = z.enum([
  'handout',
  'video',
  'transcript',
  'past-paper',
  'answer-key',
  'textbook',
  'atlas',
  'checklist',
]);
export type SourceKind = z.infer<typeof SourceKind>;

export const Source = z.object({
  id: z.string().min(1),
  kind: SourceKind,
  title: z.string().min(1),
  origin: z.discriminatedUnion('type', [
    z.object({ type: z.literal('file'), name: z.string().min(1), pages: z.number().int().positive().optional() }),
    z.object({ type: z.literal('url'), url: z.url() }),
  ]),
});
export type Source = z.infer<typeof Source>;

/** One place inside a Source. Slide numbers are kept as printed ("33", "1:s14"), never renumbered. */
export const Locator = z
  .discriminatedUnion('kind', [
    z.object({ kind: z.literal('slide'), sourceId: z.string().min(1), slide: z.string().min(1) }),
    z.object({ kind: z.literal('page'), sourceId: z.string().min(1), page: z.number().int().positive() }),
    z.object({
      kind: z.literal('time'),
      sourceId: z.string().min(1),
      start: z.number().nonnegative(),
      end: z.number().nonnegative(),
    }),
    z.object({ kind: z.literal('item'), sourceId: z.string().min(1), itemId: z.string().min(1) }),
  ])
  .superRefine((loc, ctx) => {
    if (loc.kind === 'time' && loc.end < loc.start) {
      ctx.addIssue({ code: 'custom', message: 'A time Locator cannot end before it starts', path: ['end'] });
    }
  });
export type Locator = z.infer<typeof Locator>;

export const Citation = z.object({
  locator: Locator,
  quote: z.string().min(1).optional(),
});
export type Citation = z.infer<typeof Citation>;

/** One atomic factual statement. Only labelled outside-knowledge lines (x.), m.), [USMLE]) may go uncited. */
export const Claim = z
  .object({
    id: z.string().min(1),
    text: z.string().min(1),
    citations: z.array(Citation),
    outsideKnowledge: z.boolean().default(false),
  })
  .superRefine((claim, ctx) => {
    if (claim.citations.length === 0 && !claim.outsideKnowledge) {
      ctx.addIssue({
        code: 'custom',
        message: 'A Claim needs a Citation unless it is labelled outside knowledge',
        path: ['citations'],
      });
    }
  });
export type Claim = z.infer<typeof Claim>;

export const VerdictKind = z.enum(['supported', 'contradicted', 'unsupported', 'uncertain']);
export type VerdictKind = z.infer<typeof VerdictKind>;

export const Verdict = z.object({
  claimId: z.string().min(1),
  verdict: VerdictKind,
  model: z.string().min(1),
  rationale: z.string().min(1),
});
export type Verdict = z.infer<typeof Verdict>;

export const Severity = z.enum(['high', 'medium', 'low']);
export type Severity = z.infer<typeof Severity>;

export const Flag = z.object({
  id: z.string().min(1),
  origin: z.enum(['rule', 'verifier', 'lecture-check']),
  severity: Severity,
  kind: z.enum([
    'contradicted',
    'unsupported',
    'uncertain',
    'answer-uncertain',
    'layout',
    'factual_error',
    'misspoken',
    'unclear',
    'oversimplified',
    'inconsistent',
    'possible_asr_error',
  ]),
  message: z.string().min(1),
  claimId: z.string().min(1).optional(),
  locator: Locator.optional(),
  /** Where the evidence is, when `locator` points elsewhere: a tutor-check Flag's `locator` is the time said, `evidence` the handout page. */
  evidence: Locator.optional(),
  suggestion: z.string().min(1).optional(),
});
export type Flag = z.infer<typeof Flag>;

export const Review = z.discriminatedUnion('decision', [
  z.object({ flagId: z.string().min(1), decision: z.literal('approve'), reviewer: z.string().min(1), at: z.iso.datetime() }),
  z.object({ flagId: z.string().min(1), decision: z.literal('reject'), reviewer: z.string().min(1), at: z.iso.datetime() }),
  z.object({
    flagId: z.string().min(1),
    decision: z.literal('edit'),
    editedText: z.string().min(1),
    reviewer: z.string().min(1),
    at: z.iso.datetime(),
  }),
]);
export type Review = z.infer<typeof Review>;

/** AC = from a past paper (every year it appeared), Check = written from the lecture, Spot = image station. */
export const Item = z
  .object({
    id: z.string().min(1),
    origin: z.enum(['ac', 'check', 'spot']),
    stem: z.string().min(1),
    options: z.array(z.string().min(1)).min(2).optional(),
    answer: z.string().min(1),
    explanation: z.string().min(1),
    years: z.array(z.string().regex(/^AC\d{2}(–\d{2})?$/)).optional(),
    citations: z.array(Citation),
    recallNote: z.string().min(1).optional(),
  })
  .superRefine((item, ctx) => {
    if (item.origin === 'ac' && !item.years?.length) {
      ctx.addIssue({ code: 'custom', message: 'An AC Item lists every year it appeared', path: ['years'] });
    }
    if (item.origin === 'check' && item.years?.length) {
      ctx.addIssue({ code: 'custom', message: 'A Check Item never carries AC years', path: ['years'] });
    }
  });
export type Item = z.infer<typeof Item>;

/** A Hook comes from a curated list with a source link, never from model memory. */
export const Hook = z.object({
  kind: z.enum(['drama', 'case']),
  title: z.string().min(1),
  topic: z.string().min(1),
  summary: z.string().min(1).max(280),
  link: z.url(),
});
export type Hook = z.infer<typeof Hook>;

export const Role = z.enum(['planner', 'writer', 'verifier', 'transcriber', 'vision', 'coder', 'fast']);
export type Role = z.infer<typeof Role>;

/** Lecture Format v1: everything a video player needs to show one lecture. Times are seconds. */
export const LectureFormat = z.object({
  version: z.literal(1),
  source: z.object({
    title: z.string().min(1),
    url: z.url().optional(),
    durationSec: z.number().positive(),
    language: z.string().min(2),
  }),
  segments: z.array(z.object({ start: z.number().nonnegative(), end: z.number().nonnegative(), text: z.string() })),
  chapters: z.array(z.object({ start: z.number().nonnegative(), title: z.string().min(1) })),
  summary: z.object({
    overview: z.string(),
    bullets: z.array(z.object({ text: z.string().min(1), start: z.number().nonnegative().optional() })),
  }),
  quiz: z.array(
    z.object({ item: Item, anchor: z.object({ start: z.number().nonnegative(), end: z.number().nonnegative() }) }),
  ),
  /** Terms the lecturer explains, each with the time of the explanation. Optional: v1 files written without it stay valid. */
  glossary: z.array(z.object({ term: z.string().min(1), definition: z.string().min(1), start: z.number().nonnegative() })).optional(),
  flags: z.array(Flag),
  provenance: z.object({
    models: z.partialRecord(Role, z.string().min(1)),
    createdAt: z.iso.datetime(),
    reviewedBy: z.string().min(1).optional(),
  }),
});
export type LectureFormat = z.infer<typeof LectureFormat>;

/** One line of a Job's log: a model call with its tokens, a fallback, or a note from a check. */
export const JobEvent = z.object({
  at: z.iso.datetime(),
  stage: z.string().min(1),
  kind: z.enum(['call', 'fallback', 'note']),
  message: z.string().min(1),
  model: z.string().optional(),
  tokens: z.object({ input: z.number().int().nonnegative(), output: z.number().int().nonnegative() }).optional(),
});
export type JobEvent = z.infer<typeof JobEvent>;
