import type { Answer, Gateway, Part } from '@knowsis/ai';
import { MDCU_MEDICINE, type SpecialtyProfile } from '@knowsis/core';
import { z } from 'zod';
import type { Topic } from './plan.ts';
import type { LectureSource } from './source.ts';

const YEAR = /^[A-Za-z]{1,8}\d{2}(–\d{2})?$/;

/** A past-paper or answer-key file the person uploaded, with its text layer per page. */
export const PaperFile = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  /** The folder path the file came from, when known: the AC drive keeps the class year in it (MDCU72). */
  path: z.string(),
  /** AC72, or AC73–79 for a compiled recall (the exam's label, then the class year); null when neither the name nor the path gives a year. */
  year: z.string().regex(YEAR).nullable(),
  kind: z.enum(['paper', 'key']),
  pages: z.array(z.object({ page: z.number().int().positive(), text: z.string() })),
});
export type PaperFile = z.infer<typeof PaperFile>;

/** An AC Item in the pool: original wording, every year it appeared, and the official key's answer if a key gave one. */
export const PoolItem = z.object({
  id: z.string().min(1),
  topic: z.number().int().positive(),
  stem: z.string().min(1),
  options: z.array(z.string().min(1)).nullable(),
  gloss: z.string().nullable(),
  years: z.array(z.string().regex(YEAR)).min(1),
  keyAnswer: z.string().nullable(),
  sources: z.array(z.object({ file: z.string(), number: z.string() })).min(1),
});
export type PoolItem = z.infer<typeof PoolItem>;

export const PaperReport = z.object({
  read: z.array(z.object({ file: z.string(), year: z.string().nullable(), kind: z.enum(['paper', 'key']), kept: z.number().int() })),
  skipped: z.array(z.object({ file: z.string(), reason: z.string() })),
  dropped: z.array(z.object({ file: z.string(), number: z.string(), reason: z.string() })),
  merged: z.number().int(),
});
export type PaperReport = z.infer<typeof PaperReport>;

/**
 * Reads the class year from a file's name or folder, the way the AC drive names them (MDCU72, md70, AC 81): one of the
 * profile's file name prefixes, then the year, written with the exam's label. Before a single year, a two-letter prefix
 * other than the exam's own label must start a word, so "cmd72" names no year.
 */
export function paperYear(name: string, path = '', exam: SpecialtyProfile['exam'] = MDCU_MEDICINE.exam): string | null {
  const text = `${path} ${name}`;
  const prefix = exam.fileNames.join('|');
  const range = new RegExp(`(?:${prefix})\\s?(\\d{2})\\s?[-–]\\s?(\\d{2})\\b`, 'i').exec(text);
  if (range) return `${exam.label}${range[1]}–${range[2]}`;
  // A short prefix (md) must start a word, or it matches inside other words; the exam's own label (AC) may follow
  // anything, as in "GI_AC72".
  const wordStart = exam.fileNames.map((n) => (n.length < 3 && n.toUpperCase() !== exam.label.toUpperCase() ? `\\b${n}` : n)).join('|');
  const single = new RegExp(`(?:${wordStart})\\s?-?(\\d{2})(?!\\d)`, 'i').exec(text);
  return single ? `${exam.label}${single[1]}` : null;
}

export const paperKind = (name: string): PaperFile['kind'] => (/key|เฉลย|\bans(wers?)?\b/i.test(name) ? 'key' : 'paper');

// Only whitespace may differ between an item and its file; everything else must match character for character.
const squash = (text: string) => text.replace(/\s+/g, '').normalize('NFC');
export const appearsIn = (needle: string, haystack: string) => squash(haystack).includes(squash(needle));

export const ExtractedItems = z.object({
  items: z.array(
    z.object({
      number: z.string().min(1),
      stem: z.string().min(1),
      options: z.array(z.string().min(1)).nullable(),
      topic: z.number().int(),
      answer: z.string().nullable(),
      gloss: z.string().nullable(),
    }),
  ),
});
type Extracted = z.infer<typeof ExtractedItems>['items'][number];

const SYSTEM = `You read one past-paper (AC) file for a lecture handout and pick out the items that test something this lecture teaches.
- Keep an item only when the lecture's topics answer it. Put it on the topic whose content answers it, by topic number.
- Copy the item's number, stem and options exactly as the file writes them, character for character, including Thai, typos and odd spacing. Never improve, translate or complete an item. Give the options without their letters.
- For a Thai stem, add a short English gloss; otherwise gloss is null.
- answer: only when this file itself marks the answer (an answer-key file: a highlighted, circled or written answer). Give the letter and, when the file writes it beside the letter, the marked option as the file writes it ("C. Ethosuximide"); the letter alone when the file does not write the option; the marked option alone, as the file writes it, when the file gives no letter; the letters alone when several are marked ("A, C"); or the short answer for an open question. Otherwise null. Never answer from your own knowledge here.
- Return no items when the file has none on this lecture.`;

/** The numbered outline a past paper is read against: each handout topic with the start of its pages' text. */
export function topicOutline(topics: Topic[], source: LectureSource): string {
  return topics
    .map((t, i) => {
      const words = source.pages
        .filter((p) => p.page >= t.from && p.page <= t.to)
        .map((p) => p.text)
        .join(' ')
        .slice(0, 400);
      return `${i + 1}. ${t.title}: ${words}`;
    })
    .join('\n');
}

/** Problems with one extracted item, checked against the file's own text. */
export function checkExtracted(item: Extracted, file: PaperFile, topicCount: number): string | undefined {
  const text = file.pages.map((p) => p.text).join('\n');
  if (!appearsIn(item.stem, text)) return 'the stem is not word for word in the file';
  const missing = item.options?.find((o) => !appearsIn(o, text));
  if (missing) return `the option "${missing}" is not word for word in the file`;
  if (item.topic < 1 || item.topic > topicCount) return `topic ${item.topic} is not in the plan`;
  return undefined;
}

/** Reads one file: the model picks the items, code keeps only those whose wording matches the file. */
export async function readPaper(
  gateway: Gateway,
  input: {
    file: PaperFile;
    /** The numbered list items are placed on: handout topics, or a deck's concept cards. */
    outline: string;
    topicCount: number;
    image: (page: number) => Promise<Uint8Array>;
    task?: string;
  },
): Promise<{ kept: Extracted[]; dropped: Array<{ number: string; reason: string }>; answers: Answer<z.infer<typeof ExtractedItems>>[] }> {
  const { file } = input;
  const task = input.task ?? 'handout.papers';
  const content: Part[] = [{ type: 'text', text: `Lecture topics:\n${input.outline}` }];
  for (const page of file.pages) {
    content.push({ type: 'text', text: `--- ${file.name}, page ${page.page} ---\n${page.text || '(no text layer)'}` });
    // Keys mark answers by highlighting, and scanned papers have no text: both need the page image.
    if (file.kind === 'key' || page.text.length < 80) content.push({ type: 'image', data: await input.image(page.page), mediaType: 'image/jpeg' });
  }
  content.push({ type: 'text', text: `File: ${file.name} (${file.kind === 'key' ? 'answer key' : 'past paper'}). Return the items on this lecture.` });
  const answers = [];
  const first = await gateway.generate({ role: 'planner', task, schema: ExtractedItems, system: SYSTEM, content });
  answers.push(first);
  const kept: Extracted[] = [];
  let wrong: Array<{ item: Extracted; reason: string }> = [];
  for (const item of first.data.items) {
    const reason = checkExtracted(item, file, input.topicCount);
    if (reason) wrong.push({ item, reason });
    else kept.push(item);
  }
  if (wrong.length) {
    const retry = await gateway.generate({
      role: 'planner',
      task,
      schema: ExtractedItems,
      system: SYSTEM,
      content: [
        ...content,
        {
          type: 'text',
          text: `These items do not match the file word for word:\n${wrong.map((w) => `- item ${w.item.number}: ${w.reason}`).join('\n')}\nReturn just these items again, copied exactly from the file, or leave out any you cannot copy exactly.`,
        },
      ],
    });
    answers.push(retry);
    const again = retry.data.items.filter((item) => !checkExtracted(item, file, input.topicCount) && !kept.some((k) => k.number === item.number));
    kept.push(...again);
    wrong = wrong.filter((w) => !again.some((a) => a.number === w.item.number));
  }
  return { kept, dropped: wrong.map((w) => ({ number: w.item.number, reason: w.reason })), answers };
}

const yearOrder = (y: string) => Number(y.slice(2, 4));

/**
 * Only case, curly quotes, closing punctuation and spacing may differ, where a space between two letters or digits
 * outside Thai (which has none between words) still counts: "Vagus nerve ." is "vagus nerve", but "↑ HR" is not
 * "↓ HR" and "a typical" is not "atypical".
 */
const plain = (text: string) => text.normalize('NFKC').replace(/\s+/g, ' ').trim().replace(/ (?=[^\p{L}\p{N}]|[\u0E00-\u0E7F])|(?<=[^\p{L}\p{N}]|[\u0E00-\u0E7F]) /gu, '').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').toLowerCase().replace(/[.?:;,]+$/, '');
const same = (a: string, b: string) => plain(a) === plain(b);

/** Share of words two stems have in common: loose enough to find every list on a card that a key's letters may belong to. */
const similar = (a: string, b: string) => {
  const words = (t: string) => new Set(t.toLowerCase().normalize('NFC').split(/[^\p{L}\p{N}]+/u).filter(Boolean));
  const x = words(a);
  const y = words(b);
  return [...x].filter((w) => y.has(w)).length / Math.max(x.size, y.size, 1);
};

/** Which option a key's text names: the one equal to it, else the only one that is the `same`, else none (-1). "aa" names "aa", not "AA". */
const named = (options: string[] | null, text: string) => {
  const exact = options?.indexOf(text) ?? -1;
  const close = options?.flatMap((o, i) => (same(o, text) ? [i] : [])) ?? [];
  return exact >= 0 ? exact : close.length === 1 ? close[0]! : -1;
};

/**
 * Twins are one question asked again: the same stem and, when both list options, most of the same options. One word
 * changes the question ("absence" or "myoclonic" seizures), and "Which of the following is true?" alone is no match.
 */
const twins = (a: { stem: string; options: string[] | null }, b: { stem: string; options: string[] | null }) => {
  if (!same(a.stem, b.stem)) return false;
  if (!a.options || !b.options) return true;
  const shared = a.options.filter((o) => b.options!.some((x) => same(o, x))).length;
  return shared * 2 >= Math.min(a.options.length, b.options.length);
};

/**
 * The option texts a key's answer marks: letters such as "A, C" in the key's own option order, or one of `options`
 * written out, alone or after the letter it has in the key's own order ("B. Vagus nerve").
 */
function marked(answer: string, own: string[] | null, options: string[] | null): string[] | null {
  const bare = answer.replace(/[().]/g, '').trim();
  // A full-width "Ｂ" may be the letter or an option written "B": leave it off.
  if (bare !== bare.normalize('NFKC') && /^[A-H](\s*[,/&]?\s*[A-H])*$/i.test(bare.normalize('NFKC'))) return null;
  // "D. AB" is a letter and its option written out, never the letters D, A and B.
  const [, letter, rest] = /^([A-H])[.)]\s*(.+)$/.exec(answer) ?? [];
  const asLetters = /^[A-H](\s*[,/&]?\s*[A-H])*$/.test(bare) ? bare.match(/[A-H]/g)! : /^[a-h]$/.test(bare) ? [bare.toUpperCase()] : [];
  const letters = letter ? [] : asLetters;
  const lettered = letter ? own?.['ABCDEFGH'.indexOf(letter)] : undefined;
  // "AB" may be two letters or the option written "AB", and "A. E" may be the letters A and E unless the list gives A as "E":
  // leave either off, with an empty list so that no later key places the item against what this one may say.
  if (letters.length && (named(options, answer) >= 0 || named(own, answer) >= 0)) return [];
  if (letter && asLetters.length && !(lettered && same(lettered, rest!))) return [];
  if (letters.length) {
    const texts = letters.map((l) => own?.['ABCDEFGH'.indexOf(l)]);
    return texts.every((t) => t !== undefined) ? (texts as string[]) : null;
  }
  // With no list to check the letter against, the written-out option places the key; a letter that names another option leaves it off.
  const at = named(options, letter && lettered === undefined ? rest! : lettered && same(lettered, rest!) ? lettered : answer);
  return at >= 0 ? [options![at]!] : null;
}

/**
 * Builds the pool: the same item from different years merges into one that lists every year, and a key's answer
 * attaches as the option text it marks, so a year that orders the options differently cannot shift it.
 * Items are twins within one topic. Across topics that `sameTopic` counts as one, only a key's item joins, and only the
 * entry its paper item joined: a key may place its paper's item on a neighbouring card, but a stem two cards ask stays two.
 */
export function buildPool(
  read: Array<{ file: PaperFile; items: Extracted[] }>,
  sameTopic: (a: number, b: number) => boolean = (a, b) => a === b,
): { pool: PoolItem[]; merged: number } {
  const pool: PoolItem[] = [];
  const keyed = new Map<string, string[] | string>();
  const optionsByYear = new Map<string, Map<string, string[]>>();
  const joined = new Map<string, PoolItem | null>();
  let merged = 0;
  // Papers first, so a key's copy of an item lands on the paper's copy.
  const ordered = [...read].sort((a, b) => Number(a.file.kind === 'key') - Number(b.file.kind === 'key'));
  for (const { file, items } of ordered) {
    const year = file.year!;
    for (const item of items) {
      const paperItem = `${year}#${item.number}`;
      // A key for this year's paper item repeats its options in order; a key for another file's item of the same number lists other
      // options. So a key that lists options joins an entry holding this year's paper item only when it repeats them, and crosses
      // cards only to its paper's item and only then.
      const repeats = (p: PoolItem) => {
        const own = optionsByYear.get(p.id)?.get(year);
        return !!item.options && !!own && own.length === item.options.length && own.every((o, i) => same(o, item.options![i]!));
      };
      const fits = (p: PoolItem) => file.kind !== 'key' || !item.options || !optionsByYear.get(p.id)?.has(year) || repeats(p);
      // A key's letters are the printed ones, read against its own list (its year's paper's when it lists none). A list that does
      // not repeat its year's paper item (same stem), or that another year writes otherwise, may have lost, merged or split an
      // option, so its letters cannot be read against it; unless the key repeats its year's paper, which two calls agree on.
      const near = pool.filter((p) => twins(p, item) && sameTopic(p.topic, item.topic));
      const ownYear = pool.filter((p) => same(p.stem, item.stem) && sameTopic(p.topic, item.topic) && optionsByYear.get(p.id)!.has(year));
      const shifted = file.kind === 'key' && !!item.options && ownYear.length > 0 && !ownYear.some(repeats);
      let entry = pool.find((p) => twins(p, item) && fits(p) && (p.topic === item.topic || (file.kind === 'key' && p === joined.get(paperItem) && sameTopic(p.topic, item.topic) && repeats(p))));
      if (!entry) {
        entry = { id: `ac-${pool.length + 1}`, topic: item.topic, stem: item.stem, options: item.options, gloss: item.gloss, years: [year], keyAnswer: null, sources: [] };
        pool.push(entry);
        optionsByYear.set(entry.id, new Map());
      } else if (!entry.years.includes(year)) {
        entry.years = [...entry.years, year].sort((a, b) => yearOrder(a) - yearOrder(b));
        merged++;
      }
      // Keep the most complete options.
      if ((item.options?.length ?? 0) > (entry.options?.length ?? 0)) entry.options = item.options;
      if (item.options && !optionsByYear.get(entry.id)!.has(year)) optionsByYear.get(entry.id)!.set(year, item.options);
      entry.sources.push({ file: file.name, number: item.number });
      // Two paper items with one year#number (a midterm and a final, or restarted numbering): a key cannot tell them apart.
      if (file.kind === 'paper') joined.set(paperItem, joined.has(paperItem) && joined.get(paperItem) !== entry ? null : entry);
      const answer = file.kind === 'key' ? item.answer?.trim() : undefined;
      if (!answer || keyed.has(entry.id)) continue;
      // A key that lists no options marks letters of its own year's paper; with no such paper the letters cannot be placed.
      const listed = item.options ?? optionsByYear.get(entry.id)!.get(year) ?? null;
      const otherwise = (o: string[]) => o.length !== listed?.length || o.some((x, i) => !same(x, listed[i]!));
      // The stems on the key's card that `same` or `similar` links to its stem, directly or through another stem: two spellings of
      // one item may each resemble a third and not each other.
      const onTopic = read.flatMap(({ items: xs }) => xs.filter((x) => x.topic === item.topic));
      const linked = [item.stem];
      for (let i = 0; i < linked.length; i++) {
        for (const x of onTopic) if (!linked.includes(x.stem) && (same(x.stem, linked[i]!) || similar(x.stem, linked[i]!) >= 0.85)) linked.push(x.stem);
      }
      // A linked list from any file, year or upload order that is longer than the key's own, or as long and written otherwise, may be
      // the printed one; when the key lists none and borrows its year's, so may any linked list written otherwise. Either disputes the
      // letters, whatever the key repeats.
      const onCard = onTopic.some((x) => !!x.options && linked.includes(x.stem) && x.options.length >= (item.options?.length ?? 0) && otherwise(x.options));
      const disputed = onCard || (!ownYear.some(repeats) && near.some((p) => [...optionsByYear.get(p.id)!].some(([y, o]) => y !== year && otherwise(o))));
      const texts = marked(answer, shifted || disputed ? null : listed, entry.options);
      if (texts) keyed.set(entry.id, texts);
      else if (!entry.options) keyed.set(entry.id, answer);
    }
  }
  for (const entry of pool) {
    const kept = keyed.get(entry.id);
    // An answer kept as written on an item with no options, which a later key file gave options, places only by the option it writes out.
    const key = typeof kept === 'string' && entry.options ? marked(kept, null, entry.options) : kept;
    if (typeof key === 'string' || !key) entry.keyAnswer = key ?? null;
    else {
      const at = key.map((t) => named(entry.options, t));
      entry.keyAnswer = at.length && at.every((i) => i >= 0) ? at.map((i) => 'ABCDEFGH'[i]).join('') : null;
    }
  }
  return { pool, merged };
}

/** A page holds up to four items: keep those asked in more years, then the newest. */
export function capPerTopic(pool: PoolItem[], limit = 4): { kept: PoolItem[]; excluded: PoolItem[] } {
  const kept: PoolItem[] = [];
  const excluded: PoolItem[] = [];
  const topics = [...new Set(pool.map((p) => p.topic))];
  for (const topic of topics) {
    const ranked = pool
      .filter((p) => p.topic === topic)
      .sort((a, b) => b.years.length - a.years.length || yearOrder(b.years.at(-1)!) - yearOrder(a.years.at(-1)!));
    kept.push(...ranked.slice(0, limit));
    excluded.push(...ranked.slice(limit));
  }
  return { kept: kept.sort((a, b) => a.topic - b.topic), excluded };
}
