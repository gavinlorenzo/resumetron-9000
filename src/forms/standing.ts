import { onlyAbroad } from "../places.ts";
import type { AnswerBank } from "../schema.ts";
import type { FormField } from "./extract.ts";

// Your standing answers, applied to a form's wording. A pattern in answers.yaml says which
// question it is about; it can't say which way round a form asks it ("Do you need sponsorship?"
// and "Can you work without sponsorship?" have opposite answers). So the legal yes/no facts are
// read here as facts and turned to fit the question. Wording that isn't clear goes to you.

export type Standing = { answer: string } | { unclear: string };
type Entry = AnswerBank["answers"][number];

/** A pattern counts only from the start of a word: "race" is not in "embrace". */
export function patternIn(pattern: string, text: string): boolean {
  for (const m of text.matchAll(new RegExp(pattern, "gi"))) if (m.index === 0 || !/[a-z]/i.test(text[m.index - 1])) return true;
  return false;
}

/** Asks for an account in the applicant's own words. */
export const NARRATIVE =
  /^(please )?(describe|tell us|explain|share|walk (us|me)|give (us |me )?an? example|why\b|how (do|would|have) you|what (motivat|excit|interest|draws|makes))|\b(please (describe|explain)|a time (when|you|that)|an example of|walk (us|me) through|in your own words|\w+ about a time)\b/i;

const yesNo = (a: string) => (/^(y|yes)\b/i.test(a.trim()) ? true : /^(n|no)\b/i.test(a.trim()) ? false : undefined);
const say = (yes: boolean): Standing => ({ answer: yes ? "Yes" : "No" });

/** Your answer to a plain wording of a legal question, whichever pattern you filed it under. */
const factFrom = (bank: Entry[], ...plain: string[]) => {
  for (const q of plain) {
    const hit = bank.find((a) => patternIn(a.match, q) && yesNo(a.answer) !== undefined);
    if (hit) return yesNo(hit.answer);
  }
  return undefined;
};

const NOT = /\b(fail(ed)?|refused?|denied|unwilling|not|without|never|unable|cannot|no longer|unless|except)\b|n['’]t\b/i;
/** A statement to agree to, not a question. */
const STATEMENT = /^(yes,? )?(i|by)\b|\bi (hereby )?(acknowledge|understand|agree|certify|confirm|consent)\b/i;
/** A statement about the applicant ("I am not a citizen"), which a general consent doesn't cover. */
const ABOUT_ME = /\bi('m| am| do| don['’]t| will| have (?!read|reviewed|received))\b/i;

/** Splits a label into sentences, without asides in brackets. */
const sentences = (label: string) => label.replace(/\([^)]*\)/g, " ").split(/(?<=[.?!:])(?<!\b[A-Z]\.)\s+|(?<=\.)\s+(?=(?:Do|Does|Did|Have|Has|Are|Is|Can|Could|Would|Will|What|Which|Where|When|Who|How|If|Please)\b)/).filter((x) => x.trim());

const LEGAL = /\bsponsor|\b(work|employ)|\b(18|eighteen)\b|\blegal/i;
/** "Do you agree to...?", the only kind of question a general consent answers. */
const ASKS_CONSENT = /\bdo you (hereby )?(agree|consent|acknowledge|accept|understand)\b/i;
const QUESTION = /^(do|does|did|have|has|are|is|can|could|would|will|what|which|when|where|who|how)\b/i;

/** Whether a question wants a yes or no, from its options or, in a text box, from how it is asked. */
function wantsYesNo(label: string, options: string[]): boolean {
  if (options.length) return options.some((o) => /^\W*(yes|no|true|false|i (agree|accept|acknowledge|consent|understand|confirm)|agree|accept)\b/i.test(o));
  const all = sentences(label);
  const asked = all.filter((x) => /\?\W*$/.test(x)).pop() ?? all.join(" ");
  return /(^\W*|[,:;] *|\b(whether|if) )(do|does|did|have|has|are|is|can|could|would|will)\b/i.test(asked) && !/\b(what|which|where|when|who|how|list|specify|describe|name)\b/i.test(asked);
}

function legalFact(label: string, bank: Entry[], home: string): Standing | undefined {
  const legal = sentences(label).filter((x) => LEGAL.test(x));
  // The sentence that asks counts, not the introduction before it.
  const asking = legal.filter((x) => /\?\W*$/.test(x));
  const q = (asking.length ? asking : legal).join(" ");
  if (/\b(authori[sz]|eligible|entitled|legal|lawful|permit|sponsor)/i.test(q) && onlyAbroad(label, home)) return { unclear: "working in another country" };
  const needs = () => factFrom(bank, "Will you now or in the future require sponsorship for employment visa status?");
  const allowed = () => factFrom(bank, "Are you legally authorized to work in the United States?");
  if (/\bsponsor/i.test(q)) {
    const need = needs();
    if (need === undefined) return undefined;
    const flipped = /\bwithout\b[^.?]*\bsponsor|\b(not|n['’]t) (need|require)\b/i.test(q);
    if (flipped) return NOT.test(q.replace(/\bwithout\b|\b(not|n['’]t) (need|require)\b/gi, "")) ? { unclear: "sponsorship" } : say(!need && allowed() !== false);
    return /\b(need|requir\w*|request|seek)\b/i.test(q) && !NOT.test(q) ? say(need) : { unclear: "sponsorship" };
  }
  if (/\b(authori[sz]ed|authori[sz]ation|eligible|legal(ly)?|right|permitted)\b[^.?]*\b(work|employ)|\bwork(ing)? legally\b/i.test(q)) {
    const ok = allowed();
    return ok === undefined ? undefined : NOT.test(q) ? { unclear: "work authorization" } : say(ok);
  }
  if (/\b(18|eighteen)\b[^.?]*\b(years?|age|old|older|over)\b|\b(age|over|under|least|than) (of )?(18|eighteen)\b|\blegal (working )?age\b/i.test(q)) {
    const adult = factFrom(bank, "Are you over 18?", "Are you at least 18 years of age?", "Are you over the age of 18?", "Are you of legal age?");
    if (adult === undefined) return undefined;
    const under = /\b(under|younger|below|less than|minor)\b/i.test(q);
    const over = /\b(over|older|at least|above|legal|or more)\b/i.test(q);
    return NOT.test(q) || (under && over) ? { unclear: "age" } : say(under ? !adult : adult);
  }
  return undefined;
}

/** What your answers.yaml says to this question, or undefined when it says nothing about it. */
export function standingAnswer(field: Pick<FormField, "label" | "kind" | "options">, bank: Entry[], exact: string, home = "United States"): Standing | undefined {
  const question = field.label;
  const own = bank.find((a) => a.match === exact);
  if (own) return own;
  const isConsent = (a: Entry) => patternIn(a.match, "I acknowledge and agree to the privacy policy and terms");
  if (STATEMENT.test(question)) {
    // Agreeing to a statement is covered only by an answer you gave about agreeing to things.
    const consent = bank.find((a) => patternIn(a.match, question) && isConsent(a));
    return consent && !ABOUT_ME.test(question) ? consent : undefined;
  }
  const yesNoAsked = field.kind === "checkbox" || wantsYesNo(question, field.options);
  const fact = yesNoAsked ? legalFact(question, bank, home) : undefined;
  if (fact) return fact;
  if (NARRATIVE.test(question)) return undefined;
  // "Do you have any signed agreements?" isn't a request to agree to something.
  const entries = QUESTION.test(question) && !ASKS_CONSENT.test(question) ? bank.filter((a) => !isConsent(a)) : bank;
  // The question itself comes first; what follows it is explanation.
  const hit = [sentences(question)[0] ?? "", question].map((part) => entries.find((a) => patternIn(a.match, part))).find(Boolean);
  if (hit && yesNo(hit.answer) !== undefined && !yesNoAsked) return undefined;
  if (hit && yesNo(hit.answer) !== undefined && NOT.test(question)) return { unclear: "the way this is asked" };
  // "Are you able to work weekends?" is not the work authorization question.
  if (hit && yesNo(hit.answer) !== undefined && patternIn(hit.match, "Are you legally authorized to work in the United States?")) return undefined;
  return hit;
}
