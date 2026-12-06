import type { Answer, Gateway, Part } from '@knowsis/ai';
import { type Claim, type Flag, type Review, Verdict, VerdictKind } from '@knowsis/core';
import { z } from 'zod';

/** A lecture page the verifier may look at: its text layer and, when available, its image. */
export interface EvidencePage {
  page: number;
  text: string;
  image?: Uint8Array;
  /** Names the evidence when a group holds several files, the case or web pages; without it the header is "PDF page N". */
  label?: string;
}

/** Claims that share their evidence, checked in one request. Text evidence (a drama-list row) has no pages. */
export interface ClaimGroup {
  claims: Claim[];
  pages: EvidencePage[];
  text?: string;
}

export const CheckedVerdict = Verdict.extend({ quote: z.string().nullable(), fix: z.string().nullable() });
export type CheckedVerdict = z.infer<typeof CheckedVerdict>;

/** The rationale of the stand-in Verdict a Claim gets when the verifier skips it. */
const NO_VERDICT = 'The verifier returned no verdict for this claim.';
/** A stand-in is no judgement of the Claim, so a retry asks for it again. */
export const isStandIn = (verdict: CheckedVerdict) => verdict.rationale === NO_VERDICT;

// Field names avoid "reasoning": Claude declines to put its reasoning in structured output.
const Verdicts = z.object({
  verdicts: z.array(
    z.object({ claim: z.string().min(1), verdict: VerdictKind, rationale: z.string().min(1), quote: z.string().nullable(), fix: z.string().nullable() }),
  ),
});

const EVIDENCE_RULES = `You check claims from a medical study handout against the evidence each claim cites. You see only the claims and that evidence.
For each claim, judged only against its own cited evidence:
- supported: the evidence states it.
- contradicted: the evidence states something different.
- unsupported: the evidence does not state it, even if it may be true.
- uncertain: the evidence is unreadable or ambiguous.
Give a rationale of one or two sentences. When the evidence holds the words that settle it, quote them briefly (else null).
For a contradicted or unsupported claim, give a corrected wording that the evidence supports (else null).`;

const OUTSIDE_RULES = `You check short outside-knowledge lines from a medical study handout: mnemonics (m.), look-alike notes (x.), board notes ([USMLE]) and answers explained from textbook knowledge.
For each line decide whether it states settled textbook fact that any standard source states the same way:
- supported: settled and correct; a mnemonic is supported when its expansion is correct.
- contradicted: wrong.
- uncertain: contested, too specific to check, a single-study claim, or it gives a drug dose.
Give a rationale of one or two sentences, quote null, and for a contradicted line a corrected wording (else null).`;

// Rules only a deck needs: its tutor notes, and the one answer-fix form its Review applies, so a fix never moves a key by a guess.
const ANSWER_FORM = 'When a claim gives its answer as "Answer: <capital letter>. <reason>", write the corrected wording in that form too: the letter, a full stop, a space, then the reason.';
const SPOKEN = 'A SAY line is what the tutor says aloud, and a recall note says what is doubtful about a recalled exam item. Judge only the facts they state: a line that states no fact, such as a greeting, a question put to the students or a doubt about the recalled wording, is supported.';
// A case presentation's lines are quiz answers, flowchart arrows and findings, checked against labelled evidence.
const CASE = 'The evidence is labelled: a course file page, the case text or a web page. A claim may be a quiz question with its answer ("Question: ... Answer: ..."), one flowchart arrow ("A → B": A leads to B) or a finding ("“phrase” is one of the case\'s symptoms or signs"). Judge each only against the evidence it cites.';
const RULES = {
  handout: { evidence: EVIDENCE_RULES, outside: OUTSIDE_RULES },
  deck: {
    evidence: `${EVIDENCE_RULES}\n${SPOKEN}\n${ANSWER_FORM}`,
    outside: `${OUTSIDE_RULES}
Tutor notes from a peer-tutoring deck follow the same rules: an analogy is supported when it states nothing false, and a note hedged with อาจเป็นเพราะ is supported when it is a commonly taught explanation. A tutor diagram is supported when each arrow and label states settled fact.
${SPOKEN}
${ANSWER_FORM}`,
  },
  case: { evidence: `${EVIDENCE_RULES}\n${SPOKEN}\n${CASE}`, outside: OUTSIDE_RULES },
};

/** The claims, each with the PDF pages it cites; labelled evidence names itself, so a group of labelled pages has no page hint. */
function claimList(claims: Claim[], hint: boolean): string {
  return claims
    .map((c) => {
      const pages = hint ? c.citations.flatMap((cite) => (cite.locator.kind === 'page' ? [cite.locator.page] : [])) : [];
      return `- claim ${c.id}${pages.length ? ` (cites PDF page ${pages.join(', ')})` : ''}: ${c.text}`;
    })
    .join('\n');
}

async function check(
  gateway: Gateway,
  kind: 'evidence' | 'outside',
  system: string,
  claims: Claim[],
  evidence: Part[],
  hint: boolean,
): Promise<{ verdicts: CheckedVerdict[]; answer: Answer<z.infer<typeof Verdicts>> }> {
  const answer = await gateway.generate({
    role: 'verifier',
    task: `factcheck.${kind}`,
    schema: Verdicts,
    system,
    content: [...evidence, { type: 'text', text: `Claims:\n${claimList(claims, hint)}\n\nReturn one verdict for every claim, by its id.` }],
  });
  const model = `${answer.model.provider}:${answer.model.model}`;
  const verdicts = claims.map((claim): CheckedVerdict => {
    const v = answer.data.verdicts.find((x) => x.claim.trim() === claim.id);
    return v
      ? { claimId: claim.id, verdict: v.verdict, model, rationale: v.rationale, quote: v.quote, fix: v.fix }
      : { claimId: claim.id, verdict: 'uncertain', model, rationale: NO_VERDICT, quote: null, fix: null };
  });
  return { verdicts, answer };
}

// More claims than this in one request and verifiers start to skip some.
const PER_REQUEST = 40;
const batches = (claims: Claim[]) => Array.from({ length: Math.ceil(claims.length / PER_REQUEST) }, (_, i) => claims.slice(i * PER_REQUEST, (i + 1) * PER_REQUEST));

/**
 * The blind check (ADR 0004): every Claim goes to the verifier Role with only its cited evidence, never the writer's
 * instructions, notes or other output. Outside-knowledge lines are checked as settled textbook fact, without evidence.
 * `rules` picks the rule set: a deck's or a case's Claims get their own rules. `onProgress` gets each request's own
 * Verdicts and answer as it finishes, so a caller can keep them when a later request fails.
 */
export async function verifyClaims(
  gateway: Gateway,
  input: { groups: ClaimGroup[]; outside: Claim[]; rules?: keyof typeof RULES },
  onProgress?: (done: number, total: number, finished: { verdicts: CheckedVerdict[]; answer: Answer<unknown> }) => void | Promise<void>,
): Promise<{ verdicts: CheckedVerdict[]; answers: Answer<unknown>[] }> {
  const requests = [
    ...input.groups.flatMap((group) => batches(group.claims).map((claims) => ({ claims, group }))),
    ...batches(input.outside).map((claims) => ({ claims, group: undefined })),
  ];
  const verdicts: CheckedVerdict[] = [];
  const answers: Answer<unknown>[] = [];
  for (const [i, { claims, group }] of requests.entries()) {
    const evidence: Part[] = (group?.pages ?? []).flatMap((p): Part[] => [
      { type: 'text', text: `Evidence: ${p.label ?? `PDF page ${p.page}`}. Text layer: ${p.text || '(none)'}` },
      ...(p.image ? [{ type: 'image' as const, data: p.image, mediaType: 'image/jpeg' as const }] : []),
    ]);
    if (group?.text) evidence.push({ type: 'text', text: `Evidence:\n${group.text}` });
    const kind = group ? 'evidence' : 'outside';
    const result = await check(gateway, kind, RULES[input.rules ?? 'handout'][kind], claims, evidence, !group?.pages.some((p) => p.label));
    verdicts.push(...result.verdicts);
    answers.push(result.answer);
    await onProgress?.(i + 1, requests.length, result);
  }
  return { verdicts, answers };
}

const SEVERITY: Record<Exclude<z.infer<typeof VerdictKind>, 'supported'>, Flag['severity']> = {
  contradicted: 'high',
  unsupported: 'medium',
  uncertain: 'medium',
};

/** Contradicted makes a high Flag; unsupported or uncertain a medium one; a supported Claim makes none. */
export function verdictFlag(verdict: CheckedVerdict, claim: Claim, label: string): Flag | undefined {
  if (verdict.verdict === 'supported') return undefined;
  const cite = claim.citations[0]?.locator;
  return {
    id: `flag-${claim.id}`,
    origin: 'verifier',
    severity: SEVERITY[verdict.verdict],
    kind: verdict.verdict,
    message: `${label}: ${verdict.rationale}`,
    claimId: claim.id,
    ...(cite ? { locator: cite } : {}),
    ...(verdict.fix ? { suggestion: verdict.fix } : {}),
  };
}

// A dose is a number with a dosing unit; outside-knowledge lines may carry none.
const DOSE = /\b\d+(\.\d+)?\s?(mg|mcg|µg|g|mL|IU|units?)(\/(kg|day|d|h|dose|m2))?\b/i;

export function doseFlag(claim: Claim, label: string): Flag | undefined {
  if (!claim.outsideKnowledge || !DOSE.test(claim.text)) return undefined;
  return {
    id: `flag-dose-${claim.id}`,
    origin: 'rule',
    severity: 'high',
    kind: 'uncertain',
    message: `${label}: gives a drug dose. Outside knowledge never includes doses.`,
    claimId: claim.id,
  };
}

export interface FactcheckReport {
  checked: number;
  supported: number;
  contradicted: number;
  unsupported: number;
  uncertain: number;
  flags: number;
  open: number;
  openHigh: number;
  model: string;
}

/** Counts for the fact-check report: Claims checked, Verdicts by kind and Flags still without a Review. */
export function factcheckReport(verdicts: CheckedVerdict[], flags: Flag[], reviews: Review[]): FactcheckReport {
  const reviewed = new Set(reviews.map((r) => r.flagId));
  const count = (kind: z.infer<typeof VerdictKind>) => verdicts.filter((v) => v.verdict === kind).length;
  const open = flags.filter((f) => !reviewed.has(f.id));
  return {
    checked: verdicts.length,
    supported: count('supported'),
    contradicted: count('contradicted'),
    unsupported: count('unsupported'),
    uncertain: count('uncertain'),
    flags: flags.length,
    open: open.length,
    openHigh: open.filter((f) => f.severity === 'high').length,
    model: [...new Set(verdicts.map((v) => v.model))].join(', '),
  };
}
