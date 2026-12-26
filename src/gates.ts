import type { Eligibility, Job } from "./schema.ts";
import { escapeRegex } from "./util.ts";

// Hard requirements read from the posting by code, not left to the model's judgment:
// sponsorship, citizenship, clearance, years of experience, degree, and language.
// A gate rejects a job only when the posting clearly requires something the job seeker's
// eligibility (goal.yaml) says they lack. When their side is unknown, the requirement is
// noted for screening instead. Every decision keeps the sentence it came from.

interface GateHit {
  gate: "sponsorship" | "citizenship" | "clearance" | "years" | "degree" | "language";
  quote: string;
  detail: string;
}

interface GateResult {
  reject: GateHit | null;
  /** Requirements found that the seeker's eligibility doesn't settle. */
  unknown: GateHit[];
}

const NUMBERS = "one two three four five six seven eight nine ten".split(" ");
/** "Five years" and "five (5) years" are read as "5 years". */
const YEARS_IN_WORDS = new RegExp(String.raw`\b(${NUMBERS.join("|")})(?:\s*\(\d+\))?(?=\s*(?:(?:-|–|to|or)\s*(?:\d{1,2}|${NUMBERS.join("|")})\s*)?(?:\+|plus|or more)?\s*years?\b)`, "gi");

/** Clauses of the posting: sentence parts split at "but", "however", and semicolons, so a negation in one doesn't cancel another. */
function clauses(text: string): string[] {
  return text
    .replace(YEARS_IN_WORDS, (_, word: string) => String(NUMBERS.indexOf(word.toLowerCase()) + 1))
    .split(/(?<=[A-Za-z0-9]{2}[.!?])\s+|\n+/)
    .flatMap((s) => s.split(/;|\s+but\s+|\s+however,?\s+/i))
    .map((s) => s.trim())
    .filter(Boolean);
}

const EEO = /regardless of|without regard to|equal (employment )?opportunity|protected (veteran|class)|national origin|discriminat/i;
const NEGATED = /\b(no|not|without|n't|never|nor|isn't|aren't|optional)\b/i;
/** "A bachelor's degree is not required", "no degree needed". */
const NOT_NEEDED = /\b(not|n['’]t|never)\b[^.,]{0,15}\b(required?|requirement|necessary|needed|need|mandatory)\b|\bno\b[^.,]{0,25}\b(degree|diploma|experience)\b[^.,]{0,15}\b(required|necessary|needed)\b/i;
const SOFT = /\b(prefer(red|ably)?|nice to have|a plus|bonus|ideally|desired|desirable|helpful|(strong|big|huge|definite|major) plus|pluses|advantage(ous)?|beneficial|a benefit|welcomed?|encouraged|an asset|valued|appreciated)\b/i;

/** A line that opens the next part of a posting: "Requirements", "What we offer:". */
const NEXT_PART = /^(?![-•*·])[^.!?]{1,60}:$|^(?![-•*·])(key |minimum |basic |required |essential |core |your |the |our |job |position )*(requirements?|qualifications?|must.haves?|responsibilities|duties|skills|education|experience|benefits|perks|compensation|pay|salary|schedule|hours|location|what you|who you|what we|why |about |how to apply|additional)\b[^.!?]{0,40}$/i;
/** The posting without its lists of what would only be nice to have, which say so once, in the title above them. */
function withoutPreferred(text: string): string {
  let preferred = false;
  return text
    .split("\n")
    .filter((raw) => {
      const line = raw.trim();
      const title = line.length <= 60 && !/^[-•*·]|[.!?]$|\d/.test(line);
      if (title && SOFT.test(line) && !/\b(minimum|required|requirements? (and|&))\b/i.test(line) && (/:$/.test(line) || /\b(qualifications?|requirements?|skills?|experience|education|nice to haves?|bonus( points)?|pluses)\b/i.test(line) || /^(highly |strongly )?(preferred|desired|desirable|nice to have|a plus|bonus)$/i.test(line))) preferred = true;
      else if (NEXT_PART.test(line)) preferred = false;
      return !preferred;
    })
    .join("\n");
}

/** First clause matching `re` that isn't negated (when `neg`) or EEO boilerplate. */
function find(cls: string[], re: RegExp, opts: { neg?: boolean; soft?: boolean } = {}): string | null {
  for (const c of cls) {
    const m = c.match(re);
    if (!m) continue;
    if (EEO.test(c)) continue;
    if (opts.neg !== false && NEGATED.test(c.slice(0, m.index! + m[0].length + 25).replace(/\b(unable|not able|cannot|can't|won't|will not)\b/gi, ""))) continue;
    if (opts.soft !== false && SOFT.test(c)) continue;
    return c.length > 240 ? `${c.slice(0, 237)}...` : c;
  }
  return null;
}

const NO_SPONSOR =
  /\b(unable|not able|cannot|can ?not|can't|won't|will not|does not|do not|doesn't|don't|is not able)\b[^.]{0,40}\b(sponsor|sponsorship)\b|\bno (visa )?sponsorship\b|\bsponsorship (is )?not (available|offered|provided)\b|\bwithout (the need for |requiring )?(current or future )?(visa )?sponsorship\b/i;
const CITIZEN = /\b(u\.?s\.? citizen(ship)?|united states citizen(ship)?|us citizens? only|citizenship (is )?required|must be a citizen)\b/i;
const CITIZEN_OR_PR = /\b(citizens? or (lawful )?(permanent residents?|green card)|permanent residents?|green card)\b/i;
const OR_AUTHORIZED = /\bor\b[^.]{0,40}\b(authori[sz]ed|eligible|legally able|authori[sz]ation) to work\b/i;
const CLEARANCE = /\b(ts\/sci|top secret|secret|security|public trust|dod|government)\s+(security\s+)?clearance\b|\bclearance\b[^.]{0,30}\b(ts\/sci|top secret|secret)\b/i;
const OBTAIN = /\b(ability|able|eligib\w*|willing\w*)\b[^.]{0,80}\b(obtain|get|receive|be granted|secure|pass|clearance)\b|\bobtain\b/i;
/** "An active clearance or the ability to obtain one" is met by the second half. */
const OR_OBTAIN = /\bor\b[^.]{0,40}\b(ability|able|eligib\w*|willing\w*)\b/i;
const ACTIVE = /\b(active|current|existing|hold|holds|possess)\b/i;
/** Not an age ("18 years old") or time in school ("4 years of college"). */
const YEARS = /\b(\d{1,2})\s*\+?\s*(?:-|to|–)?\s*(?:\d{1,2}\s*)?(?:\+\s*)?years?\b(?!\s*(?:old|or older|and older|of age|of (?:\w+ )?(?:college|university|school|education|study|coursework))\b)[^.]{0,50}\b(experience|exp\.)\b/i;
const REQUIRED = /\b(require[ds]?|requirement|minimum|at least|must|need|needs|necessary|qualifications)\b/i;
const DEGREE: [RegExp, number][] = [
  [/\b(ph\.?d|doctorate|doctoral degree)\b/i, 4],
  [/\b(master'?s|mba|mpa|mpp|graduate degree)\b|\bm\.[sa]\.|\bm[as]\/m[as]\b|\bm[as]c? (degree|in)\b/i, 3],
  [/\b(bachelor'?s|undergraduate degree|four-year degree)\b|\bb\.[sa]\.|\bb[as]\/b[as]\b|\bb[as]c? (degree|in)\b/i, 2],
  [/\b(associate'?s)\b/i, 1],
  [/\b(high school|ged)\b/i, 0],
];
/** "Currently enrolled in a Bachelor's program" is met by a student, not by a graduate. */
const STUDYING = /\b(enrolled|enrollment|pursuing|working (on|toward)|student|undergraduates?|sophomore|junior|senior year|in progress|expected graduation|progress toward)\b/i;
const DEGREE_LEVEL: Record<NonNullable<Eligibility["degree"]>, number> = { none: 0, associate: 1, bachelor: 2, master: 3, doctorate: 4 };
/** Someone else's degree: "help our MBA students register", "faculty who hold a PhD". */
const OTHERS_DEGREE = /\b(our|with|for|to|assist|help|support) ([a-z]+ ){0,2}(mba|ph\.?d\.?|doctoral|master'?s|bachelor'?s|degree) (students?|candidates?|programs?|faculty)\b|\b(faculty|professors?|staff|physicians|clients|colleagues|team members|scientists|researchers) (who|that) (hold|have)\b/i;
const EQUIVALENT = /\b((or|an) equivalent|equivalent combination|equivalent (work |professional )?experience|or (related|relevant) experience|in lieu of)\b/i;
const LANGUAGES = "spanish french german mandarin chinese cantonese japanese korean portuguese italian arabic russian hindi urdu vietnamese tagalog polish dutch hebrew farsi persian turkish greek swahili haitian creole somali ukrainian bengali punjabi gujarati tamil telugu amharic asl".split(" ").concat("american sign language", "sign language");
const LANG_REQ = new RegExp(
  String.raw`\b(fluen(t|cy)|proficien(t|cy)|bilingual|native|business-level|conversational|written and (spoken|verbal))\b[^.]{0,40}\b(${LANGUAGES.join("|")})\b|\b(${LANGUAGES.join("|")})\b[^.]{0,30}\b(fluen(t|cy)|proficien(t|cy)|required|is a must)\b`,
  "i",
);

/** Reads a posting's hard requirements against what the seeker said about themselves. */
const WEAK = /\b(conversational|basic|beginner|elementary|limited|some|learning)\b/i;
/** The languages someone works in, each with the level their background gives it: "Spanish" -> "Spanish (conversational)". */
export const withLevels = (languages: string[], background: string): string[] =>
  languages.map((l) => {
    const near = WEAK.test(l) ? undefined : background.match(new RegExp(`\\b${escapeRegex(l)}\\b[^,;.\\n]{0,15}?${WEAK.source}|${WEAK.source} ${escapeRegex(l)}\\b`, "i"))?.[0].match(WEAK)?.[0];
    return near ? `${l} (${near.toLowerCase()})` : l;
  });

export function checkGates(job: Pick<Job, "title" | "description">, el: Eligibility): GateResult {
  const cls = clauses(withoutPreferred(job.description));
  const all = clauses(job.description);
  const hits: { hit: GateHit; conflict: boolean | null }[] = [];

  const noSponsor = find(all.filter((c) => !/\bsponsorships? (from|by|of)\b|\bsponsor (events?|teams?|programs?)\b/i.test(c)), NO_SPONSOR, { neg: false, soft: false });
  if (noSponsor) hits.push({ hit: { gate: "sponsorship", quote: noSponsor, detail: "the employer won't sponsor a visa" }, conflict: el.needsSponsorship });

  const citizen = find(all.filter((c) => !OR_AUTHORIZED.test(c)), CITIZEN);
  if (citizen) {
    const prOk = CITIZEN_OR_PR.test(citizen);
    hits.push({
      hit: { gate: "citizenship", quote: citizen, detail: prOk ? "requires US citizenship or permanent residency" : "requires US citizenship" },
      conflict: el.usCitizen === null ? null : prOk ? (el.usCitizen ? false : null) : !el.usCitizen,
    });
  }

  const clearance = find(cls.filter((c) => !/:$/.test(c)), CLEARANCE); // "Security Clearance:" is a heading
  if (clearance && !/\b(not required|no clearance)\b/i.test(clearance)) {
    const obtainable = OR_OBTAIN.test(clearance) || (OBTAIN.test(clearance) && !ACTIVE.test(clearance.replace(/\bactive\b(?=[^.]{0,30}\bobtain)/i, "")));
    const has = el.clearance;
    const conflict =
      has === null ? null : has === "active" ? false : obtainable ? (has === "eligible" ? false : el.usCitizen === false ? true : null) : true;
    hits.push({ hit: { gate: "clearance", quote: clearance, detail: obtainable ? "must be able to obtain a security clearance" : "requires an active security clearance" }, conflict });
  }

  const OURS = /\bcombined\b|\b(our|the) (team|company|firm|staff|founders?|organization)\b|\bwe (have|bring|offer)\b|\b(our |the )?(clients?|customers?|patients?|partners?) (must|should|need to|have|has|with|bring)\b|^with (more than |over |nearly |almost )?\d+\+? years\b[^,]*, (?!you\b|candidates?\b|applicants?\b)/i;
  const yearClauses = cls.map((c) => ({ c, m: c.match(YEARS) })).filter((x) => x.m && REQUIRED.test(x.c) && !NOT_NEEDED.test(x.c) && !SOFT.test(x.c) && !EEO.test(x.c) && !OURS.test(x.c));
  // Postings list several paths ("a Bachelor's and 5 years, or a Master's and 2") and years for single
  // skills. Only the easiest one can turn someone away; the rest are for the model to weigh.
  const least = Math.min(...cls.flatMap((c) => (OURS.test(c) ? [] : /\bno (prior |previous )?experience\b/i.test(c) ? [0] : [c.match(YEARS)].flatMap((m) => (m ? [Number(m[1])] : [])))));
  const years = yearClauses[0];
  if (years?.m) {
    const need = Number(years.m[1]);
    const orDegree = /\bor\b/i.test(years.c) && DEGREE.some(([re]) => re.test(years.c)); // "a bachelor's degree or 4 years of experience"
    const have = el.yearsExperience;
    // Postings overstate years; two short is still worth a try, three short isn't.
    const next = cls[cls.indexOf(years.c) + 1] ?? "";
    const eitherOr = (orDegree && !/\band\b/i.test(years.c)) || /\bsubstitut\w*|\bin lieu of\b/i.test(`${years.c} ${next}`); // a degree alone is enough, so the model weighs it
    const conflict = have === null || eitherOr || (need >= have + 3 && (orDegree || least < have + 3)) ? null : need >= have + 3;
    if (need >= 2) hits.push({ hit: { gate: "years", quote: years.c.slice(0, 240), detail: `asks for ${need}+ years of experience` }, conflict });
  }

  // "Bachelor's degree required. High school diploma accepted with experience."
  const lessWillDo = cls.some((c) => /\b(high school|ged)\b.*\b(accepted|considered|sufficient)\b/i.test(c));
  for (const c of lessWillDo ? [] : cls) {
    if (!/\b(degree|diploma)\b|\b(ph\.?d|mba|doctorate)\b/i.test(c) || !REQUIRED.test(c) || NOT_NEEDED.test(c) || SOFT.test(c) || EQUIVALENT.test(c) || STUDYING.test(c) || OTHERS_DEGREE.test(c)) continue;
    if (/\bor\b/i.test(c) && YEARS.test(c)) continue; // "a master's degree or 2 years of experience": the model weighs the choice
    // "Bachelor's or Master's degree required" is met by the lower one.
    const level = Math.min(...DEGREE.filter(([re]) => re.test(c)).map(([, n]) => n));
    if (level === 0) break;
    if (level === Infinity) continue;
    const conflict = el.degree === null ? null : DEGREE_LEVEL[el.degree] < level;
    hits.push({ hit: { gate: "degree", quote: c.slice(0, 240), detail: `requires a ${["", "associate", "bachelor's", "master's", "doctoral"][level]} degree` }, conflict });
    break;
  }

  // A language in the title is the job ("Dutch Speaking Content Moderator"), so the title counts as the requirement.
  const titleLang = new RegExp(String.raw`\b(${LANGUAGES.join("|")})\b[^,|/]{0,12}\b(speak(ing|er)?|bilingual)\b|\bbilingual\b|\b(${LANGUAGES.join("|")})\s+(content|customer|support|moderator|translator|interpreter|reviewer|agent|representative)\b`, "i").test(job.title);
  const titleNamesOne = titleLang && LANGUAGES.some((l) => new RegExp(`\\b${l}\\b`, "i").test(job.title));
  const lang = (titleNamesOne ? job.title : null) ?? find(cls.filter((c) => !/\benglish\b[^.]{0,20}\bor\b|\bor\b[^.]{0,20}\benglish\b/i.test(c)), LANG_REQ, { neg: true });
  if (lang) {
    const named = LANGUAGES.filter((l) => new RegExp(`\\b${l}\\b`, "i").test(lang));
    const known = el.languages.map((l) => l.toLowerCase());
    // "Must be bilingual" isn't met by a language they call conversational.
    const spoken = known.filter((k) => named.some((l) => k.includes(l)));
    const tooLittle = spoken.length > 0 && spoken.every((k) => WEAK.test(k)) && /\b(bilingual|fluen\w*|native|proficien\w*|professional)\b/i.test(lang);
    const conflict = !named.length ? null : tooLittle ? true : known.length ? !named.some((l) => known.some((k) => k.includes(l) || l.includes(k))) : null;
    hits.push({ hit: { gate: "language", quote: lang, detail: `requires ${named.join(" or ") || "another language"}` }, conflict });
  }

  return {
    reject: hits.find((h) => h.conflict === true)?.hit ?? null,
    unknown: hits.filter((h) => h.conflict === null).map((h) => h.hit),
  };
}
