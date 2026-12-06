import type { Answer, Gateway } from '@knowsis/ai';
import type { Claim, Flag } from '@knowsis/core';
import { CheckedVerdict, type ClaimGroup, isStandIn, verdictFlag, verifyClaims } from '@knowsis/factcheck';
import { z } from 'zod';
import { logAnswers } from '../handout/job.ts';
import type { LectureSource } from '../handout/source.ts';
import { transcriptText } from './analyze.ts';
import type { LectureJob } from './job.ts';
import { seconds } from './youtube.ts';

/** A statement of fact the tutor made, where it is on the recording, and the handout pages that cover it. No page means the handout does not cover it. */
export const Statement = z.object({
  id: z.string().min(1),
  start: z.number().nonnegative(),
  end: z.number().nonnegative(),
  quote: z.string().min(1),
  text: z.string().min(1),
  pages: z.array(z.number().int().positive()),
});
export type Statement = z.infer<typeof Statement>;

/** The tutor check kept on a Lecture Job, so a reload resumes with the statements listed and the Verdicts already given. */
export const LectureCheck = z.object({ statements: z.array(Statement), verdicts: z.array(CheckedVerdict) });
export type LectureCheck = z.infer<typeof LectureCheck>;

const Listing = z.object({
  statements: z.array(z.object({ time: z.string(), quote: z.string().min(1), claim: z.string().min(1), pages: z.array(z.number().int()) })),
});

const SYSTEM = `You prepare a tutor's recorded session to be checked against the tutor's own handout. You get the transcript, each line with its time, and the text of the handout's PDF pages.
List, in order, each statement of medical fact the tutor makes. Leave out greetings, questions to the students, study tips, jokes and anything that states no fact. For each one:
- time: the time of the transcript line where the tutor says it, as MM:SS or HH:MM:SS without brackets.
- quote: the tutor's words for it, copied exactly from that one line.
- claim: the statement on its own, in the tutor's language, with anything the tutor left implied written out. State what the tutor said, even if it looks wrong. Never correct it and never add to it.
- pages: the PDF pages that cover the same point, as few as settle it, usually one. Choose them by reading the page text only. Use an empty list when no page covers it.
You are not judging whether the tutor is right. Another reader does that, against the pages you name.`;

// A time the model wrote is only a hint to where the quote is; the line that says it fixes the Locator.
const SLACK = 30;
const TIME = /^\[?(\d{1,2}:\d{2}(?::\d{2})?)\]?$/;
const squash = (text: string) => text.normalize('NFKC').toLowerCase().replace(/\s+/g, '');
const parseTime = (raw: string) => {
  const match = TIME.exec(raw.trim());
  return match ? seconds(match[1]!) : undefined;
};

/**
 * The tutor's statements, each kept only where the recording backs it: a quote that is not on a transcript line within
 * half a minute of the time given is left out, so a Flag never attributes to the tutor words they did not say, and
 * the Locator is the line that says it. Pages outside the handout are dropped.
 */
async function listStatements(
  gateway: Gateway,
  input: { job: LectureJob; source: LectureSource },
): Promise<{ statements: Statement[]; answer: Answer<unknown> }> {
  const { job, source } = input;
  const pages = source.pages.filter((p) => p.text.trim());
  const answer = await gateway.generate({
    role: 'writer',
    task: 'lecture.check',
    schema: Listing,
    system: SYSTEM,
    content: [
      {
        type: 'text',
        text: `<transcript>\n${transcriptText(job.segments)}\n</transcript>\n\n${pages.map((p) => `PDF page ${p.page}:\n${p.text}`).join('\n\n')}`,
      },
    ],
  });
  const known = new Set(source.pages.map((p) => p.page));
  const statements = answer.data.statements.flatMap((s, i): Statement[] => {
    const at = parseTime(s.time);
    const needle = squash(s.quote);
    if (at === undefined || !needle) return [];
    const line = job.segments
      .filter((x) => Math.abs(x.start - at) <= SLACK && squash(x.text).includes(needle))
      .sort((a, b) => Math.abs(a.start - at) - Math.abs(b.start - at))[0];
    if (!line) return [];
    const cited = [...new Set(s.pages)].filter((p) => known.has(p)).sort((a, b) => a - b);
    return [{ id: `s${i + 1}`, start: line.start, end: Math.max(line.end, line.start), quote: s.quote, text: s.claim, pages: cited }];
  });
  return { statements, answer };
}

const claimOf = (s: Statement, sourceId: string): Claim => ({
  id: s.id,
  text: s.text,
  citations: s.pages.map((page) => ({ locator: { kind: 'page', sourceId, page } })),
  outsideKnowledge: false,
});

/**
 * One Flag for each Verdict that finds the tutor against the handout: contradicted is high, uncertain medium. An unsupported
 * Verdict is the tutor adding to the handout, which is no Flag, like a statement no page covers. The Flag's `locator` is the time
 * said, as every Lecture Flag's is, and `evidence` the handout page: the cited one whose text holds the verifier's quote, else the first.
 */
function flagsOf(job: LectureJob, source: LectureSource, check: LectureCheck): Flag[] {
  return check.verdicts.flatMap((v): Flag[] => {
    const s = check.statements.find((x) => x.id === v.claimId);
    if (!s || !s.pages.length || v.verdict === 'unsupported') return [];
    const flag = verdictFlag(v, claimOf(s, source.id), `“${s.quote}”`);
    if (!flag) return [];
    const quote = v.quote ? squash(v.quote) : undefined;
    const page = s.pages.find((p) => quote && squash(source.pages.find((x) => x.page === p)?.text ?? '').includes(quote)) ?? s.pages[0]!;
    return [
      {
        ...flag,
        locator: { kind: 'time', sourceId: job.id, start: s.start, end: s.end },
        evidence: { kind: 'page', sourceId: source.id, page },
      },
    ];
  });
}

export interface CheckDeps {
  gateway: Gateway;
  save: (job: LectureJob) => Promise<void>;
  /** A handout page as JPEG for the verifier; without it the verifier reads the page's text layer alone. */
  image?: (page: number) => Promise<Uint8Array>;
  progress?: (text: string, fraction: number) => void;
  now?: () => Date;
}

/**
 * Checks a recorded session against the tutor's own handout, whose pages are the Handout Job's `source`. The writer lists what
 * the tutor states and the pages that cover it; the blind verifier (ADR 0004) then sees each statement alone with only
 * the pages it cites, statements sharing the same pages in one request. The Flags join the Lecture's own, where a Review and
 * a pinned correction find them. Each request is saved as it finishes, so a retry asks only for the Verdicts still missing.
 */
export async function checkAgainstHandout(job: LectureJob, source: LectureSource, deps: CheckDeps): Promise<LectureJob> {
  const lecture = job.lecture;
  if (!lecture) throw new Error('Run the lecture analysis before checking it against a handout.');
  const clock = () => deps.now?.() ?? new Date();
  const stage = (answers: Answer<unknown>[]) => logAnswers('factcheck', answers, clock()).map((e) => ({ ...e, stage: 'check' }));
  let current = job;
  if (!current.check) {
    deps.progress?.('Listing what the tutor states…', 0.05);
    const { statements, answer } = await listStatements(deps.gateway, { job, source });
    current = { ...job, check: { statements, verdicts: [] }, log: [...job.log, ...stage([answer])] };
    await deps.save(current);
  }
  const { statements, verdicts: given } = current.check!;
  const kept = given.filter((v) => !isStandIn(v));
  const todo = statements.filter((s) => s.pages.length && !kept.some((v) => v.claimId === s.id));
  const sets = new Map<string, Statement[]>();
  for (const s of todo) sets.set(s.pages.join(), [...(sets.get(s.pages.join()) ?? []), s]);
  const groups: ClaimGroup[] = await Promise.all(
    [...sets.values()].map(async (same) => ({
      claims: same.map((s) => claimOf(s, source.id)),
      pages: await Promise.all(
        same[0]!.pages.map(async (page) => {
          const image = await deps.image?.(page);
          return { page, text: source.pages.find((p) => p.page === page)?.text ?? '', ...(image ? { image } : {}) };
        }),
      ),
    })),
  );
  const fresh: CheckedVerdict[] = [];
  const paid: Answer<unknown>[] = [];
  const checked = (): LectureJob => {
    const check = { statements, verdicts: [...kept, ...fresh] };
    const flags = [...lecture.flags.filter((f) => f.origin !== 'verifier'), ...flagsOf(job, source, check)];
    return { ...current, check, lecture: { ...lecture, flags }, log: [...current.log, ...stage(paid)] };
  };
  await verifyClaims(deps.gateway, { groups, outside: [], rules: 'lecture' }, async (done, total, finished) => {
    fresh.push(...finished.verdicts);
    paid.push(finished.answer);
    deps.progress?.(`Checking the tutor's statements: part ${done} of ${total}`, done / total);
    await deps.save(checked());
  });
  return checked();
}
