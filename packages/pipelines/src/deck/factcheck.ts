import { type Claim, type Flag, type Review } from '@knowsis/core';
import type { Answer } from '@knowsis/ai';
import { type CheckedVerdict, type ClaimGroup, doseFlag, isStandIn, verdictFlag, verifyClaims } from '@knowsis/factcheck';
import { logAnswers } from '../handout/job.ts';
import { keepMarks, reviewedText } from '../handout/review.ts';
import { PLACEMENT, PREFIX, leakedBlanks } from './cards.ts';
import type { DeckDeps, DeckJob } from './job.ts';
import { sectionQuestions } from './order.ts';

/**
 * A checkable statement of the deck. Its id names its place: a card's line (`H-C1.l2`), Thai key point (`.k1`),
 * Thai explanation (`.x1`), tutor note (`.n1`), SAY line (`.s`) or tutor diagram (`.d`); a question's answer (`H1.a`),
 * Thai answer bullet (`H1.b1`), recall note (`H1.r`) or SAY line (`H1.s`); a section's Thai big picture (`H.big`), exam
 * trap (`H.t1`), opening SAY line (`H.o`), "Understand it" point (`H.u1`) or plan blurb (`H.p`).
 */
export interface DeckClaim {
  claim: Claim;
  label: string;
  section: number;
  /** A table row is checked with its header; a fix cannot be written back cell by cell, so it goes in the message. */
  tableRow?: true;
  /** What the Review tells the tutor before they decide on a Flag of this Claim. */
  note?: string;
}

const OFFICIAL_KEY = 'This answer follows the official key. A fix that changes it moves the deck away from the key, so approve one only when the key itself is wrong.';

const plain = (text: string) => text.replace(/<br\s*\/?>/g, ' ').replace(/<\/?(b|i|sub|sup)>/g, '').replace(/\{\{|\}\}/g, '');
const cells = (row: string) => plain(row).replace(/^\|\s*|\s*\|\s*$/g, '').split(/\s*\|\s*/);
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const LETTERS = 'ABCDEFGH';
const letters = (options: string[]) => options.map((o, i) => `${LETTERS[i]}. ${o}`).join('; ');
// Claims carry their card, question or section in a closing parenthesis; a fix that repeats it, in any quote marks, is trimmed back.
const CONTEXT = /\s*\((?:card |question [^:]*: |section )["“'‘][\s\S]*$/;
// The marks a deck text can carry. The verifier sees the text without them, so a fix gets each back where its word survives.
const MARKS = [['{{', '}}'], ['<b>', '</b>'], ['<i>', '</i>'], ['<sub>', '</sub>'], ['<sup>', '</sup>']] as const;
const pagesOf = (cards: Array<{ figures: Array<{ page: number }> }>) => cards.flatMap((c) => c.figures.map((f) => f.page));

/**
 * Every checkable statement of the deck. Tutor notes, tutor diagrams and textbook answers are outside knowledge; the rest cite the
 * section's slides, the figures of their own card first (a question's card is the one it follows), so a Flag never
 * points at the section's title slide when a slide with the content exists.
 */
export function deckClaims(job: DeckJob): DeckClaim[] {
  const out: DeckClaim[] = [];
  (job.plan?.sections ?? []).forEach((section, i) => {
    const pages = range(section.from, section.to);
    const cite = (first: number[] = []) => [...new Set([...first, ...pages])].map((page) => ({ locator: { kind: 'page' as const, sourceId: section.source, page } }));
    const add = (id: string, text: string, label: string, outside: boolean, citations = cite(), extra: Pick<DeckClaim, 'tableRow' | 'note'> = {}) =>
      out.push({ claim: { id, text, citations: outside ? [] : citations, outsideKnowledge: outside }, label, section: i, ...extra });
    const layers = job.layers[i];
    const cards = job.cards[i] ?? [];
    for (const card of cards) {
      const at = `Section ${section.id}, card ${card.id} “${card.title}”`;
      const onCard = cite(pagesOf([card]));
      let heading = '';
      card.lines.forEach((line, k) => {
        if (PLACEMENT.test(line.trim())) return;
        if (line.startsWith('## ')) return void (heading = plain(line.slice(3)));
        const context = ` (card “${card.title}”${heading ? `, under “${heading}”` : ''})`;
        if (line.startsWith('|')) {
          const head = card.lines.slice(0, k).findLastIndex((l) => !l.startsWith('|')) + 1;
          if (head === k) return;
          const header = cells(card.lines[head]!);
          const text = cells(line).map((c, n) => (header[n] ? `${header[n]}: ${c}` : c)).join('; ');
          return add(`${card.id}.l${k + 1}`, `${text}${context}`, `${at}, table row`, false, onCard, { tableRow: true });
        }
        add(`${card.id}.l${k + 1}`, `${plain(line.replace(PREFIX, ''))}${context}`, `${at}, line ${k + 1}`, false, onCard);
      });
      const thai = layers?.cards.find((c) => c.id === card.id);
      const context = ` (card “${card.title}”)`;
      thai?.keyPoints.forEach((t, n) => add(`${card.id}.k${n + 1}`, `${plain(t)}${context}`, `${at}, Thai key point ${n + 1}`, false, onCard));
      thai?.explain.forEach((t, n) => add(`${card.id}.x${n + 1}`, `${plain(t)}${context}`, `${at}, Thai explanation ${n + 1}`, false, onCard));
      thai?.notes.forEach((note, n) => add(`${card.id}.n${n + 1}`, `${plain(note.text)}${context}`, `${at}, tutor note ${n + 1}`, true));
      if (thai) add(`${card.id}.s`, `${plain(thai.say)}${context}`, `${at}, SAY line`, false, onCard);
      if (thai?.diagram) add(`${card.id}.d`, `${plain(thai.diagram)}${context}`, `${at}, tutor diagram`, true);
    }
    for (const q of sectionQuestions(job, i)) {
      const at = `Section ${section.id}, question ${q.id} (${q.item.years.join(' · ')})`;
      const ask = `${q.item.stem}${q.item.options ? ` Options: ${letters(q.item.options)}.` : ''}`;
      const settled = q.answer && q.answer.basis !== 'uncertain';
      const outside = !settled || q.answer!.basis === 'textbook';
      const onCard = cite(pagesOf([cards[q.card]!]));
      if (settled) add(`${q.id}.a`, `Question: ${ask} Answer: ${q.answer!.answer}. ${q.answer!.explanation}`, `${at}, answer`, outside, onCard, q.item.keyAnswer && q.answer!.answer.trim() === q.item.keyAnswer ? { note: OFFICIAL_KEY } : {});
      const asked = ` (question ${q.id}: “${ask}”)`;
      const layer = layers?.questions.find((x) => x.id === q.id);
      layer?.bullets.forEach((b, n) => add(`${q.id}.b${n + 1}`, `${plain(b)}${asked}`, `${at}, Thai answer bullet ${n + 1}`, outside, onCard));
      if (layer?.say) add(`${q.id}.s`, `${plain(layer.say)}${asked}`, `${at}, SAY line`, outside, onCard);
      if (q.answer?.recallNote) add(`${q.id}.r`, `${plain(q.answer.recallNote)}${asked}`, `${at}, recall note`, outside, onCard);
    }
    const at = `Section ${section.id} “${section.short}”`;
    const onCards = cite(pagesOf(cards));
    add(`${section.id}.p`, `${plain(section.blurb)} (section “${section.title}”)`, `${at}, section blurb`, false, onCards);
    if (layers) {
      add(`${section.id}.big`, `${plain(layers.big)} (section “${section.title}”)`, `${at}, Thai big picture`, false, onCards);
      layers.traps.forEach((t, n) => add(`${section.id}.t${n + 1}`, `${plain(t)} (section “${section.title}”)`, `${at}, exam trap ${n + 1}`, false, onCards));
      add(`${section.id}.o`, `${plain(layers.open)} (section “${section.title}”)`, `${at}, opening SAY line`, false, onCards);
      layers.summary.forEach((t, n) => add(`${section.id}.u${n + 1}`, `${plain(t)} (section “${section.title}”)`, `${at}, summary point ${n + 1}`, false, onCards));
    }
  });
  return out;
}

/** Rule checks that still failed after the writer's repairs, as Flags for the tutor. */
const issueFlag = (issue: DeckJob['issues'][number], index: number): Flag => ({
  id: `flag-rule-${issue.stage}-${index + 1}`,
  origin: 'rule',
  severity: 'medium',
  kind: issue.stage === 'answers' ? 'unsupported' : 'layout',
  message: `${issue.section ? `Section ${issue.section}: ` : ''}${issue.message}`,
});

/**
 * The fact-check Stage: each section's Claims go to the verifier with only that section's slides (ADR 0004). Each
 * finished request is saved at once, so a retry after a failure sends only the Claims that have no Verdict yet; a stand-in
 * for a Claim the verifier skipped counts as none.
 */
export async function factcheckDeck(job: DeckJob, deps: DeckDeps): Promise<DeckJob> {
  const claims = deckClaims(job);
  const kept = job.verdicts.filter((v) => !isStandIn(v) && claims.some((c) => c.claim.id === v.claimId));
  const todo = claims.filter((c) => !kept.some((v) => v.claimId === c.claim.id));
  const groups: ClaimGroup[] = [];
  for (const [i, section] of (job.plan?.sections ?? []).entries()) {
    const mine = todo.filter((c) => c.section === i && !c.claim.outsideKnowledge).map((c) => c.claim);
    if (!mine.length) continue;
    const source = job.sources.find((s) => s.id === section.source)!;
    const pages = await Promise.all(
      range(section.from, section.to).map(async (page) => ({ page, text: source.pages[page - 1]?.text ?? '', image: await deps.image(source.id, page, 'view') })),
    );
    groups.push({ claims: mine, pages });
  }
  const outside = todo.filter((c) => c.claim.outsideKnowledge).map((c) => c.claim);
  const fresh: CheckedVerdict[] = [];
  const paid: Answer<unknown>[] = [];
  const checked = (): DeckJob => ({ ...job, verdicts: [...kept, ...fresh], log: [...job.log, ...logAnswers('factcheck', paid, deps.now?.() ?? new Date())] });
  await verifyClaims(deps.gateway, { groups, outside, rules: 'deck' }, async (done, total, finished) => {
    fresh.push(...finished.verdicts);
    paid.push(finished.answer);
    deps.progress?.(`Checking claims: part ${done} of ${total}`, done / total);
    await deps.save(checked());
  });
  const verdicts = [...kept, ...fresh];
  const byId = new Map(claims.map((c) => [c.claim.id, c]));
  const uncertain = (job.plan?.sections ?? []).flatMap((section, i) =>
    sectionQuestions(job, i)
      .filter((q) => !q.answer || q.answer.basis === 'uncertain')
      .map((q): Flag => ({
        id: `flag-answer-${q.item.id}`,
        origin: 'rule',
        severity: 'medium',
        kind: 'answer-uncertain',
        // The Review opens the deck on this question; an unsettled answer has no Claim of its own.
        claimId: q.id,
        message: `Section ${section.id}, question ${q.id} (${q.item.years.join(' · ')}): the answer could not be settled from a key, the lecture or a textbook, so the deck shows it as an open question.`,
      })),
  );
  const flags = [
    ...uncertain,
    ...job.issues.map(issueFlag),
    ...claims.flatMap((c) => doseFlag(c.claim, c.label) ?? []),
    ...verdicts.flatMap((v): Flag[] => {
      const c = byId.get(v.claimId)!;
      const flag = verdictFlag(v, c.claim, c.label);
      if (!flag || !c.tableRow || !flag.suggestion) return flag ? [flag] : [];
      const { suggestion, ...rest } = flag;
      return [{ ...rest, message: `${rest.message} Suggested wording: ${suggestion}` }];
    }),
  ];
  return { ...checked(), flags };
}

interface Place { text: string; write: (text: string) => DeckJob }

const ID = /^(.+)\.(big|[abdklnoprstux])(\d*)$/;
const swap = <T>(list: T[], at: number, change: (old: T) => T) => list.map((x, k) => (k === at ? change(x) : x));
const withMarks = (old: string, text: string) => MARKS.reduce((t, [open, close]) => keepMarks(old, t, open, close), text);
/** A place whose fix gets the old text's blanks and marks back wherever their words survive. */
const marked = (old: string, write: (text: string) => DeckJob): Place => ({ text: old, write: (fix) => write(withMarks(old, fix)) });

/**
 * The key and the reason an answer fix gives. A multiple-choice fix keys only in the form "Answer: B. <why>"; an open
 * one gives the words up to the first full stop after "Answer:". Undefined otherwise, or when the fix says "Answer:"
 * more than once, so a fix never moves the key by a guess.
 */
function readAnswer(text: string, options: string[] | null, old: string): { answer: string; explanation: string } | undefined {
  if ((text.match(/answer\s*[:：]/gi) ?? []).length !== 1) return undefined;
  if (options) {
    const [, answer = '', explanation = ''] = /(?:^|\s)Answer: ([A-H])\. (\S[\s\S]*)$/.exec(text) ?? [];
    return answer && LETTERS.indexOf(answer) < options.length ? { answer, explanation: explanation.trim() } : undefined;
  }
  const said = /(?:^|\s)Answer:\s*([\s\S]*)$/i.exec(text)?.[1]?.trim() ?? '';
  // The old answer stays whole when the fix repeats it, full stops and all.
  const answer = [old, plain(old)].find((whole) => said.startsWith(`${whole}.`)) ?? /^(.+?)(?=\.\s|\.?$)/s.exec(said)?.[1];
  const explanation = said.slice(answer?.length ?? 0).replace(/^[\s.]*/, '').trim();
  return answer && explanation ? { answer, explanation } : undefined;
}

/** Where a Claim id points in the deck: the text there now, and how to write new text in its place. */
function placeOf(job: DeckJob, claimId: string): Place | undefined {
  const m = ID.exec(claimId);
  if (!m) return undefined;
  const [, at = '', part = '', num = ''] = m;
  const n = Number(num) - 1;
  const withLayers = (i: number, change: (l: NonNullable<DeckJob['layers'][number]>) => DeckJob['layers'][number]) => ({ ...job, layers: swap(job.layers, i, (l) => (l ? change(l) : l)) });
  // A SAY line sits on a card or a question; the id says which.
  if ('lkxnd'.includes(part) || (part === 's' && job.cards.some((cards) => cards?.some((c) => c.id === at)))) {
    const i = job.cards.findIndex((cards) => cards?.some((c) => c.id === at));
    const card = job.cards[i]?.find((c) => c.id === at);
    if (!card) return undefined;
    if (part === 'l') {
      const old = card.lines[n];
      if (old === undefined) return undefined;
      const line = (text: string) => {
        if (old.startsWith('|')) return text.trim().startsWith('|') ? text.trim() : `| ${text.trim()} |`;
        return PREFIX.test(text) ? text : `${PREFIX.exec(old)?.[0] ?? ''}${text}`;
      };
      return marked(old, (text) => {
        const fixed = { ...card, lines: swap(card.lines, n, () => line(text)) };
        const leaked = leakedBlanks(fixed).filter((answer) => !leakedBlanks(card).includes(answer));
        if (leaked.length) throw new Error(`Card ${card.id}: this fix repeats "${leaked[0]}", which is a blank on the card, so the card would print its answer. Reword the fix so the word appears once.`);
        return { ...job, cards: swap(job.cards, i, (cards) => cards!.map((c) => (c.id === at ? fixed : c))) };
      });
    }
    const thai = job.layers[i]?.cards.find((c) => c.id === at);
    const old = part === 'k' ? thai?.keyPoints[n] : part === 'x' ? thai?.explain[n] : part === 's' ? thai?.say : part === 'd' ? thai?.diagram : thai?.notes[n]?.text;
    if (old === undefined || old === null) return undefined;
    const update = (text: string) => (c: NonNullable<typeof thai>) =>
      part === 'k' ? { ...c, keyPoints: swap(c.keyPoints, n, () => text) }
      : part === 'x' ? { ...c, explain: swap(c.explain, n, () => text) }
      : part === 's' ? { ...c, say: text }
      : part === 'd' ? { ...c, diagram: text }
      : { ...c, notes: swap(c.notes, n, (note) => ({ ...note, text })) };
    return marked(old, (text) => withLayers(i, (l) => ({ ...l, cards: l.cards.map((c) => (c.id === at ? update(text)(c) : c)) })));
  }
  if ('abrs'.includes(part)) {
    const i = (job.plan?.sections ?? []).findIndex((_, k) => sectionQuestions(job, k).some((q) => q.id === at));
    const q = sectionQuestions(job, i).find((x) => x.id === at);
    if (part === 's') {
      const old = job.layers[i]?.questions.find((x) => x.id === at)?.say;
      return old ? marked(old, (text) => withLayers(i, (l) => ({ ...l, questions: l.questions.map((x) => (x.id === at ? { ...x, say: text } : x)) }))) : undefined;
    }
    if (!q?.answer) return undefined;
    if (part === 'r') {
      const { id, recallNote } = q.answer;
      return recallNote ? marked(recallNote, (text) => ({ ...job, answers: swap(job.answers, i, (list) => list!.map((a) => (a.id === id ? { ...a, recallNote: text } : a))) })) : undefined;
    }
    if (part === 'b') {
      const old = job.layers[i]?.questions.find((x) => x.id === at)?.bullets[n];
      if (old === undefined) return undefined;
      return marked(old, (text) => withLayers(i, (l) => ({ ...l, questions: l.questions.map((x) => (x.id === at ? { ...x, bullets: swap(x.bullets, n, () => text) } : x)) })));
    }
    const answer = q.answer;
    const options = q.item.options;
    const write = (text: string) => {
      const said = readAnswer(text, options, answer.answer);
      if (!said) throw new Error(`Question ${q.id}: write the fix as "Answer: ${options ? `<letter A to ${LETTERS[options.length - 1]}>` : '<short answer>'}. <why>", with "Answer:" written once, to change its answer.`);
      // An open answer gets its own marks back first, so a fix that only drops them does not move it.
      const key = options ? said.answer : withMarks(answer.answer, said.answer);
      const moved = key !== answer.answer;
      // The recall note, the Thai reasons and the SAY line argued for the old key; without them the deck shows the new explanation.
      // Marks come back inside the explanation only, so an old bold "B" can never land on the key letter.
      const explanation = withMarks(answer.explanation, said.explanation);
      const answers = swap(job.answers, i, (list) => list!.map((a) => (a.id === answer.id ? { ...answer, ...said, answer: key, explanation, ...(moved ? { recallNote: null } : {}) } : a)));
      if (!moved) return { ...job, answers };
      return { ...withLayers(i, (l) => ({ ...l, questions: l.questions.map((x) => (x.id === at ? { ...x, bullets: [], say: null } : x)) })), answers };
    };
    return { text: `Answer: ${answer.answer}. ${answer.explanation}`, write };
  }
  const i = (job.plan?.sections ?? []).findIndex((s) => s.id === at);
  if (part === 'p') {
    const old = job.plan?.sections[i]?.blurb;
    return old === undefined ? undefined : marked(old, (text) => ({ ...job, plan: { sections: job.plan!.sections.map((s, k) => (k === i ? { ...s, blurb: text } : s)) } }));
  }
  const layers = job.layers[i];
  const old = part === 'big' ? layers?.big : part === 'o' ? layers?.open : part === 'u' ? layers?.summary[n] : layers?.traps[n];
  if (old === undefined) return undefined;
  return marked(old, (text) => withLayers(i, (l) =>
    part === 'big' ? { ...l, big: text } : part === 'o' ? { ...l, open: text } : part === 'u' ? { ...l, summary: swap(l.summary, n, () => text) } : { ...l, traps: swap(l.traps, n, () => text) },
  ));
}

/** The text a Claim id points at, with its blanks and bold, for the Edit box. */
export const deckRawText = (job: DeckJob, claimId: string) => placeOf(job, claimId)?.text;

/**
 * Writes new text where a Claim id points; a card line keeps its block marker, and every text keeps its blanks and
 * marks wherever their words survive (an answer, inside its explanation). Throws on an answer fix that is not in the
 * "Answer: <key>. <why>" form, and on a card line fix that shows a blank's answer unblanked.
 */
export function writeDeckClaim(job: DeckJob, claimId: string, text: string): DeckJob {
  return placeOf(job, claimId)?.write(text.replace(CONTEXT, '').trim()) ?? job;
}

/** Records a Review and writes an approved fix or an edit into the deck; a rejection changes nothing in the deck. Throws as writeDeckClaim does, so the caller keeps the Flag open. */
export function applyDeckReview(job: DeckJob, review: Review): DeckJob {
  const flag = job.flags.find((f) => f.id === review.flagId);
  if (!flag) throw new Error(`No Flag ${review.flagId} on this deck.`);
  const next = { ...job, reviews: [...job.reviews.filter((r) => r.flagId !== review.flagId), review] };
  const text = reviewedText(flag, review);
  return text && flag.claimId ? writeDeckClaim(next, flag.claimId, text) : next;
}
