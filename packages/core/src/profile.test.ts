import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MDCU_MEDICINE, SpecialtyProfile, parseProfile } from './profile.ts';

const folder = new URL('../../../data/profiles/', import.meta.url);
type Draft = Record<string, any>;
const mdcu = () => structuredClone(MDCU_MEDICINE) as Draft;

describe('Specialty profiles', () => {
  it('loads every profile file under data/profiles', () => {
    const files = readdirSync(folder).filter((name) => name.endsWith('.json'));
    expect(files).toContain('mdcu-medicine.json');
    for (const file of files) expect(() => parseProfile(JSON.parse(readFileSync(new URL(file, folder), 'utf8')), file)).not.toThrow();
  });

  it('keeps MDCU medicine as the default, with the nine subject blocks and the AC exam', () => {
    expect(MDCU_MEDICINE.id).toBe('mdcu-medicine');
    expect(MDCU_MEDICINE.subjects.map((s) => s.id)).toEqual(['cvs', 'gi', 'resp', 'ns', 'renal', 'endo', 'msk', 'repro', 'immuno']);
    expect(MDCU_MEDICINE.exam).toEqual({ label: 'AC', heading: 'AC-based learning', fileNames: ['AC', 'MDCU', 'md'] });
  });

  it.each([
    ['a colour that is not hex', (p: Draft) => (p.subjects[2].accent = 'blue'), 'subjects.2.accent: use a colour like #9e1f2f'],
    ['an exam label with a digit', (p: Draft) => (p.exam.label = 'AC2'), 'exam.label: use two to eight letters'],
    ['a one-letter exam label, which would match inside words', (p: Draft) => (p.exam.label = 'A'), 'exam.label: use two to eight letters'],
    ['no file name prefix', (p: Draft) => (p.exam.fileNames = []), 'exam.fileNames: '],
    ['two subjects with one id', (p: Draft) => (p.subjects[1].id = 'cvs'), 'subjects: give each subject its own id'],
    ['no board note', (p: Draft) => delete p.boardNote, 'boardNote: '],
    ['a cover with a bad language', (p: Draft) => (p.cover = { lang: 'Thai', about: 'x' }), 'cover.lang: use a language code like th'],
  ])('refuses %s and names the field', (_, damage, message) => {
    const profile = mdcu();
    damage(profile);
    expect(() => parseProfile(profile, 'dentistry.json')).toThrow(`The specialty profile dentistry.json is not valid. ${message}`);
  });

  it('allows a field with no Hook source or cover paragraph', () => {
    expect(SpecialtyProfile.parse({ ...mdcu(), hooks: null }).hooks).toBeNull();
    expect(SpecialtyProfile.parse(mdcu()).cover).toBeUndefined();
  });
});
