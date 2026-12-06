import { type GenerateRequest, recordedGateway } from '@knowsis/ai';
import { CaseDoc, type CaseSlide } from '@knowsis/core';
import { renderCase } from '@knowsis/engines';
import { describe, expect, it } from 'vitest';
import { FIXTURE } from '../../../engines/src/case/case.fixture.ts';
import type { LectureSource } from '../handout/source.ts';
import { caseDoc as build } from './doc.ts';
import { type CaseDeps, type CaseJob, newCaseJob, runCase } from './job.ts';
import { type Ref, plain, type WrittenSlide } from './write.ts';

const ADDRESS = 'https://ploy.github.io/ali-case/';
const WEB = 'https://example.org/ali-review';
const slideOf = (id: string) => FIXTURE.slides.find((s) => s.id === id)! as CaseSlide & { why?: string[]; lecture?: { text: string[] } };
const CASE_TEXT = plain((slideOf('tap') as Extract<CaseSlide, { kind: 'tap' }>).text);
const file = (id: string, name: string, pages: string[]): LectureSource => ({ id, name, pageCount: pages.length, pages: pages.map((text, i) => ({ page: i + 1, text, landscape: true })) });
const why = (id: string) => plain(slideOf(id).why!.join(' '));
const phys = file('phys', 'Lab microcirculation.pdf', [why('f2'), why('l1')]);
const bio = file('bio', 'Cardiac Biochemistry.pdf', [`${why('f3')} ${plain(slideOf('f3').lecture!.text.join(' '))}`, why('f6')]);
const page = (source: string, n = 1): Ref => ({ source, page: n });
const web = { url: WEB, title: 'Acute limb ischemia: an update', text: 'Absent pulse follows arterial occlusion; the limb turns pale and cold.' };

// The planner's plan: the fixture's slides (without the Sources and References slides, which code builds), each with the pages it may cite.
const PAGES: Record<string, Ref[]> = {
  tap: [page('case')], q2: [page('case')], f2: [page('phys')], f3: [page('bio')], f5: [page('bio')], f6: [page('bio', 2)],
  f7: [page('phys'), page('bio')], l1: [page('phys', 2)], end: [page('phys'), page('bio')], qekg: [page('bio', 2)], recall: [page('phys')],
};
const BONUS = ['qekg', 'recall'];
const plan = {
  title: FIXTURE.title,
  lede: FIXTURE.lede,
  cover: FIXTURE.cover,
  sections: FIXTURE.sections.slice(1, 6).map((s) => s.name),
  flow: [page('phys')],
  slides: Object.keys(PAGES).map((id) => {
    const s = slideOf(id);
    return { id, kind: s.kind, sec: Math.max(0, s.sec - 1), t: s.t ?? 0, tag: s.tag, idea: `The ${s.kind} slide ${id}.`, pages: PAGES[id]!, ...(BONUS.includes(id) ? { bonus: true } : {}) };
  }),
};
/** The fixture's slide with its images taken out, written as the writer would return it. */
const written = (id: string): WrittenSlide => {
  const { figure, after, lecture, layout, ...rest } = slideOf(id) as Record<string, unknown>;
  return { slide: rest as CaseSlide, cites: PAGES[id]! };
};
const textOf = (request: GenerateRequest<unknown>) => request.content.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('\n');

type Edit = (w: WrittenSlide) => WrittenSlide;
const gatewayWith = (edits: Record<string, Edit> = {}, opened: unknown[] = [], planReplies: unknown[] = [plan]) =>
  recordedGateway({
    'case.web': [opened],
    'case.plan': planReplies,
    'case.flow': [{ flow: FIXTURE.flow, cites: [page('phys')] }],
    'case.slide': (request) => {
      const id = /Write slide ([\w-]+),/.exec(textOf(request))![1]!;
      return (edits[id] ?? ((w) => w))(written(id));
    },
  });
const deps = (gateway: CaseDeps['gateway']): CaseDeps => ({ gateway, pdf: async () => new Uint8Array([1]), image: async () => new Uint8Array([2]), save: async () => {} });
const start = (extra: { minutes?: number } = {}) => newCaseJob('c-1', [phys, bio], { course: FIXTURE.course, text: CASE_TEXT, ...extra });
const run = (gateway: CaseDeps['gateway'], job: CaseJob = start()) => runCase(job, deps(gateway));
const caseDoc = (job: CaseJob) => build(job, ADDRESS);
const issued = (job: CaseJob) => job.issues.map((i) => `${i.severity} ${i.slide}`);

describe('case Pipeline', () => {
  it('writes case data that parses and renders through the case Engine, with Sources and References slides built from what the slides cite', async () => {
    const job = await run(gatewayWith({}, [web]));
    expect(job.done).toEqual(['web', 'plan', 'flow', 'slides']);
    expect(job.issues).toEqual([]);
    const doc = CaseDoc.parse(caseDoc(job));
    expect(doc.slides.map((s) => s.id)).toEqual(['sources', 'tap', 'q2', 'f2', 'f3', 'f5', 'f6', 'f7', 'l1', 'end', 'refs', 'qekg', 'recall']);
    expect(doc.sections.map((s) => s.k)).toEqual(['A', 'B', 'C', 'D', 'E', 'F', 'G', '+']);
    expect(doc.slides.at(-1)).toMatchObject({ bonus: true, sec: 7 });
    const sources = JSON.stringify(doc.slides[0]);
    expect(sources).toContain('Lab microcirculation.pdf');
    expect(sources).not.toContain(WEB);
    for (const view of ['student', 'tutor'] as const) expect(renderCase(doc, view)).toContain('Cardiac Biochemistry.pdf');
  });

  it('holds a cited web page to the record of pages a tool opened, and lists only those on the Sources and References slides', async () => {
    const gateway = gatewayWith({ q2: (w) => ({ ...w, cites: [page(WEB)] }) }, [web], [{ ...plan, slides: plan.slides.map((s) => (s.id === 'q2' ? { ...s, pages: [page(WEB)] } : s)) }]);
    const job = await run(gateway);
    expect(gateway.browsed).toHaveLength(1);
    expect(job.opened).toEqual([web]);
    expect(job.issues).toEqual([]);
    const doc = CaseDoc.parse(caseDoc(job));
    expect(JSON.stringify(doc.slides[0])).toContain(`<a>${WEB}</a>`);
    expect(JSON.stringify(doc.slides.find((s) => s.id === 'refs'))).toContain(`<a>${WEB}</a>`);
    expect(textOf(gateway.calls.find((c) => /Write slide q2,/.test(textOf(c)))!)).toContain(`--- Web page ${WEB} ---`);
  });

  it('refuses a citation to an address no tool opened, and an address typed into a slide', async () => {
    const typed = 'https://typed-by-the-model.example/page';
    const gateway = gatewayWith({ q2: (w) => ({ ...w, cites: [page(typed)] }), f6: (w) => ({ ...w, slide: { ...w.slide, say: `See ${typed}.` } as CaseSlide }) }, [web]);
    const job = await run(gateway);
    expect(job.opened.map((o) => o.url)).toEqual([WEB]);
    expect(issued(job)).toEqual(['high q2', 'high f6']);
    expect(job.issues[0]!.message).toContain(`cites ${typed} page 1, which is no page of a course file, of the case or of a web page a tool opened`);
    expect(job.issues[1]!.message).toContain(`writes the address ${typed}, which no tool opened`);
    const doc = caseDoc(job);
    expect(JSON.stringify([doc.slides[0], doc.slides.find((s) => s.id === 'refs')])).not.toContain(typed);
  });

  it('cites course files only when the gateway offers no web tools', async () => {
    const { generate } = gatewayWith();
    const job = await run({ generate });
    expect(job.opened).toEqual([]);
    expect(job.issues).toEqual([]);
    expect(JSON.stringify(caseDoc(job).slides[0])).not.toContain('http');
  });

  it('sends a slide back when it cites nothing, a page past a file’s end or a page it was not given, and keeps what still breaks as an issue', async () => {
    const gateway = gatewayWith({ f2: (w) => ({ ...w, cites: [] }), f3: (w) => ({ ...w, cites: [page('bio', 9)] }), f5: (w) => ({ ...w, cites: [page('phys')] }) });
    const job = await run(gateway);
    expect(issued(job)).toEqual(['high f2', 'high f3', 'high f5']);
    expect(job.issues[0]!.message).toContain('It cites no page');
    expect(job.issues[1]!.message).toContain('which is no page of a course file');
    expect(job.issues[2]!.message).toContain('which was not among the pages given for it');
    // A slide is written three times at most: the first answer and two repairs.
    expect(gateway.calls.filter((c) => /Write slide f2,/.test(textOf(c)))).toHaveLength(3);
    expect(textOf(gateway.calls.filter((c) => /Write slide f2,/.test(textOf(c)))[1]!)).toContain('It cites no page');
  });

  it('keeps a presenter’s name and student ID out of the case data, and refuses any ID the model writes', async () => {
    const given = newCaseJob('c-2', [phys, bio], { course: 'CVS I', text: CASE_TEXT, presenter: { name: 'Somchai Jaidee', id: '6430012021', group: '7' } } as never);
    expect(JSON.stringify(given)).not.toMatch(/Somchai|6430012021/);
    const job = await run(gatewayWith(), given);
    const html = renderCase(CaseDoc.parse(caseDoc(job)), 'student');
    expect(html).toContain("window.ALI_PRESENTER = { name: '', id: '', group: '' };");
    expect(html).not.toMatch(/Somchai|6430012021/);
    const leaky = await run(gatewayWith({ f2: (w) => ({ ...w, slide: { ...w.slide, say: 'Presented by 6430012021.' } as CaseSlide }) }));
    expect(leaky.issues).toEqual([{ slide: 'f2', severity: 'high', message: expect.stringContaining('looks like a personal detail') }]);
  });

  it('sends a plan or a slide back with the rules it broke, and takes the tap slide only if it is the case verbatim', async () => {
    const badPlan = { ...plan, slides: plan.slides.map((s) => (s.id === 'tap' ? { ...s, pages: [page('phys', 9)] } : s)) };
    const gateway = gatewayWith({ tap: (w) => ({ ...w, slide: { ...(w.slide as Extract<CaseSlide, { kind: 'tap' }>), text: 'A man has a [[+cold leg]].' } }) }, [], [badPlan, plan]);
    const job = await run(gateway);
    const [first, second] = gateway.calls.filter((c) => c.task === 'case.plan');
    expect(textOf(first!)).not.toContain('does not exist');
    expect(textOf(second!)).toContain('The page phys 9 does not exist');
    expect(job.issues).toEqual([{ slide: 'tap', severity: 'medium', message: expect.stringContaining('not the case verbatim') }]);
  });

  it('stops on a talk longer than the slot, and refuses a course file called "case"', async () => {
    await expect(run(gatewayWith({}, [], [plan, plan, plan]), start({ minutes: 1 }))).rejects.toThrow(/over the 55 s the slot allows/);
    expect(() => newCaseJob('c-3', [file('case', 'x.pdf', ['x'])], { course: 'x', text: 'x' })).toThrow(/cannot be called "case"/);
  });

  it('resumes from the saved Job without writing a finished slide again', async () => {
    const first = await run(gatewayWith());
    const stopped: CaseJob = { ...first, done: ['web', 'plan', 'flow'], slides: first.slides.map((s, i) => (i < 5 ? s : null)) };
    const resumed = gatewayWith();
    expect((await run(resumed, stopped)).slides).toEqual(first.slides);
    expect(resumed.calls.filter((c) => c.task === 'case.slide')).toHaveLength(6);
    expect(resumed.calls.some((c) => c.task === 'case.plan' || c.task === 'case.flow')).toBe(false);
  });
});
