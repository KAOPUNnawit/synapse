import type { Answer } from '@knowsis/ai';
import { type CaseSlide, type Claim, type Flag, type Review } from '@knowsis/core';
import { type CheckedVerdict, type ClaimGroup, isStandIn, verdictFlag, verifyClaims } from '@knowsis/factcheck';
import { logAnswers } from '../handout/job.ts';
import { keepMarks, reviewedText } from '../handout/review.ts';
import { evidence, lookup, validRefs } from './doc.ts';
import type { CaseDeps, CaseJob } from './job.ts';
import { type Ref, plain } from './write.ts';

/**
 * A checkable statement of the case. Its id is its slide and its place in it, joined by dots (`q2.why.0`: the first
 * explanation line of slide q2; `f3.o.0`: the answer of a poll; `flow.e2`: the third arrow of the flowchart).
 */
export interface CaseClaim {
  claim: Claim;
  label: string;
  /** What the claim is checked against: its slide's id, or "flow". */
  group: string;
  /** The pages it cites that exist. */
  refs: Ref[];
  /** Whether a fix can be written into the slide: a plain line, not a key, a table row, a finding or an arrow. */
  writable: boolean;
}

type Line = { path: string; text: string; label: string; writable: boolean };
type Block = Extract<CaseSlide, { kind: 'concept' }>['body'][number];

function blockLines(b: Block, at: string, add: (path: string, text: string, label: string, writable?: boolean) => void): void {
  switch (b.block) {
    case 'table':
      return b.rows.forEach((row, r) => add(`${at}.rows.${r}`, row.map((c, j) => (b.head[j] ? `${b.head[j]}: ${c}` : c)).join('; '), `table row ${r + 1}`, false));
    case 'list':
    case 'search':
      b.items.forEach((t, k) => (b.block === 'list' && b.style === 'refs' ? undefined : add(`${at}.items.${k}`, t, `item ${k + 1}`)));
      if (b.block === 'search') add(`${at}.text`, b.text, 'note');
      return;
    case 'note':
    case 'srcline':
      return add(`${at}.text`, b.text, 'note');
    case 'cards':
      return b.cards.forEach((c, k) => add(`${at}.cards.${k}.text`, `${c.heading}: ${c.text}`, `card ${k + 1}`, false));
    case 'two':
      return blockLines(b.right, `${at}.right`, add);
  }
}

/** The studied lines of a slide: what a student reads to learn from it, and what the presenter says. Distractors are not claims. */
function slideLines(s: CaseSlide): Line[] {
  const about = 'q' in s ? `question “${plain(s.q)}”` : `slide “${plain(s.title)}”`;
  const out: Line[] = [];
  const add = (path: string, text: string, label: string, writable = true) => out.push({ path, text: `${plain(text)} (${about})`, label, writable });
  add('say', s.say, 'SAY line');
  if ('why' in s) s.why.forEach((t, k) => add(`why.${k}`, t, `explanation ${k + 1}`));
  switch (s.kind) {
    case 'concept':
    case 'end':
      s.body.forEach((b, i) => blockLines(b, `body.${i}`, add));
      break;
    case 'poll':
    case 'flowpoll':
      out.push({ path: `o.${s.a}`, text: `Question: ${plain(s.q)} Answer: ${plain(s.o[s.a]!)}`, label: 'answer', writable: false });
      break;
    case 'tap':
      [...s.text.matchAll(/\[\[\+(.+?)\]\]/g)].forEach((m, k) => add(`finding.${k}`, `“${m[1]}” is one of the case's symptoms or signs`, `finding ${k + 1}`, false));
      break;
    case 'flowtap':
      s.chips.forEach((c, k) => c.ok && add(`chips.${k}`, `${s.q}: ${c.t}`, `chip ${k + 1}`, false));
      break;
    case 'trace':
      s.traces.forEach((t, k) => {
        add(`traces.${k}.line`, t.line, `trace ${k + 1}`);
        add(`traces.${k}.note`, t.note, `trace ${k + 1} note`);
      });
      break;
  }
  return out;
}

/** Every checkable statement of the case: the flowchart's arrows, then each slide's studied lines, each citing the pages its slide cites. */
export function caseClaims(job: CaseJob): CaseClaim[] {
  const out: CaseClaim[] = [];
  const push = (group: string, cites: Ref[], line: Line, label: string) => {
    const refs = validRefs(job, cites);
    out.push({ claim: { id: `${group}.${line.path}`, text: line.text, citations: refs.map((r) => ({ locator: lookup(job, r)!.locator })), outsideKnowledge: false }, label, group, refs, writable: line.writable });
  };
  if (job.flow) {
    const { nodes, edges } = job.flow.flow;
    const box = (name: string) => `${nodes[name]!.t}${nodes[name]!.sub ? ` (${nodes[name]!.sub})` : ''}`;
    edges.forEach(([from, to], k) => push('flow', job.flow!.cites, { path: `e${k}`, text: `${box(from)} → ${box(to)} (mechanism flowchart of “${job.plan!.title}”)`, label: 'arrow', writable: false }, `Flowchart arrow ${k + 1}`));
  }
  for (const { slide, cites } of job.slides.flatMap((e) => (e ? [e] : []))) {
    for (const line of slideLines(slide)) push(slide.id, cites, line, `Slide ${slide.id}, ${line.label}`);
  }
  return out;
}

/**
 * The fact-check Stage: each slide's Claims go to the verifier with only the pages that slide cites (ADR 0004), so a
 * Claim with no cited page that exists is never sent; the rule Flag of its slide says why. A retry sends only the Claims
 * that have no Verdict yet. The Flags are the rules the writers still broke, then the verifier's.
 */
export async function factcheckCase(job: CaseJob, deps: CaseDeps): Promise<CaseJob> {
  const claims = caseClaims(job);
  const kept = job.verdicts.filter((v) => !isStandIn(v) && claims.some((c) => c.claim.id === v.claimId));
  const todo = claims.filter((c) => c.refs.length && !kept.some((v) => v.claimId === c.claim.id));
  const groups: ClaimGroup[] = [];
  for (const group of new Set(todo.map((c) => c.group))) {
    const mine = todo.filter((c) => c.group === group);
    groups.push({ claims: mine.map((c) => c.claim), pages: await evidence(job, mine[0]!.refs, deps.image) });
  }
  const fresh: CheckedVerdict[] = [];
  const paid: Answer<unknown>[] = [];
  const checked = (): CaseJob => ({ ...job, verdicts: [...kept, ...fresh], log: [...job.log, ...logAnswers('factcheck', paid, deps.now?.() ?? new Date())] });
  await verifyClaims(deps.gateway, { groups, outside: [], rules: 'case' }, async (done, total, finished) => {
    fresh.push(...finished.verdicts);
    paid.push(finished.answer);
    deps.progress?.(`Checking claims: part ${done} of ${total}`, done / total);
    await deps.save(checked());
  });
  const byId = new Map(claims.map((c) => [c.claim.id, c]));
  const rules = job.issues.map((issue, n): Flag => ({
    id: `flag-rule-${issue.slide}-${n + 1}`,
    origin: 'rule',
    severity: issue.severity,
    kind: issue.severity === 'high' ? 'unsupported' : 'layout',
    message: `${issue.slide === 'flow' ? 'The flowchart' : `Slide ${issue.slide}`}: ${issue.message}`,
  }));
  const flags = [
    ...rules,
    ...[...kept, ...fresh].flatMap((v): Flag[] => {
      const c = byId.get(v.claimId)!;
      const flag = verdictFlag(v, c.claim, c.label);
      if (!flag || c.writable || !flag.suggestion) return flag ? [flag] : [];
      const { suggestion, ...rest } = flag;
      return [{ ...rest, message: `${rest.message} Suggested wording: ${suggestion}` }];
    }),
  ];
  return { ...checked(), flags };
}

// A fix that repeats the context a claim carries in its closing parenthesis is trimmed back.
const CONTEXT = /\s*\((?:question|slide) ["“'‘][\s\S]*$/;
const MARKS = [['{{', '}}'], ['<b>', '</b>'], ['<i>', '</i>'], ['<sub>', '</sub>'], ['<sup>', '</sup>'], ['<code>', '</code>']] as const;

/** Writes text where a Claim id points, in a plain line; the old line's marks come back wherever their words survive. Nothing changes for a Claim a fix cannot be written into. */
function writeCaseClaim(job: CaseJob, claimId: string, text: string): CaseJob {
  const [id = '', ...path] = claimId.split('.');
  const at = job.slides.findIndex((e) => e?.slide.id === id);
  const claim = caseClaims(job).find((c) => c.claim.id === claimId);
  const slide = structuredClone(job.slides[at]?.slide) as Record<string, unknown> | undefined;
  const fix = text.replace(CONTEXT, '').trim();
  if (!slide || !claim?.writable || !fix) return job;
  const holder = path.slice(0, -1).reduce<Record<string, unknown>>((node, key) => node[key] as Record<string, unknown>, slide);
  const last = path.at(-1)!;
  holder[last] = MARKS.reduce((t, [open, close]) => keepMarks(String(holder[last]), t, open, close), fix);
  return { ...job, slides: job.slides.map((e, k) => (k === at ? { ...e!, slide: slide as CaseSlide } : e)) };
}

/** Records a Review and writes an approved fix or an edit into the slide the Claim sits in; a rejection changes nothing in the case. */
export function applyCaseReview(job: CaseJob, review: Review): CaseJob {
  const flag = job.flags.find((f) => f.id === review.flagId);
  if (!flag) throw new Error(`No Flag ${review.flagId} on this case.`);
  const next = { ...job, reviews: [...job.reviews.filter((r) => r.flagId !== review.flagId), review] };
  const text = reviewedText(flag, review);
  return text && flag.claimId ? writeCaseClaim(next, flag.claimId, text) : next;
}
