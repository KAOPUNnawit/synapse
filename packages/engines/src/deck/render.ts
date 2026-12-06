import { generate } from 'lean-qr';
import { toSvgSource } from 'lean-qr/extras/svg';
import baseCss from '../../../../prompts/peer-tutoring/engine/base.css?raw';
import deckApp from '../../../../prompts/peer-tutoring/engine/deck-app.js?raw';
import deckBody from '../../../../prompts/peer-tutoring/engine/deck-body.html?raw';
import deckCss from '../../../../prompts/peer-tutoring/engine/deck.css?raw';
import lib from '../../../../prompts/peer-tutoring/engine/lib.js?raw';
import liteEngine from '../../../../prompts/peer-tutoring/engine/lite-engine.js?raw';
import notesApp from '../../../../prompts/peer-tutoring/engine/notes-app.js?raw';
import notesBody from '../../../../prompts/peer-tutoring/engine/notes-body.html?raw';
import notesCss from '../../../../prompts/peer-tutoring/engine/notes.css?raw';
import printCss from '../../../../prompts/peer-tutoring/engine/print.css?raw';
import { escapeHtml } from '../handout/render.ts';
import printApp from './print-app.js?raw';

// The peer-tutoring deck Engine (ADR 0003): the student and tutor decks of ns-peer-tutoring, copied unchanged into
// prompts/peer-tutoring/engine, drawn from deck data. The only changes are the patches below, which swap that deck's
// own course, links and storage names for this deck's; each must match exactly once, so an engine update that moves
// them fails here instead of shipping a deck with another course's name on it.

export interface DeckFigure {
  /** An http(s) address, a data:image URL, a blob: URL of the page that renders it, or a relative path such as img/heme-031.jpg. */
  src: string;
  width: number;
  height: number;
  caption: string;
  /** Where the slide comes from, such as "Heme metabolism slides, p.31". */
  source: string;
}
export interface DeckConcept {
  t: 'c';
  id: string;
  title: string;
  src: string;
  figures: DeckFigure[];
  /** The card's lines in the deck's block syntax: '> A → B', '- bullet', '! trap', '| a | b |', '@F1', '---'; {{blank}} for a cloze. */
  lines: string[];
}
export interface DeckMcq { t: 'q'; id: string; src: string; core: boolean; q: string; o: string[]; a: number | number[]; ex: string; flag?: string }
export interface DeckTrueFalse { t: 'tf'; id: string; src: string; core: boolean; q: string; a: boolean; ex: string }
export interface DeckOpen { t: 'open'; id: string; src: string; core: boolean; q: string; ans: string; flag?: string }
export type DeckItem = DeckConcept | DeckMcq | DeckTrueFalse | DeckOpen;
export interface DeckSection { id: string; short: string; title: string; kind: 'Lecture' | 'Lab'; blurb: string; items: DeckItem[] }
export interface DeckDoc {
  /** Names this deck's saved state and the channel the tutor deck follows; letters, digits and hyphens. */
  key: string;
  brand: string;
  course: string;
  title: string;
  subtitle: string;
  sections: DeckSection[];
  thai?: {
    sec?: Record<string, { big: string; traps: string[] }>;
    concept?: Record<string, string[]>;
    question?: Record<string, string[]>;
    explain?: Record<string, string[]>;
  };
  tutor?: {
    notes?: Record<string, { b: string[]; d?: string }>;
    plan?: Array<[string, string[], string, string]>;
    sec?: Record<string, { part?: string; time?: string; open?: string; u?: string[]; say?: Record<string, string> }>;
  };
  /** The start card's QR blocks: the deck itself, the PDF, a spot trainer. */
  links?: Array<{ href: string; caption: string; label: string; download?: boolean }>;
  pdfs?: { acBased?: string; tutor?: string };
}

// Model text may carry the bold and italic marks the deck prompt uses; every other tag is escaped.
const safe = (text: string) =>
  escapeHtml(text)
    .replace(/&lt;(\/?)(b|i|sub|sup)&gt;/g, '<$1$2>')
    .replace(/&lt;br\s*\/?&gt;/g, '<br>');

const SYNTAX = /^(> |- |## |! |= |\| )/;
const PLACEMENT = /^(@F\d+|@row( \d+)+|@X\d+|@flow:\w+|---)$/;
/** A card line keeps its block-syntax prefix; only the text after it is model text. */
function line(text: string): string {
  if (PLACEMENT.test(text.trim())) return text.trim();
  const prefix = SYNTAX.exec(text)?.[0] ?? '';
  return prefix + safe(text.slice(prefix.length));
}

function url(src: string): string {
  // A web address, an image as data, a page's own object URL, or a plain relative path (no scheme, so never javascript:).
  if (!/^(https?:\/\/|data:image\/|blob:https?:\/\/|[\w.-][\w./-]*$)/i.test(src.trim())) throw new Error(`A deck figure or link must be a web address, an image or a relative path, not ${src.slice(0, 40)}`);
  return escapeHtml(src.trim());
}

const figure = (f: DeckFigure) =>
  `<figure class="scan"><div class="paperimg"><img src="${url(f.src)}" width="${Math.round(f.width)}" height="${Math.round(f.height)}" alt="${escapeHtml(f.caption)}" decoding="async"></div><figcaption>${safe(f.caption)} <span class="src">${safe(f.source)}</span></figcaption></figure>`;

const map = <T, U>(record: Record<string, T> | undefined, fn: (value: T) => U) => Object.fromEntries(Object.entries(record ?? {}).map(([k, v]) => [k, fn(v)]));

function item(it: DeckItem) {
  switch (it.t) {
    case 'c':
      return { t: 'c', id: it.id, title: safe(it.title), src: safe(it.src), html: it.figures.map(figure).join('') };
    case 'q':
      return { t: 'q', id: it.id, src: safe(it.src), core: it.core, keep: true, q: safe(it.q), o: it.o.map(safe), a: it.a, ex: safe(it.ex), ...(it.flag ? { flag: safe(it.flag) } : {}) };
    case 'tf':
      return { t: 'tf', id: it.id, src: safe(it.src), core: it.core, q: safe(it.q), a: it.a, ex: safe(it.ex) };
    case 'open':
      return { t: 'open', id: it.id, src: safe(it.src), core: it.core, q: safe(it.q), ans: safe(it.ans), ...(it.flag ? { flag: safe(it.flag) } : {}) };
  }
}

// Inside <script>, "</script" ends the element, and "<!--" followed by "<script" stops the real end tag from ending
// it. Escaping every "</" and "<!--" keeps model text, such as a tutor diagram's raw lines, from doing either.
const json = (value: unknown) => JSON.stringify(value).replace(/<\//g, '<\\/').replace(/<!--/g, '<\\!--');

type Patch = [find: string | RegExp, replace: string];
function patch(name: string, source: string, patches: Patch[]): string {
  return patches.reduce((text, [find, replace]) => {
    const count = typeof find === 'string' ? text.split(find).length - 1 : (text.match(new RegExp(find.source, 'g')) ?? []).length;
    if (count !== 1) throw new Error(`The deck engine's ${name} changed: a patch matched ${count} times. Update the patches in packages/engines/src/deck/render.ts.`);
    return text.replace(find, () => replace);
  }, source);
}

const STUDENT_APP: Patch[] = [
  ["localStorage.getItem('nsdeck:' + k)", "localStorage.getItem(DECK.key + ':deck:' + k)"],
  ["localStorage.setItem('nsdeck:' + k,", "localStorage.setItem(DECK.key + ':deck:' + k,"],
  ["new BroadcastChannel('ns-peer-82')", 'new BroadcastChannel(DECK.key)'],
  [
    '<span class="chip kind">Peer support 82</span><span class="chip">NS I &#183; Anatomy, physiology &amp; physics</span><span class="chip">23 topics</span>',
    `<span class="chip kind">' + DECK.brand + '</span><span class="chip">' + DECK.course + '</span><span class="chip">' + S.length + ' topics</span>`,
  ],
  ["'<h2>NS I: Nervous System Anatomy, Physiology &amp; Physics</h2>' +", "'<h2>' + DECK.title + '</h2>' +"],
  [
    /'<div class="qrs">[\s\S]*?<\/a><\/div><\/div>' \+/,
    `'<div class="qrs">' + DECK.links.map(function (l) { return '<a class="qrlink" href="' + l.href + '"' + (l.download ? ' download' : '') + '><small class="qrcap">' + l.caption + '</small>' + l.svg + '<span>' + l.label + '</span></a>'; }).join('') + '</div></div>' +`,
  ],
];
const TUTOR_APP: Patch[] = [
  ["localStorage.getItem('nstutor:' + k)", "localStorage.getItem(DECK.key + ':tutor:' + k)"],
  ["localStorage.setItem('nstutor:' + k,", "localStorage.setItem(DECK.key + ':tutor:' + k,"],
  ["localStorage.getItem('nsdeck:pos')", "localStorage.getItem(DECK.key + ':deck:pos')"],
  ["e.key === 'nsdeck:pos'", "e.key === DECK.key + ':deck:pos'"],
  ["new BroadcastChannel('ns-peer-82')", 'new BroadcastChannel(DECK.key)'],
  ['<span class="chip kind">Peer support 82</span>', `<span class="chip kind">' + DECK.brand + '</span>`],
  ["'<h2>NS I: Nervous System Anatomy, Physiology &amp; Physics &#183; Tutor</h2>' +", "'<h2>' + DECK.title + ' &#183; Tutor</h2>' +"],
  [/ · <a class="decklink" href="ns1-[\s\S]*?AC-based learning PDF<\/a>/, `' + DECK.pdfLinks + '`],
];

// The deck prompt asks for Reset progress in the student deck's bar; the source deck predates that rule.
const RESET_BUTTON = '<button type="button" class="btn" id="resetBtn">Reset progress</button>';
const RESET_SCRIPT = `document.getElementById('resetBtn').addEventListener('click', function () {
  if (!confirm('Reset progress? Every blank and answer is hidden again and the deck goes back to the first card.')) return;
  for (var i = localStorage.length - 1; i >= 0; i--) { var k = localStorage.key(i); if (k && k.indexOf(DECK.key + ':deck:') === 0) localStorage.removeItem(k); }
  history.replaceState(null, '', location.pathname + location.search);
  location.reload();
});`;

const FONTS =
  '<link rel="preconnect" href="https://fonts.googleapis.com">\n<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>\n<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Bai+Jamjuree:wght@500;600;700&family=IBM+Plex+Mono:wght@400;500;600&family=IBM+Plex+Sans+Thai:wght@400;500;600&family=IBM+Plex+Sans:ital,wght@0,400;0,500;0,600;1,400&display=swap">';

/** The data scripts both pages share: the deck's sections, cards and Thai layers, the tutor layers when asked, and `window.DECK`. */
function deckScripts(doc: DeckDoc, tutor: boolean) {
  if (!/^[a-z0-9-]+$/i.test(doc.key)) throw new Error('A deck key is letters, digits and hyphens only.');
  const links = (doc.links ?? []).map((l) => ({
    href: url(l.href),
    caption: safe(l.caption),
    label: safe(l.label),
    download: Boolean(l.download),
    svg: toSvgSource(generate(l.href.trim()), { on: '#18202c', off: '#ffffff', pad: 1, width: 112, height: 112 }),
  }));
  const pdfLinks = [
    doc.pdfs?.tutor && `<a class="decklink" href="${url(doc.pdfs.tutor)}" download>Tutor PDF</a>`,
    doc.pdfs?.acBased && `<a class="decklink" href="${url(doc.pdfs.acBased)}" download>AC-based learning PDF</a>`,
  ].filter(Boolean).join(' ');
  const meta = { key: doc.key, brand: safe(doc.brand), course: safe(doc.course), title: safe(doc.title), links, pdfLinks: pdfLinks ? ` &#183; ${pdfLinks}` : '' };
  const concepts = doc.sections.flatMap((s) => s.items.filter((it): it is DeckConcept => it.t === 'c'));
  const scripts = [
    // The source deck's names for its own slide files; this deck's figures carry their source line themselves.
    patch('lib.js', lib, [[/SRC: \{[\s\S]*?\n {2}\},/, 'SRC: {},']]),
    ...doc.sections.map((s) => `CVS.add(${json({ id: s.id, short: safe(s.short), title: safe(s.title), kind: s.kind, blurb: safe(s.blurb), items: s.items.map(item) })});`),
    liteEngine,
    ...concepts.map((c) => `S_(${json(c.id)}, ${json(c.lines.map(line))});`),
    `window.THAI_SEC = ${json(map(doc.thai?.sec, (s) => ({ big: safe(s.big), traps: s.traps.map(safe) })))};`,
    `window.THAI_CONCEPT = ${json(map(doc.thai?.concept, (b) => b.map(safe)))};`,
    `window.THAI_Q = ${json(map(doc.thai?.question, (b) => b.map(safe)))};`,
    `window.THAI_EXPLAIN = ${json(map(doc.thai?.explain, (b) => b.map(safe)))};`,
    ...(tutor
      ? [
          `window.TUTOR_NOTES = ${json(map(doc.tutor?.notes, (n) => ({ b: n.b.map(safe), ...(n.d ? { d: n.d.split('\n') } : {}) })))};`,
          `window.TUTOR_SCRIPT = ${json({
            plan: (doc.tutor?.plan ?? []).map(([label, ids, covers, length]) => [safe(label), ids, safe(covers), safe(length)]),
            sec: map(doc.tutor?.sec, (s) => ({
              ...(s.part ? { part: safe(s.part) } : {}),
              ...(s.time ? { time: safe(s.time) } : {}),
              ...(s.open ? { open: safe(s.open) } : {}),
              u: (s.u ?? []).map(safe),
              say: map(s.say, safe),
            })),
          })};`,
        ]
      : []),
    `window.DECK = ${json(meta)};`,
  ];
  return { meta, scripts };
}

// notes.css cuts the tutor deck's subtitle off on a narrow screen; it wraps instead.
const TUTOR_CSS = '.brand small { white-space: normal; }';

/** One deck as a single self-contained HTML file: the student deck, or the tutor deck with every answer open. */
export function renderDeck(doc: DeckDoc, view: 'student' | 'tutor'): string {
  const tutor = view === 'tutor';
  const { meta, scripts } = deckScripts(doc, tutor);
  const data = [...scripts, tutor ? patch('notes-app.js', notesApp, TUTOR_APP) : `${patch('deck-app.js', deckApp, STUDENT_APP)}\n${RESET_SCRIPT}`].join('\n');
  const brand: Patch = ['<b>NS I Peer Support 82</b>', `<b>${meta.brand}</b>`];
  const body = tutor
    ? patch('notes-body.html', notesBody, [brand])
    : patch('deck-body.html', deckBody, [
        brand,
        ['<small>Anatomy, physiology &amp; physics &#183; 23 topics</small>', `<small>${safe(doc.subtitle)}</small>`],
        ['placeholder="Search: surfactant, Haldane, Winter, M-C3, E7&#8230;"', 'placeholder="Search questions and concepts&#8230;"'],
        ['<button type="button" class="icon" id="themeBtn"', `${RESET_BUTTON}\n    <button type="button" class="icon" id="themeBtn"`],
      ]);
  const title = `${meta.title}${tutor ? ' (Tutor)' : ''}`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
${FONTS}
<style>
${baseCss}
${tutor ? `${notesCss}\n${TUTOR_CSS}` : deckCss}
</style>
</head>
<body>
${body}
<script>
${data}
</script>
</body>
</html>
`;
}

/** What each printable PDF is called: its label on the cover and footer, and the end of its file name. */
const PDFS = { ac: { label: 'AC-based learning', file: 'ac-based-learning' }, tutor: { label: 'Tutor guide', file: 'tutor' } } as const;
export type DeckPdfKind = keyof typeof PDFS;

/** A title as the start of a file name: lower-case letters, digits and Thai letters, joined by hyphens. */
export const deckSlug = (title: string) =>
  title.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9ก-๙]+/g, '-').replace(/^-|-$/g, '');

/** What Chrome offers to name a deck's PDF: the page's title, so the file is <course-topic>-ac-based-learning.pdf or <course-topic>-tutor.pdf. */
export const deckPdfTitle = (title: string, kind: DeckPdfKind) => `${deckSlug(title) || 'deck'}-${PDFS[kind].file}`;

/** The saved PDF's exact file name: `<course-topic>-ac-based-learning.pdf` or `<course-topic>-tutor.pdf`. */
export const deckPdfFile = (title: string, kind: DeckPdfKind) => `${deckPdfTitle(title, kind)}.pdf`;

// A CSS string that cannot end the <style> element or the string itself: backslash, quote, "<" and line breaks as hex escapes.
const cssString = (text: string) => text.replace(/[\\"<\r\n]/g, (c) => `\\${c.charCodeAt(0).toString(16)} `);

// Each .pg is one printed page: a little under the printable 297 − 12 − 13 mm, so Chrome never spills a sliver onto an
// extra page. print.css's own page breaks give way inside it, and the cover's QR blocks keep their size on a narrow screen.
// print.css sets the plan's label cell and the section chip to nowrap, which cuts a long recording-plan label off at the page edge;
// the selector repeats print.css's own so that it wins.
const PDF_CSS = `.pg { box-sizing: border-box; height: 270mm; overflow: hidden; break-after: page; }
.pg:last-child { break-after: auto; }
.pg > :first-child { margin-top: 0; }
.pg .cpage, .pg .part, .pg .tsecpage { break-before: auto; }
.cover .qrlink { justify-items: end; }
.cover .qrlink .qrcap, .cover .qrlink img { display: block; }
table.tplan td:first-child, .tsecpage .chip { white-space: normal; }`;

/**
 * The deck's printable PDF as one self-contained HTML file: open it in Chrome and Save as PDF. The page lays itself
 * out into A4 pages (print-app.js) and sets data-fitted on <html> when every page number is final. The Tutor PDF adds
 * the deck's tutor layers and shows every answer in place. The cover shows a QR block for each of `options.links`,
 * and none without them.
 */
export function renderDeckPdf(doc: DeckDoc, kind: DeckPdfKind, options: { links?: DeckDoc['links'] } = {}): string {
  const { label } = PDFS[kind];
  const { scripts } = deckScripts({ ...doc, links: options.links ?? [] }, kind === 'tutor');
  const css = patch('print.css', printCss, [['content: "NS I Anatomy, Physiology & Physics · Peer support 82 · AC-based learning"', `content: "${cssString(`${doc.title} · ${label}`)}"`]]);
  return `<!doctype html>
<html lang="en" data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${deckPdfTitle(doc.title, kind)}</title>
${FONTS}
<style>
${baseCss}
${css}
${PDF_CSS}
</style>
</head>
<body>
<main class="sheet"></main>
<script>
${[...scripts, `window.PRINT = ${json({ kind, label })};`, printApp].join('\n')}
</script>
</body>
</html>
`;
}
