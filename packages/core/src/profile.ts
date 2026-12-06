import { z } from 'zod';
import mdcuMedicine from '../../../data/profiles/mdcu-medicine.json';

const id = z.string().regex(/^[a-z][a-z0-9-]*$/, 'use lower-case letters, digits and hyphens');
const colour = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'use a colour like #9e1f2f');
const letters = z.string().regex(/^[A-Za-z]{2,8}$/, 'use two to eight letters');

/**
 * A Specialty profile: the one data file that adapts the handout to a field or school. Adding a field adds a file
 * under data/profiles, never code. The handout Engine, the past-paper reader and the Studio read it.
 */
export const SpecialtyProfile = z.object({
  id,
  name: z.string().min(1),
  /** Subject blocks: the id a Job names, its name in the picker, and the two colours the template draws with. */
  subjects: z
    .array(z.object({ id, name: z.string().min(1), accent: colour, soft: colour }))
    .min(1)
    .refine((subjects) => new Set(subjects.map((s) => s.id)).size === subjects.length, 'give each subject its own id'),
  /** The exam whose past papers feed the handout: its tag on items (AC70), its section heading and the prefixes that name a class year in a file or folder. */
  exam: z.object({ label: letters, heading: z.string().min(1), fileNames: z.array(letters).min(1) }),
  /** Where Hooks come from (the drama list) and their heading; null for a field with no Hook source, so the handout prints none. */
  hooks: z.object({ heading: z.string().min(1) }).nullable(),
  /** The label of the board-exam line. Like m.) and x.), it is outside knowledge, so it may go uncited. */
  boardNote: z.string().min(1),
  /** The cover's how-to paragraph in the readers' language; without one the template's Thai text stays. */
  cover: z.object({ lang: z.string().regex(/^[a-z]{2,3}$/, 'use a language code like th'), about: z.string().min(1) }).optional(),
});
export type SpecialtyProfile = z.infer<typeof SpecialtyProfile>;

/** Checks a profile file's data, and names the file and the field of everything wrong with it. */
export function parseProfile(data: unknown, file: string): SpecialtyProfile {
  const parsed = SpecialtyProfile.safeParse(data);
  if (parsed.success) return parsed.data;
  const problems = parsed.error.issues.map((issue) => `${issue.path.join('.') || 'the file'}: ${issue.message}`);
  throw new Error(`The specialty profile ${file} is not valid. ${problems.join('; ')}`);
}

/** The default Specialty profile: MDCU medicine, which holds the values the handout always printed. */
export const MDCU_MEDICINE = parseProfile(mdcuMedicine, 'data/profiles/mdcu-medicine.json');
