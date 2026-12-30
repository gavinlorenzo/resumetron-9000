import { OPEN_ENDED, ended, latestJob } from "../latest.ts";
import { fullState } from "../places.ts";
import type { Pool } from "../schema.ts";
import { normalize } from "../util.ts";
import type { Applicant } from "./judge.ts";

// What the resume and contact details say, and the names forms give to those facts.

export const CITY = (p: Pool) => p.contact.city;
export const placeOf = (p: Pool) => [p.contact.city, p.contact.state].filter(Boolean).join(", ") || undefined;
const PARTICLE = /^(de|del|de la|da|di|du|la|le|van|von|der|den|ter|bin|ibn|al|el|st\.?|san|mac|o)$/i;
/** First and last name without titles and credentials. How three plain words split ("Mary Ann Smith") is theirs to say. */
export function nameParts(c: { name: string; lastName?: string }): { first?: string; last?: string } {
  // "Smith, John" could be read either way round.
  if (!c.lastName && c.name.split(",").slice(1).some((p) => p.trim() && !/^\s*((jr|sr|esq|ph\.?d)\.?|i{2,3}|iv)\s*$/i.test(p) && !/^\s*[A-Z][A-Za-z]?[A-Z.]{1,6}\s*$/.test(p))) return {};
  const words = c.name.split(",")[0].trim().split(/\s+/).filter((w) => !/^(dr|mr|mrs|ms|mx|miss|prof)\.?$|^(jr|sr|ii|iii|iv|phd|md|mba|cpa|rn|pmp|esq)\.?$/i.test(w) && !/^[a-z]\.?$/i.test(w));
  if (c.lastName) return { first: c.name.replace(c.lastName, " ").trim().split(/,/)[0].split(/\s+/).filter((w) => words.includes(w)).join(" ") || words[0], last: c.lastName };
  const particle = words.findIndex((w, i) => i > 0 && PARTICLE.test(w));
  if (words.length <= 2) return { first: words[0], last: words[1] };
  // "Maria del Carmen Lopez Ruiz": the particle may belong to the first name.
  if (words.filter((w) => !PARTICLE.test(w)).length > 3) return {};
  return particle > 0 ? { first: words.slice(0, particle).join(" "), last: words.slice(particle).join(" ") } : {};
}
const linkTo = (re: RegExp) => (p: Pool) => p.contact.links.find((l) => re.test(l));

/**
 * Fields whose whole label is the name of a contact detail or a line of a resume. Nothing longer is
 * matched: "Reference email" and "Name of your current manager" mention the same words and ask about
 * someone else, so they are read as questions.
 */
export const EMAIL = (p: Pool) => p.contact.email;
export const PHONE = (p: Pool) => p.contact.phone;
/** From the degree, or from a line such as "Major: Public Policy". */
export const fieldAt = (s?: Studies) =>
  fieldOfStudy(s?.degree) ?? s?.left?.map((l) => l.match(/^\s*(?:major(?:ed)? in\s|(?:major|field of study)\s*:)\s*([^,;()]+)/i)?.[1].trim()).find(Boolean);
export const studied = (p: Pool) => fieldAt(school(p));
type Detail = [string, (p: Pool) => string | undefined];
export const BACKGROUND: Detail[] = [
  // The most recent role (pools list newest first) and school.
  ["(current or (previous|most recent|last)|most recent) (job )?title", (p) => latestJob(p)?.title],
  ["(previous|last) (job )?title", (p) => latestJob(p, "left")?.title],
  ["current (job )?title", (p) => latestJob(p, "current")?.title],
  ["(current or (previous|most recent|last)|most recent) (employer|company)( name)?", (p) => latestJob(p)?.org],
  ["previous (employer|company)( name)?", (p) => latestJob(p, "left")?.org],
  ["(who is )?(your )?current or previous employer", (p) => latestJob(p)?.org],
  ["current (employer|company)( name)?", (p) => latestJob(p, "current")?.org],
  ["(school|university|college)( name| attended)?|name of (school|university|college)", (p) => school(p)?.school],
  // The degree you're studying for answers a plain "Degree" field; what you've attained answers the rest.
  ["degree", (p) => { const s = school(p); return s && !unfinishedDegree(s) ? degreeLevel(s.degree) : undefined; }],
  ["discipline|major|(field|area) of study", studied],
  ["(highest )?((level of )?education|education level|level of education)( completed| attained| achieved| obtained)?|highest (degree|education)( level)?( completed| earned| obtained| attained)?|(what )?degree (have you |you have )?(earned|obtained|completed)", attained],
];
/** The box for an apartment or suite, as `normalize` leaves its label: "Apartment, suite, unit, etc.", "Apt/Unit #". */
const UNIT_BOX = "(street )?address (line )?2|(apartment|apt|suite|ste|unit)( (apartment|apt|suite|ste|unit|building|floor|or|and|etc|number|no|line 2))*( ?#)?";
export const isUnitBox = (label: string) => new RegExp(`^(${UNIT_BOX})( optional)?$`).test(normalize(label));
const CONTACT: Detail[] = [
  ["(full |legal |full legal |first and last |first last |candidate |applicant )?name|name first and last|first (and )?last", (p) => p.contact.name],
  ["(legal |preferred )?(first|given) name( legal| preferred)?|preferred name", (p) => nameParts(p.contact).first],
  ["(legal )?(last|family) name( legal)?|surname", (p) => nameParts(p.contact).last],
  ["(primary |personal |contact |preferred )?e ?mail( address| id)?", EMAIL],
  ["country phone code|phone country code|country code", (p) => p.contact.country],
  ["(primary |personal |contact |preferred |best |home )?(phone|telephone|mobile|cell|cell phone|mobile phone|contact)( phone)? number|(primary |personal |home )?(phone|telephone|mobile|mobile phone|cell phone)", PHONE],
  ["(link to |url (of|to|for) )?linked ?in(( or)? (profile|url|link|address|page|account))*", linkTo(/linkedin/i)],
  ["(the )?(link|url|address) (of|to|for) (the |your )?linked ?in\\b.{0,60}", linkTo(/linkedin/i)],
  ["(please )?(provide|enter|share|include|add|paste|what is|what s)\\b.{0,40}\\blinked ?in\\b.{0,60}", linkTo(/linkedin/i)],
  ["(link to |url (of|to|for) )?github( profile)?( url| link| address| page)?", linkTo(/github/i)],
  ["(online )?portfolio( or website| website)?( url| link)?|(personal )?(website|site)( or portfolio)?( url| link)?|other (website|link)s?( url)?", (p) => p.contact.links.find((l) => !/linkedin/i.test(l))],
  ["city and state|city state|(current )?location( city)?|where are you (currently )?(located|based)", placeOf],
  ["(current |home )?city", CITY],
  // Split address forms: line 1 is the street; line 2 (apartment, suite) only if your address has one.
  [UNIT_BOX, (p) => streetParts(p.contact.address)[1]],
  ["address line 1|street( address)?( line 1)?", (p) => streetParts(p.contact.address)[0]],
  ["(home |mailing |current |full )?address", (p) => p.contact.address],
  ["(current |home )?state|province|state (or )?(province|region)", (p) => fullState(p.contact.state)],
  ["zip|(zip|postal|zip postal|zip or postal) code", (p) => p.contact.zip],
  ["country( of residence)?", (p) => p.contact.country],
];
const WHOLE = [...BACKGROUND, ...CONTACT].map(([re, value]) => [new RegExp(`^(${re})$`), value] as const);

/** What a field that only names a detail asks for: "What is your full legal name? *" is "full legal name". */
export function fieldFor(label: string): ((p: Pool) => string | undefined) | undefined {
  const name = normalize(label.replace(/\([^)]*\)/g, " ")).replace(/^(please )?((enter|provide|type|add|select) )?(what is |what s )?(the |your )?/, "").replace(/ (required|optional)$/, "");
  return WHOLE.find(([re]) => re.test(name))?.[1];
}

/** "School" and "Company" under a title are filled from the latest entry of the resume, whatever the title says. */
export const fillsFromResume = (label: string): boolean => BACKGROUND.some(([, value]) => value === fieldFor(label));

/** Which contact detail a box wants, if it names one. `plain` when its label says nothing more ("Phone", not "Reference phone"). Whose it is depends on the block it stands in. */
export function asksForContact(label: string): { kind: string; plain: boolean } | undefined {
  if (/linked ?in|github|portfolio|website|\blinks?\b|country (phone )?code|line 2|apartment|\b(apt|suite|unit)\b/i.test(label)) return undefined;
  const detail = fieldFor(label);
  if (detail ? !CONTACT.some(([, value]) => value === detail) : label.split(" ").length > 4 || !/\b(name|phone|telephone|mobile|e-?mail|address|street|city|state|zip|postal|contact)\b/i.test(label)) return undefined;
  const kinds: [RegExp, string][] = [
    [/\b(first|given)\b(?!.*\blast\b)/i, "first name"], [/\b(last|family) name|surname/i, "last name"], [/e-?mail/i, "email"], [/phone|mobile|cell|contact/i, "phone"], [/name/i, "name"],
    [/zip|postal/i, "zip"], [/location|located|based/i, "location"], [/city/i, "city"], [/address|street/i, "street"], [/country/i, "country"], [/state|province/i, "state"],
  ];
  const kind = kinds.find(([re]) => re.test(label))?.[1];
  return kind ? { kind, plain: Boolean(detail) } : undefined;
}

/** "Honors Bachelor of Arts" -> "Bachelor's Degree", the way degree dropdowns name levels. */
export function degreeLevel(degree?: string): string | undefined {
  if (!degree) return undefined;
  const d = degree.toLowerCase().replace(/\./g, "");
  if (/\bph\.?\s?d\b|doctor of philosophy|doctorate/.test(d)) return "Doctor of Philosophy (Ph.D.)";
  if (/\bm\.?b\.?a\b|business administration/.test(d) && /master|m\.?b\.?a/.test(d)) return "Master of Business Administration (M.B.A.)";
  if (/\bj\.?d\b|juris doctor/.test(d)) return "Juris Doctor (J.D.)";
  if (/master|\bm\.?(a|s|sc|eng|pp|pa|sw|ed|ph|fa|div|ha|arch|lis|sn)\b\.?/.test(d)) return "Master's Degree";
  if (/bachelor|\bb\.?(a|s|sc|eng|fa)\b\.?/.test(d)) return "Bachelor's Degree";
  if (/associate|\ba\.?(a|s)\b\.?/.test(d)) return "Associate's Degree";
  return degree;
}

/** "Bachelor of Science in Cybersecurity" -> "Cybersecurity". */
export const fieldOfStudy = (degree?: string) =>
  (degree?.match(/\bin ([^,(]+)/i) ?? degree?.match(/\bof (?!(?:arts|science|fine arts|applied science)\b)([^,(]+)/i) ??
    // "Bachelor of Arts, Public Policy", "Bachelor of Science (Biology)"
    degree?.match(/\bof (?:fine |applied )?(?:arts|science)s?\s*[,:(–-]\s*([^,()]+)/i) ??
    // "B.A. Communication"
    degree?.match(/^(?:[BM]\.?\s?[AS]c?\.?|BBA|MBA|BFA|MFA|Ph\.?D\.?|(?:Bachelor|Master|Associate)(?:'s|s)?(?: degree)?),?\s+(?!of\b|in\b|degree\b)([^,(]+)/i))?.[1].trim();

const MONTHS = "January February March April May June July August September October November December".split(" ");

/** A start or end month or year on a form's education block, from the date in your pool: "Aug 2023 - May 2027". */
export function educationDate(label: string, date?: string): string | undefined {
  if (!date) return undefined;
  const ends = date.split(/\s*[-–—]\s*/);
  const part = /^(school: )?(start|from)/i.test(label.trim()) ? (ends.length > 1 ? ends[0] : undefined) : ends[ends.length - 1];
  if (!part) return undefined;
  if (/year/i.test(label)) return part.match(/\b(19|20)\d{2}\b/)?.[0];
  const m = part.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/i)?.[1].toLowerCase();
  return m && MONTHS.find((x) => x.toLowerCase().startsWith(m));
}

/** "2023 - Present", "Expected May 2027", or an end that isn't past yet: not finished. A bare year counts once it is over. */
export const inProgress = (date: string, now = new Date()) => {
  if (OPEN_ENDED.test(date) || /expected|anticipated|in progress/i.test(date)) return true;
  const end = date.match(/(?:\b([a-z]{3})[a-z]*\.?,?\s+|\b(\d{1,2})\/)?(\d{4})\s*$/i);
  if (!end) return false;
  const named = MONTHS.findIndex((m) => m.toLowerCase().startsWith(end[1]?.toLowerCase() ?? "-"));
  const month = named >= 0 ? named : end[2] ? Number(end[2]) - 1 : 11;
  return new Date(Number(end[3]), month + 1, 1) > now;
};

/** "Coursework toward a B.A. (90 credits)": they left without the degree. */
export interface Studies { degree: string; date: string; left?: string[]; right?: string[] }
const detailsOf = (e: Studies) => [...(e.left ?? []), ...(e.right ?? [])].join(" ");
/** Words in a degree line that say it isn't finished. */
const UNFINISHED = /\b(expected|in progress|pursuing|studying|student|candidate|candidacy|abd|all but dissertation|current\w*|not (yet )?(finished|completed?|done|earned)|unfinished|incomplete|partial|dropped|working (on|towards?))\b/i;
const unfinishedDegree = (e: Studies) =>
  UNFINISHED.test(e.degree.replace(/\bstud(y|ies)\b|\bstudent (affairs|development|services|personnel)\b/gi, "")) || /\babd\b|\ball but dissertation\b|\b(doctoral|ph\.?d\.?) candidate\b/i.test(detailsOf(e)) ||
  /\b(not (completed?|finished|awarded|conferred|earned)|incomplete|unfinished|did not (finish|complete|graduate)|didn['’]t (finish|complete|graduate)|no degree|non-?degree|withdr[ae]w\w*|left (school|early|studies)|courses?|coursework|credits?|toward|studied|studies toward|attended|some college|partial)\b/i.test([e.degree, e.date].join(" ")) ||
  /\b(not (completed|finished|awarded|earned)|did not (finish|complete|graduate)|no degree|withdr[ae]w\w*|(degree|program) (incomplete|unfinished))\b/i.test(detailsOf(e));

/** "60 credits completed" beside a degree: it may be all they did there, so only they can say whether they finished. */
export const maybeUnfinished = (e: Studies) => /\b\d{1,2} (\w+ )?credits?\b/i.test(detailsOf(e));

export const LEVELS = [/^associate/i, /^bachelor/i, /^master/i, /^(doctor|juris)/i];

/** The highest degree finished, or "Some College" while the only one is in progress. */
export function attained(p: Pool, now = new Date()): string | undefined {
  const entries = p.sections.flatMap((s) => (s.type === "education" ? s.entries : []));
  const level = (degree: string) => LEVELS.findIndex((re) => re.test(degree));
  const done = entries.filter((e) => !inProgress(e.date, now) && !unfinishedDegree(e)).map((e) => degreeLevel(e.degree)!);
  // A degree it can't place could be the highest, so it doesn't guess.
  if (done.some((d) => level(d) < 0 && !/certificat|diploma|high school|\bged\b/i.test(d))) return undefined;
  if (entries.some((e) => !inProgress(e.date, now) && !unfinishedDegree(e) && maybeUnfinished(e))) return undefined;
  if (done.length) return done.reduce((best, d) => (level(d) > level(best) ? d : best));
  // Someone studying for a higher degree has one already, which their background leaves out.
  return entries.length && !entries.some((e) => level(degreeLevel(e.degree) ?? "") >= 2) ? "Some College" : undefined;
}

/** The highest finished degree they gave, unless their own background shows it is still unfinished: people name the one they are studying for. */
export function statedDegree({ pool, goal }: Pick<Applicant, "pool" | "goal">): NonNullable<Applicant["goal"]>["eligibility"]["degree"] {
  const said = goal?.eligibility.degree ?? null;
  const at = ["associate", "bachelor", "master", "doctorate"].indexOf(said ?? "");
  const same = pool.sections.flatMap((s) => (s.type === "education" ? s.entries : [])).filter((e) => at >= 0 && LEVELS[at].test(degreeLevel(e.degree) ?? ""));
  return same.length && same.every((e) => inProgress(e.date) || unfinishedDegree(e)) ? null : said;
}

export const school = (p: Pool) => {
  // The latest by its dates; of two that can't be told apart, the one listed first.
  const all = p.sections.flatMap((s) => (s.type === "education" ? s.entries : []));
  return all.length ? all.reduce((a, b) => (ended(b.date) > ended(a.date) ? b : a)) : undefined;
};

/**
 * "7440 Main St, Apt 2, Springfield, IL 62704" -> street and (if present) the unit. A full
 * one-line address otherwise goes into a street-only field whole, duplicating city and zip.
 */
export function streetParts(address?: string): [string | undefined, string | undefined] {
  if (!address) return [undefined, undefined];
  const parts = address.split(",").map((s) => s.trim()).filter(Boolean);
  const unit = parts.find((p, i) => i > 0 && /^(apt|apartment|suite|ste|unit|#|fl|floor)\b\.?/i.test(p));
  return [parts[0], unit];
}
