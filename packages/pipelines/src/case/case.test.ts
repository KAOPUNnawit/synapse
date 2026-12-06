import { type GenerateRequest, recordedGateway } from '@knowsis/ai';
import { CaseDoc, type CaseSlide, checkPublishGate, type Review } from '@knowsis/core';
import { renderCase } from '@knowsis/engines';
import { factcheckReport } from '@knowsis/factcheck';
import { describe, expect, it } from 'vitest';
import { FIXTURE } from '../../../engines/src/case/case.fixture.ts';
import type { LectureSource } from '../handout/source.ts';
import { caseDoc as build } from './doc.ts';
import { applyCaseReview, caseClaims } from './factcheck.ts';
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
    'factcheck.evidence': (request) => {
      const ids = [...textOf(request).matchAll(/^- claim ([^\s:]+)/gm)].map((m) => m[1]!);
      return { verdicts: ids.map((claim) => ({ claim, verdict: 'supported', rationale: 'The page says so.', quote: null, fix: null })) };
    },
  });
const deps = (gateway: CaseDeps['gateway']): CaseDeps => ({ gateway, pdf: async () => new Uint8Array([1]), image: async () => new Uint8Array([2]), save: async () => {} });
const start = (extra: { minutes?: number } = {}) => newCaseJob('c-1', [phys, bio], { course: FIXTURE.course, text: CASE_TEXT, ...extra });
const run = (gateway: CaseDeps['gateway'], job: CaseJob = start()) => runCase(job, deps(gateway));
const caseDoc = (job: CaseJob) => build(job, ADDRESS);
const flagged = (job: CaseJob) => job.flags.map((f) => `${f.severity} ${f.origin} ${f.id}`);

describe('case Pipeline', () => {
  it('writes case data that parses and renders through the case Engine, turns every studied line into a cited Claim and opens the publish gate', async () => {
    const job = await run(gatewayWith({}, [web]));
    expect(job.done).toEqual(['web', 'plan', 'flow', 'slides', 'factcheck']);
    const claims = caseClaims(job);
    expect(claims.every((c) => c.claim.citations.length > 0)).toBe(true);
    for (const prefix of ['flow.e0', 'tap.finding.0', 'q2.o.', 'f2.chips.', 'f3.why.0', 'f7.traces.0.line', 'end.body.0.items.0']) {
      expect(claims.some((c) => c.claim.id.startsWith(prefix))).toBe(true);
    }
    const doc = CaseDoc.parse(caseDoc(job));
    expect(doc.slides.map((s) => s.id)).toEqual(['sources', 'tap', 'q2', 'f2', 'f3', 'f5', 'f6', 'f7', 'l1', 'end', 'refs', 'qekg', 'recall']);
    expect(doc.sections.map((s) => s.k)).toEqual(['A', 'B', 'C', 'D', 'E', 'F', 'G', '+']);
    expect(doc.slides.at(-1)).toMatchObject({ bonus: true, sec: 7 });
    const sources = JSON.stringify(doc.slides[0]);
    expect(sources).toContain('Lab microcirculation.pdf');
    expect(sources).not.toContain(WEB);
    for (const view of ['student', 'tutor'] as const) expect(renderCase(doc, view)).toContain('Cardiac Biochemistry.pdf');
    expect(checkPublishGate(job.flags, job.reviews).ok).toBe(true);
    expect(factcheckReport(job.verdicts, job.flags, job.reviews)).toMatchObject({ checked: claims.length, supported: claims.length, flags: 0, openHigh: 0 });
  });

  it('holds a cited web page to the record of pages a tool opened, and lists only those on the Sources and References slides', async () => {
    const gateway = gatewayWith({ q2: (w) => ({ ...w, cites: [page(WEB)] }) }, [web], [{ ...plan, slides: plan.slides.map((s) => (s.id === 'q2' ? { ...s, pages: [page(WEB)] } : s)) }]);
    const job = await run(gateway);
    expect(gateway.browsed).toHaveLength(1);
    expect(job.flags).toEqual([]);
    expect(caseClaims(job).find((c) => c.group === 'q2')!.claim.citations).toEqual([{ locator: { kind: 'slide', sourceId: WEB, slide: '1' } }]);
    const doc = CaseDoc.parse(caseDoc(job));
    expect(JSON.stringify(doc.slides[0])).toContain(`<a>${WEB}</a>`);
    expect(JSON.stringify(doc.slides.find((s) => s.id === 'refs'))).toContain(`<a>${WEB}</a>`);
    const asked = gateway.calls.filter((c) => c.task === 'factcheck.evidence').map(textOf).find((t) => t.includes('claim q2.'));
    expect(asked).toContain(`Evidence: Web page ${WEB}`);
  });

  it('flags a citation to an address no tool opened, or an address typed into a slide, and checks nothing against it', async () => {
    const typed = 'https://typed-by-the-model.example/page';
    const gateway = gatewayWith({ q2: (w) => ({ ...w, cites: [page(typed)] }), f6: (w) => ({ ...w, slide: { ...w.slide, say: `See ${typed}.` } as CaseSlide }) }, [web]);
    const job = await run(gateway);
    expect(job.opened.map((o) => o.url)).toEqual([WEB]);
    const text = gateway.calls.filter((c) => c.task === 'factcheck.evidence').map(textOf).join('\n');
    expect(text).not.toContain(`Web page ${typed}`);
    expect(text).not.toContain('claim q2.');
    expect(flagged(job)).toEqual(['high rule flag-rule-q2-1', 'high rule flag-rule-f6-2']);
    expect(job.flags[0]!.message).toContain(`cites ${typed} page 1, which is no page of a course file, of the case or of a web page a tool opened`);
    expect(job.flags[1]!.message).toContain(`writes the address ${typed}, which no tool opened`);
    expect(checkPublishGate(job.flags, job.reviews).ok).toBe(false);
    expect(JSON.stringify([caseDoc(job).slides[0], caseDoc(job).slides.find((s) => s.id === 'refs')])).not.toContain(typed);
  });

  it('cites course files only when the gateway offers no web tools', async () => {
    const { generate } = gatewayWith();
    const job = await run({ generate });
    expect(job.opened).toEqual([]);
    expect(job.flags).toEqual([]);
    expect(JSON.stringify(caseDoc(job).slides[0])).not.toContain('http');
  });

  it('flags a slide that cites nothing, a page past a file’s end or a page it was not given, and checks only claims citing a real page', async () => {
    const gateway = gatewayWith({ f2: (w) => ({ ...w, cites: [] }), f3: (w) => ({ ...w, cites: [page('bio', 9)] }), f5: (w) => ({ ...w, cites: [page('phys')] }) });
    const job = await run(gateway);
    expect(flagged(job)).toEqual(['high rule flag-rule-f2-1', 'high rule flag-rule-f3-2', 'high rule flag-rule-f5-3']);
    expect(job.flags[0]!.message).toContain('It cites no page');
    expect(job.flags[1]!.message).toContain('which is no page of a course file');
    expect(job.flags[2]!.message).toContain('which was not among the pages given for it');
    const sent = gateway.calls.filter((c) => c.task === 'factcheck.evidence').map(textOf).join('\n');
    for (const id of ['f2', 'f3']) expect(sent).not.toContain(`claim ${id}.`);
    expect(sent).toContain('claim f5.why.0');
    expect(sent).toContain('claim f6.why.0');
    // A slide is written three times at most: the first answer and two repairs.
    expect(gateway.calls.filter((c) => /Write slide f2,/.test(textOf(c)))).toHaveLength(3);
  });

  it('sends the verifier only a slide’s claims and the pages that slide cites, labelled by file', async () => {
    const gateway = gatewayWith();
    await run(gateway);
    const [request] = gateway.calls.filter((c) => c.task === 'factcheck.evidence' && textOf(c).includes('claim f7.'));
    const sent = JSON.stringify(request!.content);
    expect(request!.role).toBe('verifier');
    expect(request!.system).not.toMatch(/You write one slide|You plan/);
    expect(sent).toContain('Evidence: Lab microcirculation.pdf, PDF page 1');
    expect(sent).toContain('Evidence: Cardiac Biochemistry.pdf, PDF page 1');
    expect(sent).not.toContain('Evidence: Cardiac Biochemistry.pdf, PDF page 2');
    expect(sent).not.toContain('The case:');
    expect(sent).not.toContain('claim f6.');
    expect(sent).not.toMatch(/The trace slide f7|COURSE AND ACTIVITY/);
    expect(request!.content.filter((p) => p.type === 'image')).toHaveLength(2);
  });

  it('turns a contradicted line into a Flag whose approved fix writes back, keeps an answer fix in the message, and opens the publish gate once reviewed', async () => {
    const base = await run(gatewayWith());
    const bad = (claim: string, fix: string) => ({ claim, verdict: 'contradicted', rationale: 'The page says the opposite.', quote: null, fix });
    const checking = recordedGateway({
      'factcheck.evidence': (request) => ({
        verdicts: [...textOf(request).matchAll(/^- claim ([^\s:]+)/gm)].map((m) =>
          m[1] === 'f6.why.1' ? bad('f6.why.1', 'Paralysis comes from nerve damage and muscle damage (question "x")')
          : m[1] === 'f6.o.3' ? bad('f6.o.3', 'Another option')
          : { claim: m[1]!, verdict: 'supported', rationale: 'ok', quote: null, fix: null },
        ),
      }),
    });
    const job = await runCase({ ...base, done: ['web', 'plan', 'flow', 'slides'], verdicts: [] }, deps(checking));
    expect(flagged(job)).toEqual(['high verifier flag-f6.why.1', 'high verifier flag-f6.o.3']);
    expect(job.flags[1]!.suggestion).toBeUndefined();
    expect(job.flags[1]!.message).toContain('Suggested wording: Another option');
    expect(checkPublishGate(job.flags, job.reviews).ok).toBe(false);
    const review: Review = { flagId: 'flag-f6.why.1', decision: 'approve', reviewer: 'Presenter', at: '2026-12-06T10:00:00.000Z' };
    const one = applyCaseReview(job, review);
    const slide = one.slides.find((s) => s?.slide.id === 'f6')!.slide as Extract<CaseSlide, { kind: 'flowpoll' }>;
    expect(slide.why[1]).toBe('Paralysis comes from nerve damage and muscle damage');
    expect(slide.why[0]).toBe(slideOf('f6').why![0]);
    expect(checkPublishGate(one.flags, one.reviews).ok).toBe(false);
    const two = applyCaseReview(one, { ...review, flagId: 'flag-f6.o.3' });
    expect(two.slides).toEqual(one.slides);
    expect(checkPublishGate(two.flags, two.reviews).ok).toBe(true);
  });

  it('keeps a presenter’s name and student ID out of the case data, and flags any ID the model writes', async () => {
    const given = newCaseJob('c-2', [phys, bio], { course: 'CVS I', text: CASE_TEXT, presenter: { name: 'Somchai Jaidee', id: '6430012021', group: '7' } } as never);
    expect(JSON.stringify(given)).not.toMatch(/Somchai|6430012021/);
    const job = await run(gatewayWith(), given);
    const html = renderCase(CaseDoc.parse(caseDoc(job)), 'student');
    expect(html).toContain("window.ALI_PRESENTER = { name: '', id: '', group: '' };");
    expect(html).not.toMatch(/Somchai|6430012021/);
    const leaky = await run(gatewayWith({ f2: (w) => ({ ...w, slide: { ...w.slide, say: 'Presented by 6430012021.' } as CaseSlide }) }));
    expect(flagged(leaky)).toEqual(['high rule flag-rule-f2-1']);
    expect(leaky.flags[0]!.message).toContain('looks like a personal detail');
    expect(checkPublishGate(leaky.flags, leaky.reviews).ok).toBe(false);
  });

  it('sends a plan or a slide back with the rules it broke, and takes the tap slide only if it is the case verbatim', async () => {
    const badPlan = { ...plan, slides: plan.slides.map((s) => (s.id === 'tap' ? { ...s, pages: [page('phys', 9)] } : s)) };
    const gateway = gatewayWith({ tap: (w) => ({ ...w, slide: { ...(w.slide as Extract<CaseSlide, { kind: 'tap' }>), text: 'A man has a [[+cold leg]].' } }) }, [], [badPlan, plan]);
    const job = await run(gateway);
    const [first, second] = gateway.calls.filter((c) => c.task === 'case.plan');
    expect(textOf(first!)).not.toContain('does not exist');
    expect(textOf(second!)).toContain('The page phys 9 does not exist');
    expect(flagged(job)).toEqual(['medium rule flag-rule-tap-1']);
    expect(job.flags[0]!.message).toContain('not the case verbatim');
  });

  it('stops on a talk longer than the slot, and refuses a course file called "case"', async () => {
    await expect(run(gatewayWith({}, [], [plan, plan, plan]), start({ minutes: 1 }))).rejects.toThrow(/over the 55 s the slot allows/);
    expect(() => newCaseJob('c-3', [file('case', 'x.pdf', ['x'])], { course: 'x', text: 'x' })).toThrow(/cannot be called "case"/);
  });

  it('resumes from the saved Job without writing a finished slide or re-checking settled Verdicts', async () => {
    const first = await run(gatewayWith());
    const stopped: CaseJob = { ...first, done: ['web', 'plan', 'flow'], slides: first.slides.map((s, i) => (i < 5 ? s : null)), verdicts: [] };
    const resumed = gatewayWith();
    const done = await run(resumed, stopped);
    expect(done.slides).toEqual(first.slides);
    expect(done.flags).toEqual(first.flags);
    expect(resumed.calls.filter((c) => c.task === 'case.slide')).toHaveLength(6);
    expect(resumed.calls.some((c) => c.task === 'case.plan' || c.task === 'case.flow')).toBe(false);
    // Retrying factcheck sends only claims whose Verdict was missing or a stand-in.
    const partial: CaseJob = { ...first, done: ['web', 'plan', 'flow', 'slides'], verdicts: first.verdicts.filter((v) => !v.claimId.startsWith('q2.')) };
    const retry = gatewayWith();
    await run(retry, partial);
    expect(retry.calls.filter((c) => c.task === 'factcheck.evidence')).toHaveLength(1);
    expect(textOf(retry.calls[0]!)).toContain('claim q2.');
  });
});
