import { CaseDoc, type CaseSlide, type Locator } from '@knowsis/core';
import type { CaseDeps, CaseJob } from './job.ts';
import type { Ref } from './write.ts';

/** Ids the Engine and the code-built slides use; a planned slide may not take one. */
export const RESERVED = ['start', 'sources', 'refs', 'flow'];
/** The seconds the code-built Sources (30) and References (5) slides take of the talk. */
export const BUILT_T = 35;
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** The page a Ref names: a PDF page of a course file, the case ("case", page 1) or a web page a tool opened (its address, page 1); undefined for any other. */
export function lookup(job: CaseJob, ref: Ref): { label: string; text: string; locator: Locator } | undefined {
  if (ref.source === 'case') return ref.page === 1 ? { label: 'The case', text: job.text, locator: { kind: 'slide', sourceId: 'case', slide: '1' } } : undefined;
  const web = job.opened.find((o) => o.url === ref.source);
  if (web) return ref.page === 1 ? { label: `Web page ${web.url}`, text: web.text, locator: { kind: 'slide', sourceId: web.url, slide: '1' } } : undefined;
  const file = job.sources.find((s) => s.id === ref.source);
  if (!file || ref.page > file.pageCount) return undefined;
  return { label: `${file.name}, PDF page ${ref.page}`, text: file.pages[ref.page - 1]?.text ?? '', locator: { kind: 'page', sourceId: file.id, page: ref.page } };
}

export const validRefs = (job: CaseJob, refs: Ref[]) => refs.filter((r, i) => lookup(job, r) && refs.findIndex((o) => o.source === r.source && o.page === r.page) === i);

/** A page as a model reads it: labelled text, and the page image for a course file. */
export interface Evidence { page: number; label: string; text: string; image?: Uint8Array }
export async function evidence(job: CaseJob, refs: Ref[], image: CaseDeps['image']): Promise<Evidence[]> {
  const pages: Evidence[] = [];
  for (const ref of validRefs(job, refs)) {
    const at = lookup(job, ref)!;
    pages.push({ page: ref.page, label: at.label, text: at.text, ...(at.locator.kind === 'page' ? { image: await image(ref.source, ref.page, 'view') } : {}) });
  }
  return pages;
}

/** Everything of the document but its slides. The Sources and References sections wrap the planner's, and More practice follows when a slide is bonus. */
export function frame(job: CaseJob, address: string) {
  const plan = job.plan!;
  const bonus = plan.slides.some((s) => s.bonus);
  const names = ['Sources', ...plan.sections, 'References', ...(bonus ? ['More practice'] : [])];
  return {
    key: `case-${job.id}`.replace(/[^a-z0-9-]/gi, '-'),
    title: plan.title,
    course: job.course,
    lede: plan.lede,
    address,
    cover: plan.cover,
    sections: names.map((name, i) => ({ k: bonus && i === names.length - 1 ? '+' : LETTERS[i]!, name })),
    flow: job.flow?.flow ?? { nodes: {}, rows: [], edges: [], order: [] },
  };
}

/** A planned slide's section in the document: bonus slides sit in More practice, the others after the Sources section. */
export const sectionOf = (job: CaseJob, slide: { sec: number; bonus?: boolean | undefined }) => (slide.bonus ? job.plan!.sections.length + 2 : slide.sec + 1);

/** What the Engine's schema rejects in a flowchart or in slides, as sentences the writer can act on. */
export function docIssues(job: CaseJob, patch: { flow: CaseDoc['flow'] } | { slides: CaseSlide[] }): string[] {
  const probe: CaseSlide = { id: 'probe', kind: 'recall', sec: 0, t: 0, tag: 'probe', say: 'probe', title: 'probe' };
  const result = CaseDoc.safeParse({ ...frame(job, 'https://example.invalid/'), slides: [probe], ...patch });
  const root = 'flow' in patch ? 'flow' : 'slides';
  return result.success ? [] : result.error.issues.filter((i) => i.path[0] === root).map((i) => `${i.path.slice(root === 'slides' ? 2 : 0).join('.') || root}: ${i.message}`);
}

/** The Sources and References slides, built from the pages the slides cite, so they name only course files and pages a tool opened. */
function builtSlides(job: CaseJob): [CaseSlide, CaseSlide] {
  const cited = validRefs(job, [...(job.flow?.cites ?? []), ...job.slides.flatMap((s) => s?.cites ?? [])]).filter((r) => r.source !== 'case');
  const sources = [...new Set(cited.map((r) => r.source))];
  const isFile = (source: string) => job.sources.some((s) => s.id === source);
  const name = (source: string) => job.sources.find((s) => s.id === source)?.name ?? job.opened.find((o) => o.url === source)?.title ?? source;
  const pages = (source: string) => cited.filter((r) => r.source === source).map((r) => r.page).sort((a, b) => a - b).join(', ');
  const model = job.log.find((e) => e.stage === 'slides')?.model?.split(':')[1] ?? 'AI';
  return [
    {
      id: 'sources',
      kind: 'concept',
      sec: 0,
      t: 30,
      tag: 'Sources and search',
      say: 'Say where the information came from before the case: the course files and any web pages listed here.',
      title: 'แหล่งข้อมูลและวิธีสืบค้น',
      body: [
        { block: 'table', size: 'method', head: ['แหล่งข้อมูล', 'หน้าที่ใช้หรือที่อยู่'], rows: [['เคสที่ได้รับ', 'ข้อความเคสทั้งหมด'], ...sources.map((s) => [name(s), isFile(s) ? `หน้า ${pages(s)}` : `<a>${new URL(s).href}</a>`])] },
        { block: 'note', text: `ใช้ AI (${model}) ช่วยร่างสไลด์ แล้วตรวจแต่ละข้อความกับหน้าที่อ้างอิง` },
      ],
    },
    {
      id: 'refs',
      kind: 'end',
      sec: job.plan!.sections.length + 1,
      t: 5,
      tag: 'References',
      say: 'Sources are listed here. More practice stays on their phones.',
      title: 'References',
      body: [{ block: 'list', style: 'refs', items: sources.map((s) => (isFile(s) ? `${name(s)} [Course file].` : `${name(s)}. <a>${new URL(s).href}</a>`)).sort() }],
    },
  ];
}

/** The case Engine's document for a Job: the Sources slide, the written talk, the References slide, then the bonus slides. `address` is where the site will be published. */
export function caseDoc(job: CaseJob, address: string): CaseDoc {
  const written = job.slides.flatMap((s) => (s ? [s.slide] : []));
  const [sources, refs] = builtSlides(job);
  return { ...frame(job, address), slides: [sources, ...written.filter((s) => !s.bonus), refs, ...written.filter((s) => s.bonus)] };
}
