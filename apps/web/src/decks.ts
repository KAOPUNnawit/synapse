import { type DeckPdfKind, deckPdfFile, renderDeck, renderDeckPdf } from '@knowsis/engines';
import { type DeckJob, deckDoc, deckImagePath } from '@knowsis/pipelines';
import { fileBytes, fileUrl } from './jobs.ts';
import type { SiteFile } from './publish.ts';

/** Each slide a deck's cards show, once per `(sourceId, page)` in deck order. */
function figurePages(job: DeckJob): Array<{ sourceId: string; page: number }> {
  const seen = new Set<string>();
  const out: Array<{ sourceId: string; page: number }> = [];
  for (const [i, section] of (job.plan?.sections ?? []).entries()) {
    for (const figure of (job.cards[i] ?? []).flatMap((c) => c.figures)) {
      const key = `${section.source}:${figure.page}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ sourceId: section.source, page: figure.page });
    }
  }
  return out;
}

/** The deck's data with its slides as this browser's stored page images. */
async function deckData(job: DeckJob) {
  const urls = new Map<string, string>();
  for (const { sourceId, page } of figurePages(job)) {
    const url = await fileUrl(`full:${job.id}:${sourceId}:${page}`);
    if (url) urls.set(`${sourceId}:${page}`, url);
  }
  return deckDoc(job, (s, p) => urls.get(`${s}:${p}`) ?? deckImagePath(s, p));
}

/** A deck as a page address to open or frame; its slides are this browser's stored page images. */
export async function deckUrl(job: DeckJob, view: 'student' | 'tutor'): Promise<string> {
  return URL.createObjectURL(new Blob([renderDeck(await deckData(job), view)], { type: 'text/html' }));
}

/** A printable PDF of the deck as page source for a frame; once published, the cover carries its QR blocks. */
export async function deckPdfHtml(job: DeckJob, kind: DeckPdfKind): Promise<string> {
  const doc = await deckData(job);
  if (!job.published) return renderDeckPdf(doc, kind);
  const base = job.published.url.endsWith('/') ? job.published.url : `${job.published.url}/`;
  const tutorPdf = deckPdfFile(job.course, 'tutor');
  const links = kind === 'ac'
    ? doc.links
    : [
        { href: new URL('tutor.html', base).href, caption: 'Scan to open the tutor deck', label: `${base.replace(/^https?:\/\//, '').replace(/\/$/, '')}/tutor.html` },
        { href: new URL(tutorPdf, base).href, caption: 'Scan to download Tutor PDF', label: tutorPdf, download: true },
      ];
  return renderDeckPdf(doc, kind, { links });
}

/** Checks a picked PDF's file name against what Chrome saved (`<course-topic>-ac-based-learning.pdf` or `-tutor.pdf`). */
export function checkDeckPdfName(fileName: string, course: string, kind: DeckPdfKind): string | undefined {
  const expected = deckPdfFile(course, kind);
  if (fileName.normalize('NFKC') === expected.normalize('NFKC')) return undefined;
  return `Expected ${expected}, got ${fileName}. Save it with the Print button first so Chrome gives it that name.`;
}

/** The default GitHub repository name for a deck: its previous repo when republishing, else an ASCII slug ending in `-peer-tutoring`. */
export function deckRepoName(job: DeckJob): string {
  if (job.published) return new URL(job.published.url).pathname.split('/')[1] || 'deck-peer-tutoring';
  const ascii = job.course.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
  return `${ascii || 'deck'}-peer-tutoring`;
}

/** The published deck site: student deck, tutor deck (plain path, as in the source repo), both PDFs and every slide image. */
export async function deckSiteFiles(
  job: DeckJob,
  pdfs: { ac: Uint8Array; tutor: Uint8Array },
  readImage: (sourceId: string, page: number) => Promise<Uint8Array> = (s, p) => fileBytes(`full:${job.id}:${s}:${p}`),
): Promise<SiteFile[]> {
  const doc = deckDoc(job, deckImagePath);
  const images: SiteFile[] = [];
  for (const { sourceId, page } of figurePages(job)) {
    images.push({ path: deckImagePath(sourceId, page), content: await readImage(sourceId, page) });
  }
  return [
    { path: 'index.html', content: renderDeck(doc, 'student') },
    { path: 'tutor.html', content: renderDeck(doc, 'tutor') },
    { path: deckPdfFile(job.course, 'ac'), content: pdfs.ac },
    { path: deckPdfFile(job.course, 'tutor'), content: pdfs.tutor },
    ...images,
  ];
}
