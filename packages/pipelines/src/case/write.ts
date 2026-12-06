import type { Answer, Gateway, GenerateRequest, Part } from '@knowsis/ai';
import { CaseDoc, CaseSlide } from '@knowsis/core';
import { z } from 'zod';
import { BUILT_T, RESERVED, type Evidence, docIssues, evidence, lookup, sectionOf } from './doc.ts';
import type { CaseDeps, CaseJob } from './job.ts';

/** A place a line can cite: a course file's id and PDF page, the case ("case", 1) or a web page a tool opened (its address, 1). */
export const Ref = z.object({ source: z.string().min(1), page: z.number().int().positive() });
export type Ref = z.infer<typeof Ref>;

const count = z.number().int().min(0);
export const CasePlan = z.object({
  title: z.string().min(1),
  lede: z.string().min(1),
  cover: CaseDoc.shape.cover,
  /** The talk's topic sections, in order. The Sources and References sections are added around them. */
  sections: z.array(z.string().min(1)).min(1),
  /** The pages the mechanism flowchart comes from. */
  flow: z.array(Ref),
  slides: z
    .array(
      z.object({
        id: z.string().regex(/^[\w-]+$/),
        kind: z.enum(['concept', 'poll', 'tap', 'flowtap', 'flowpoll', 'trace', 'recall']),
        sec: count,
        t: count,
        tag: z.string().min(1),
        bonus: z.boolean().optional(),
        idea: z.string().min(1),
        /** The pages the slide may cite. */
        pages: z.array(Ref),
      }),
    )
    .min(1),
});
export type CasePlan = z.infer<typeof CasePlan>;
export const WrittenFlow = z.object({ flow: CaseDoc.shape.flow, cites: z.array(Ref) });
export type WrittenFlow = z.infer<typeof WrittenFlow>;
export const WrittenSlide = z.object({ slide: CaseSlide, cites: z.array(Ref) });
export type WrittenSlide = z.infer<typeof WrittenSlide>;

/** A broken rule: high when a line has no checkable source or leaks a personal detail, medium for a shape the Engine rejects. */
export interface Problem { message: string; severity: 'high' | 'medium' }
const high = (message: string): Problem => ({ message, severity: 'high' });
const medium = (message: string): Problem => ({ message, severity: 'medium' });

const norm = (text: string) => text.replace(/\s+/g, ' ').trim();
/** The text without the marks a slide can carry. */
export const plain = (text: string) => text.replace(/<\/?(?:b|i|sub|sup|code|hl|src|a)>|\{\{|\}\}|\[\[\+?|\]\]/g, '');
// A student ID has 10 digits, a national ID 13; HN is a hospital number. None belongs in the case data unless the case has it.
const PERSONAL = /\b\d{10,13}\b|\bHN[\s:#.]*\d{3,}/gi;
const ADDRESS = /https?:\/\/[^\s"<\\]+/g;

const shownFor = (job: CaseJob, id: string): Ref[] => (id === 'flow' ? job.plan!.flow : (job.plan!.slides.find((s) => s.id === id)?.pages ?? []));

/** The citation, address and personal-detail rules for anything a model wrote: every page it cites exists and was given to the writer. */
function citeProblems(job: CaseJob, id: string, written: unknown, cites: Ref[]): Problem[] {
  const opened = new Set(job.opened.map((o) => o.url));
  const text = JSON.stringify(written);
  const typed = [...text.matchAll(ADDRESS)].map((m) => m[0].replace(/[.,;:)\]]+$/, '')).filter((url) => !opened.has(url));
  const personal = [...text.matchAll(PERSONAL)].map((m) => m[0]).filter((d) => !job.text.includes(d));
  return [
    ...(cites.length ? [] : [high('It cites no page. Cite the pages of the course files, the case or an opened web page it comes from.')]),
    ...cites.flatMap((r) => {
      if (!lookup(job, r)) return [high(`It cites ${r.source} page ${r.page}, which is no page of a course file, of the case or of a web page a tool opened.`)];
      return shownFor(job, id).some((s) => s.source === r.source && s.page === r.page) ? [] : [high(`It cites ${r.source} page ${r.page}, which was not among the pages given for it.`)];
    }),
    ...typed.map((url) => high(`It writes the address ${url}, which no tool opened. Never type an address.`)),
    ...personal.map((d) => high(`It writes "${d}", which looks like a personal detail (an ID or a hospital number). Take it out.`)),
  ];
}

const flowProblems = (job: CaseJob, w: WrittenFlow): Problem[] => [...citeProblems(job, 'flow', w.flow, w.cites), ...docIssues(job, { flow: w.flow }).map(medium)];

function slideProblems(job: CaseJob, { slide, cites }: WrittenSlide): Problem[] {
  const verbatim = slide.kind !== 'tap' || norm(job.text).includes(norm(plain(slide.text)));
  return [
    ...citeProblems(job, slide.id, slide, cites),
    ...docIssues(job, { slides: [slide] }).map(medium),
    ...(verbatim ? [] : [medium("The tap slide's text is not the case verbatim. Copy the case word for word and only add the [[ ]] marks.")]),
    ...(JSON.stringify(slide).includes('"file"') ? [medium('It uses an image file. Images are not added yet: leave out figure, after, lecture and the two block.')] : []),
  ];
}

function planProblems(job: CaseJob, plan: CasePlan): string[] {
  const ids = plan.slides.map((s) => s.id);
  const talk = plan.slides.filter((s) => !s.bonus).reduce((n, s) => n + s.t, 0);
  const slot = (job.minutes ?? Infinity) * 60 - 5;
  return [
    ...[...plan.flow, ...plan.slides.flatMap((s) => s.pages)].filter((r) => !lookup(job, r)).map((r) => `The page ${r.source} ${r.page} does not exist. Name a course file's id and a page of it, "case" page 1, or a web page's address as given, page 1.`),
    ...ids.filter((id, i) => ids.indexOf(id) !== i || RESERVED.includes(id)).map((id) => `The slide id ${id} repeats or is reserved (${RESERVED.join(', ')}). Give each slide its own id.`),
    ...plan.slides.filter((s) => !s.bonus && s.sec >= plan.sections.length).map((s) => `Slide ${s.id} is in section ${s.sec}, but there are ${plan.sections.length} sections, counted from 0.`),
    ...(talk + BUILT_T > slot ? [`The talk slides take ${talk} s and the Sources and References slides ${BUILT_T} s more, over the ${slot} s the slot allows. Shorten t.`] : []),
  ];
}

const PAGES =
  'A page is {source, page}: a course file by its id and PDF page counted from 1; the case is source "case", page 1; a web page that was opened is its address exactly as given, page 1. Past exam recall files (named like AC80) show what gets tested but are never evidence for a medical claim: cite a lecture or lab page, the case or a web page for every claim.';

const PLAN = `You plan a graded, interactive case presentation for a medical student, from the case, the course files and any opened web pages. Use only those. Never add a medical fact.
${PAGES}
The Sources and References slides are made by code, so plan only the talk, in this shape: a tap slide (the case verbatim with tappable findings); one or two poll slides (questions about the case: cause, source); the mechanism flowchart built box by box (flowtap and flowpoll slides, each asking one question and revealing the next boxes); a trace slide, always (tap a finding and its path through the flowchart lights up); a lab-link poll; a take-home concept slide of three lines.
After the talk come bonus slides (bonus true): other useful questions, concept cards and a recall slide that rebuilds the whole flowchart.
One idea per slide; a question quick to read aloud. Give each talk slide t seconds so that the talk and the 35 s of the Sources and References slides fit the slot minus 5 s. A slide has an id (letters, digits, hyphens), a tag (a short English label) and an idea (what it asks or teaches, one line).
sections: three to six short names for the talk; a slide's sec counts them from 0. flow: the pages the mechanism flowchart comes from. A slide's pages: the pages it may cite, at most four.`;

const FLOW = `You write the mechanism flowchart of a case presentation, from the pages given only. Accuracy outranks coverage: each arrow must state a cause leading to an effect that the pages state.
- nodes: a name of letters, digits and hyphens for each box, with t (the box text, English), col (grid columns of six, like "2 / 6"), and optionally sub (a second line), hot (the box the chart turns on) and chip (a box the arrows reach as a chip).
- rows: the box names of each row, top to bottom. edges: [from, to] pairs. order: every placed box, in the order the recall slide reveals them.
- cites: the pages the chart comes from, only those given.
${PAGES}`;

const SLIDE = `You write one slide of a case presentation, from the pages given only. Accuracy outranks coverage: use only what the pages say. Add no exam fact, no mnemonic and no outside note.
- Questions and options are in English, exam style. Explanations (why) are in Thai with English medical terms: short, with → for chains and <b>the key term</b>. A SAY line is English, one or two sentences to say while the slide is up.
- A tap slide's text is the case verbatim, with [[phrase]] around each tappable phrase and [[+phrase]] around each correct finding. The distractors are age, history, timing and test results.
- A flowtap or flowpoll slide names the flowchart's boxes exactly as given: known are the boxes already shown, reveals the ones it adds. A trace slide's paths use the box names too.
- Text may carry <b> <i> <sub> <sup> <code> and {{a blank to reveal}}; no other tags. Never write a web address: cite a web page in cites.
- Use no images: no figure, after or lecture fields, and no two block. Never write a name, a student ID, a hospital number or any personal detail.
- cites: the pages the slide's statements come from, only those given.
${PAGES}`;

const partsOf = (pages: Evidence[]): Part[] =>
  pages.flatMap((p): Part[] => [
    { type: 'text', text: `--- ${p.label} ---\n${p.text.trim() || '(no text layer)'}` },
    ...(p.image ? [{ type: 'image' as const, data: p.image, mediaType: 'image/jpeg' as const }] : []),
  ]);

const brief = (job: CaseJob): Part => ({
  type: 'text',
  text: `COURSE AND ACTIVITY: ${job.course}${job.minutes ? `\nTIME PER PERSON: ${job.minutes} minutes` : ''}${job.rules ? `\nCOURSE RULES:\n${job.rules}` : ''}${job.questions ? `\nASSIGNED QUESTIONS:\n${job.questions}` : ''}\n\nTHE CASE, verbatim (source "case", page 1):\n${job.text}`,
});

/** Asks until the answer breaks no rule, at most three times, sending the broken rules back each time. What still breaks comes back as `problems`. */
async function repaired<T>(
  gateway: Gateway,
  request: Omit<GenerateRequest<T>, 'content'> & { base: Part[]; ask: string },
  check: (data: T) => Problem[],
): Promise<{ data: T; problems: Problem[]; answers: Answer<T>[] }> {
  const answers: Answer<T>[] = [];
  let problems: Problem[] = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    const last = answers.at(-1)?.data;
    const repair = last === undefined ? request.ask : `${request.ask}\n\nYour last answer broke these rules:\n- ${problems.map((p) => p.message).join('\n- ')}\n\nYour last answer:\n${JSON.stringify(last)}\n\nReturn the whole corrected answer.`;
    answers.push(await gateway.generate({ ...request, content: [...request.base, { type: 'text', text: repair }] }));
    problems = check(answers.at(-1)!.data);
    if (!problems.length) break;
  }
  return { data: answers.at(-1)!.data, problems, answers };
}

/** Step 0: the planner reads the case, every course file and the opened pages, and plans the talk. A plan that still breaks a rule stops the Stage. */
export async function planCase(gateway: Gateway, job: CaseJob, deps: Pick<CaseDeps, 'pdf' | 'image'>): Promise<{ plan: CasePlan; answers: Answer<CasePlan>[] }> {
  const base: Part[] = [brief(job)];
  for (const source of job.sources) {
    const pages = await Promise.all(source.pages.map(async (p) => ({ page: p.page, text: p.text, image: await deps.image(source.id, p.page, 'view') })));
    base.push({ type: 'text', text: `Course file ${source.id}: "${source.name}", ${source.pageCount} pages.` });
    base.push({ type: 'pdf', data: await deps.pdf(source.id), name: source.name, pages });
  }
  for (const page of job.opened) base.push({ type: 'text', text: `Web page ${page.url} (page 1), "${page.title}", opened by a tool. Its start:\n${page.text.slice(0, 1500)}` });
  const { data, problems, answers } = await repaired(gateway, { role: 'planner', task: 'case.plan', schema: CasePlan, system: PLAN, base, ask: 'Plan the case presentation.' }, (plan) => planProblems(job, plan).map(high));
  if (problems.length) throw new Error(`The plan still breaks these rules after two repairs:\n- ${problems.map((p) => p.message).join('\n- ')}`);
  return { plan: data, answers };
}

/** Step 1: the writer draws the mechanism flowchart from its pages. */
export async function writeFlow(gateway: Gateway, job: CaseJob, deps: Pick<CaseDeps, 'image'>) {
  const base = [brief(job), ...partsOf(await evidence(job, job.plan!.flow, deps.image))];
  const { data, problems, answers } = await repaired(gateway, { role: 'writer', task: 'case.flow', schema: WrittenFlow, system: FLOW, base, ask: 'Write the mechanism flowchart.' }, (w) => flowProblems(job, w));
  return { written: data, problems, answers };
}

/** Step 2: the writer writes planned slide `i` from its own pages and the flowchart. The plan decides the slide's id, section, time, tag and bonus; the writer, its content. */
export async function writeSlide(gateway: Gateway, job: CaseJob, i: number, deps: Pick<CaseDeps, 'image'>) {
  const plan = job.plan!;
  const p = plan.slides[i]!;
  const flow = job.flow!.flow;
  const outline = plan.slides.map((s) => `${s.id} (${s.kind}${s.bonus ? ', bonus' : ''}): ${s.idea}`).join('\n');
  const boxes = Object.entries(flow.nodes).map(([name, n]) => `${name}: ${n.t}`).join('; ');
  const base: Part[] = [
    brief(job),
    { type: 'text', text: `The slides of the talk:\n${outline}\n\nThe flowchart's boxes: ${boxes}.\nArrows: ${flow.edges.map((e) => e.join('→')).join(', ')}. Reveal order: ${flow.order.join(', ')}.` },
    ...partsOf(await evidence(job, p.pages, deps.image)),
  ];
  const schema = z.object({ slide: CaseSlide.options.find((o) => o.shape.kind.value === p.kind)!, cites: z.array(Ref) });
  const place = ({ slide, cites }: WrittenSlide): WrittenSlide => {
    const { bonus: _, ...rest } = slide;
    return { cites, slide: { ...rest, id: p.id, sec: sectionOf(job, p), t: p.t, tag: p.tag, ...(p.bonus ? { bonus: true } : {}) } as CaseSlide };
  };
  const ask = `Write slide ${p.id}, a ${p.kind} slide in section ${p.sec}, tagged "${p.tag}", ${p.t} seconds${p.bonus ? ', bonus' : ''}: ${p.idea}`;
  const { data, problems, answers } = await repaired(gateway, { role: 'writer', task: 'case.slide', schema, system: SLIDE, base, ask }, (w) => slideProblems(job, place(w)));
  return { written: place(data), problems, answers };
}
