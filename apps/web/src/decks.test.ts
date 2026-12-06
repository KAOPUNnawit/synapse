import { type DeckJob, newDeckJob } from '@knowsis/pipelines';
import { describe, expect, it, vi } from 'vitest';

vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined });
const { checkDeckPdfName, deckRepoName, deckSiteFiles } = await import('./decks.ts');

const baseJob: DeckJob = {
  ...newDeckJob('d-1', [{ id: 'f1', name: 'Heme metabolism.pdf', pageCount: 4, pages: Array.from({ length: 4 }, (_, i) => ({ page: i + 1, text: `Slide ${i + 1}`, landscape: true })) }], {
    course: 'Heme I',
    brand: 'Peer support 82',
  }),
  done: ['plan', 'cards', 'papers', 'answers', 'layers', 'factcheck'],
  plan: { sections: [{ id: 'H', short: 'Heme', title: 'Heme metabolism', kind: 'Lecture', blurb: 'Synthesis.', source: 'f1', from: 1, to: 4 }] },
  cards: [[
    { id: 'H-C1', title: 'Step 1', lines: ['> {{ALA synthase}} → {{ALA}} → {{PBG}}'], figures: [{ page: 2, caption: 'First slide' }, { page: 2, caption: 'Same slide again' }] },
  ]],
};

describe('deck PDF name check', () => {
  it('accepts exact AC-based learning and Tutor PDF names, including Thai titles and Unicode normalization', () => {
    expect(checkDeckPdfName('heme-i-ac-based-learning.pdf', 'Heme I', 'ac')).toBeUndefined();
    expect(checkDeckPdfName('heme-i-tutor.pdf', 'Heme I', 'tutor')).toBeUndefined();
    expect(checkDeckPdfName('ระบบหัวใจ-i-ac-based-learning.pdf'.normalize('NFD'), 'ระบบหัวใจ I', 'ac')).toBeUndefined();
    // Sara Am as one character (ำ) or as two (ํา) is the same name.
    expect(checkDeckPdfName('ลำไส้-ac-based-learning.pdf', 'ลำไส้', 'ac')).toBeUndefined();
    expect(checkDeckPdfName('ล\u0e4d\u0e32ไส้-ac-based-learning.pdf', 'ลำไส้', 'ac')).toBeUndefined();
  });

  it('refuses swapped or mismatched PDF names and names the expected file', () => {
    expect(checkDeckPdfName('heme-i-tutor.pdf', 'Heme I', 'ac')).toContain('Expected heme-i-ac-based-learning.pdf, got heme-i-tutor.pdf');
    expect(checkDeckPdfName('heme-i-ac-based-learning.pdf', 'Heme I', 'tutor')).toContain('Expected heme-i-tutor.pdf, got heme-i-ac-based-learning.pdf');
    expect(checkDeckPdfName('other-course.pdf', 'Heme I', 'ac')).toContain('Expected heme-i-ac-based-learning.pdf, got other-course.pdf');
  });
});

describe('deck repository name', () => {
  it('builds an ASCII repo slug for a new deck and keeps the existing repo when republishing', () => {
    expect(deckRepoName(baseJob)).toBe('heme-i-peer-tutoring');
    expect(deckRepoName({ ...baseJob, course: 'ระบบหัวใจ' })).toBe('deck-peer-tutoring');
    expect(deckRepoName({ ...baseJob, published: { url: 'https://ploy.github.io/custom-repo/', at: '2026-12-06T12:00:00.000Z' } })).toBe('custom-repo');
    expect(deckRepoName({ ...baseJob, published: { url: 'https://ploy.github.io/', at: '2026-12-06T12:00:00.000Z' } })).toBe('deck-peer-tutoring');
  });
});

describe('deck site files', () => {
  it('assembles index.html with QR codes, tutor.html with PDF links, both PDFs and each slide image once', async () => {
    const ac = Uint8Array.of(0x25, 0x50, 0x44, 0x46, 0x01);
    const tutor = Uint8Array.of(0x25, 0x50, 0x44, 0x46, 0x02);
    const jpg = Uint8Array.of(0xff, 0xd8, 0xff, 0xe0);
    const published: DeckJob = { ...baseJob, published: { url: 'https://ploy.github.io/heme-i-peer-tutoring/', at: '2026-12-06T12:00:00.000Z' } };
    const reads: string[] = [];
    const files = await deckSiteFiles(published, { ac, tutor }, async (s, p) => {
      reads.push(`${s}:${p}`);
      return jpg;
    });

    expect(files.map((f) => f.path)).toEqual(['index.html', 'tutor.html', 'heme-i-ac-based-learning.pdf', 'heme-i-tutor.pdf', 'img/f1-2.jpg']);
    expect(reads).toEqual(['f1:2']);
    const indexHtml = files[0]!.content as string;
    const tutorHtml = files[1]!.content as string;
    expect(indexHtml).toContain('https://ploy.github.io/heme-i-peer-tutoring/');
    expect(indexHtml).toContain('https://ploy.github.io/heme-i-peer-tutoring/heme-i-ac-based-learning.pdf');
    expect(indexHtml.match(/<svg xmlns=/g)).toHaveLength(2);
    expect(indexHtml).toContain('img/f1-2.jpg');
    expect(tutorHtml).toContain('heme-i-tutor.pdf');
    expect(tutorHtml).toContain('heme-i-ac-based-learning.pdf');
    expect(tutorHtml).toContain('img/f1-2.jpg');
    expect(files[2]!.content).toEqual(ac);
    expect(files[3]!.content).toEqual(tutor);
    expect(files[4]!.content).toEqual(jpg);
  });
});
