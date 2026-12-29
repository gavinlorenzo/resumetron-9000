import { hasAiInstructions } from "./posting.ts";
import { salaryRange } from "./pay.ts";
import type { Job } from "./schema.ts";

// Signs that a posting is a scam, a ghost job, or not what it seems. Each signal quotes what
// triggered it. Scam signals reject the job; the rest are shown to you and to screening,
// because each has innocent explanations on its own.

interface Signals {
  /** Reasons to never apply: the posting asks for money or looks like a known scam pattern. */
  severe: string[];
  /** Worth knowing before you apply. */
  warn: string[];
}

const quote = (text: string, re: RegExp): string | null => {
  const m = text.match(re);
  if (!m) return null;
  const start = Math.max(0, m.index! - 40);
  return `"${text.slice(start, m.index! + m[0].length + 40).replace(/\s+/g, " ").trim()}"`;
};

const NEGATED = /\b(never|not|no|nor|won'?t|will not|does ?n[o']?t|do not|don'?t|without|neither|beware|scams?|fraud\w*)\b/i;
/** The part of the match's sentence that comes before it. */
const sentenceBefore = (text: string, at: number) => text.slice(Math.max(0, at - 200), at).split(/[.!?\n]/).pop() ?? "";

const SCAM: [RegExp, string][] = [
  // The applicant has to be the one paying: "base pay at $14 an hour for training" and "we will pay for training" are not this.
  // Neither are duties: "you will purchase supplies for training events", "employees must cover shifts during training".
  [/\b(must|needs? to|have to|required to|asked to|responsible for|(you|candidates?|applicants?|agents?|employees?|hires?) will|you'll)\s+(first |also |then )?(pay(ing)?|purchas(e|ing)|buy(ing)?|cover(ing)?)\b(?! you\b)(?! (supplies|materials|shifts?|equipment|food|items|classes|sessions?|desks?|phones?)\b)[^.]{0,40}\b(training|starter kit|registration|background check)\b(?! (events?|sessions?|programs?|classes|rooms?|participants?|desks?|tables?|areas?)\b)(?![^.]{0,40}\b(reimburs|provided|covered|paid for by))/i, "asks you to pay for something to start"],
  [/\b(pay|charged?|charges|refundable|requires? an?|there is an?|\$ ?\d+)\b[^.]{0,30}\b(application|registration|processing|onboarding|placement) fee\b|\b(application|registration|processing|onboarding|placement) fee\b[^.]{0,30}(\brequired|\brefundable|\$ ?\d|\bmust be paid|\bapplies)/i, "charges an application or placement fee"],
  [/\b(mail|send|email|receive)\b[^.]{0,30}\b(check|cheque)\b[^.]{0,30}\b(deposit|cash)\b|\b(check|cheque)\b[^.]{0,60}\b(gift cards?|send (back|the (rest|remainder)))\b/i, "involves depositing checks: a common fake-job scam"],
  // Moving money is the scam; a fintech job that mentions gift cards or crypto as products is not.
  [/\b(pay|send|buy|purchase|reimburs\w*|deposit)\b(?![^.]{0,60}\b(invoices?|vendors?|suppliers?|customers?|clients?|employees?|rewards?|payroll)\b)[^.]{0,30}\b(gift cards?|via wire|by wire|wire transfers?|western union|moneygram|bitcoin|crypto(currency)?)\b|\b(gift cards?|bitcoin|western union|moneygram)\b[^.]{0,30}\b(to (us|the company|your (manager|supervisor))|as payment|for (supplies|equipment))\b/i, "asks you to move money by gift card, wire, or crypto"],
  [/\b(reship(ping)?|package forwarding|receive packages at (your|their) home)\b/i, "package reshipping: a common fake-job scam"],
];

/** A real posting is for one job. "Flexible Remote Data Entry Jobs" and "Data Entry Typist Jobs From Home" are how fake ones are titled, often under a real company's name. */
const AD_TITLE = /\b(data entry|typing|typist|telecommute|work from home|remote)\b.*\bjobs\b|\bjobs\b.*\b(from home|remote|part[- ]time)\b/i;
const TYPING = /\b(data entry|typing|typist)\b/i;
/** Data entry pays about half this. Fake listings promise it. */
const TOO_GOOD = 70_000;

const WARN: [RegExp, string][] = [
  [/\b(you|employees?|must|your own|own expense)\b[^.]{0,30}\b(pay for|purchase|buy)\b[^.]{0,40}\b(certification|equipment|software license|uniform)\b(?![^.]{0,40}\b(reimburs|provided|covered|paid for by))/i, "may ask you to buy something for the job"],
  [/\bpackage inspection\b[^.]{0,60}\b(home|remote)\b/i, "package inspection from home: often a fake job"],
  [/\b(commission[- ]only|100% commission|uncapped commission(?! plus)|unlimited earning potential|be your own boss)\b/i, "commission-only or income-opportunity language"],
  [/\b(recruit (others|your own team|friends)|build your (own )?team of|multi-?level|network marketing|downline)\b/i, "multi-level marketing language"],
  [/\b(our client(?![\s/]*(candidate|journey|success|base|services?|experience|support|teams?|relations))|on behalf of (our|a|an) (client|partner)|staffing (agency|firm)|recruiting (agency|firm)|third[- ]party recruiter)\b/i, "posted by a staffing agency for an unnamed employer"],
  [/\b(bank (account|routing) (number|details|information)|social security number|\bssn\b|copy of (your )?(driver'?s license|passport))\b(?![^.]{0,60}\b(after|upon|once)\b[^.]{0,30}\b(offer|hire))/i, "asks for bank or identity details up front"],
  [/[\w.+-]+@(gmail|yahoo|hotmail|outlook|aol|icloud|proton(mail)?)\.(com|me)\b/i, "applications go to a personal email address"],
  [/\b(no interview (necessary|needed|required)|hired on the spot|start (today|immediately) (and|with) (earn|make))\b/i, "promises hiring without the usual steps"],
];

// "Performance-based earning potential with no cap" on a contract is commission-only work that doesn't say so.
const CONTRACTOR = /\bindependent contractors?\b|\b1099\b|\bself-employed\b|\bhost agency\b/i;
const NO_SET_PAY = /\b(performance|commission|results)[- ]based (earnings?|income|pay|compensation)\b|\b(no cap on|uncapped|unlimited) (your )?(earnings?|income|commissions?)\b|\bcommission[- ](only|based)\b|\bhost agency\b/i;

/** What an application form says when it's a sales pitch and not a job, quoted; null for a real job. */
export function notAJob(formText: string): string | null {
  return quote(formText, /\b(this|our|the) (independent )?business opportunity\b|\b(this is (a|an) )?(100% commission|commission[- ]only)\b|\b(start|own|run) your own (travel )?(business|agency)\b/i);
}

/** Easy remote work that fake employers advertise, as the start of a word in the title. */
export const CLERK_WORK = ["data entry", "typing", "typist", "clerk", "administrative assistant", "admin assistant", "virtual assistant", "customer service", "customer support", "call center", "phone support", "chat support", "technical support", "bookkeep", "receptionist"];
/** Real employers hire a few typists at a time. */
const MANY_TYPISTS = 8;
const MANY_CLERKS = 5;
/** Remote clerk work rarely pays this much for a full-time year. */
const CLERK_PAY = 24 * 2080;

export const isClerkTitle = (title: string) => CLERK_WORK.some((w) => title.toLowerCase().includes(w));
const isClerkWork = (job: Job) => job.remote && isClerkTitle(job.title);

/**
 * Fake employers advertise the same easy remote job under many names, for good pay. That shows only across an employer's
 * listings. Job sites also carry fake ones under real names, so its own board and those copies are looked at apart.
 */
export function fakeListings(job: Job, listings: Job[]): string | undefined {
  if (!isClerkWork(job)) return undefined;
  const alike = [...new Map(listings.filter((j) => isClerkWork(j) && j.autoApplicable === job.autoApplicable).map((j) => [j.title.trim().toLowerCase(), j])).values()];
  const typists = alike.filter((j) => TYPING.test(j.title)).length;
  if (typists >= MANY_TYPISTS) return `the employer advertises ${typists} different remote typing jobs, as fake ones do`;
  const pay = alike.flatMap((j) => j.salaryMin ?? salaryRange(j.description).salaryMin ?? []).sort((a, b) => a - b);
  const usual = pay[Math.floor(pay.length / 2)];
  if (typists >= 2 && pay.length >= MANY_CLERKS && usual >= CLERK_PAY) return `the employer advertises ${alike.length} different remote clerk jobs, typing among them, for about $${Math.round(usual / 2080)} an hour, as fake ones do`;
  return undefined;
}

// US places that require a pay range in job postings (as of 2026). Matched against the job's location.
const PAY_TRANSPARENCY = [
  ["california", "ca"], ["colorado", "co"], ["new york", "ny"], ["washington", "wa"], ["illinois", "il"], ["maryland", "md"],
  ["minnesota", "mn"], ["hawaii", "hi"], ["vermont", "vt"], ["massachusetts", "ma"], ["new jersey", "nj"], ["rhode island", "ri"],
  ["district of columbia", "dc"], ["jersey city", ""], ["cleveland", ""], ["columbus", ""], ["toledo", ""],
];

const PAY = /[$€£]\s?\d|\b\d{2,3},?\d{3}\s?(-|–|to)\s?\$?\d|\b(salary|pay|compensation|wage)( range| rate)?:?\s*(\$|usd|\d{2,3},\d{3})|\b\d+(\.\d+)?\s?\/\s?(hr|hour)\b/i;

/** Whether the job's location is somewhere that requires posting a pay range. */
export function payTransparencyPlace(location: string): string | null {
  const loc = ` ${location.toLowerCase().replace(/[^a-z]+/g, " ")} `;
  if (/ washington d c /.test(loc) || / washington dc /.test(loc)) return "district of columbia";
  for (const [name, abbr] of PAY_TRANSPARENCY) {
    if (loc.includes(` ${name} `)) return name;
    // Two-letter codes only after a comma ("Seattle, WA"), so "in" or "or" never count.
    if (abbr && new RegExp(`,\\s*${abbr}\\b`, "i").test(location)) return name;
  }
  return null;
}

/** Nobody should send a home address and phone number to an employer that won't give its name. */
const UNNAMED = /^(company |employer )?(confidential|anonymous|undisclosed|name withheld)( (company|employer|client|listing|posting|search))?$/i;

/** Reads a posting for warning signs. `reposts` is how many times the same job reappeared under a new listing. */
export function postingSignals(job: Job, reposts = 0): Signals {
  const text = `${job.title}\n${job.description}`;
  const severe: string[] = [];
  if (UNNAMED.test(job.company.trim())) severe.push(`the employer doesn't give its name: "${job.company}"`);
  // Only a copy on a job site: a posting on the employer's own board is theirs, whatever its title.
  if (!job.autoApplicable) {
    if (AD_TITLE.test(job.title)) severe.push(`its title advertises jobs in general, as fake remote listings do: "${job.title}"`);
    else if (TYPING.test(job.title) && (job.salaryMin ?? salaryRange(job.title).salaryMin ?? 0) >= TOO_GOOD) severe.push(`pays far more than typing work does: "${job.title}"`);
  }
  const warn: string[] = [];
  for (const [re, why] of SCAM) {
    const m = text.match(re);
    // "We never charge application fees" is an anti-scam notice, not a scam.
    if (!m || NEGATED.test(sentenceBefore(text, m.index!))) continue;
    severe.push(`${why}: ${quote(text, re)}`);
  }
  if (CONTRACTOR.test(text) && !PAY.test(text)) {
    const q = quote(text, NO_SET_PAY);
    if (q) severe.push(`contract work that names no pay, only earnings that depend on results: ${q}`);
  }
  for (const [re, why] of WARN) {
    const q = quote(text, re);
    if (q) warn.push(`${why}: ${q}`);
  }
  const place = payTransparencyPlace(job.location);
  if (place && job.salaryMin === undefined && job.salaryMax === undefined && !PAY.test(job.description) && job.description.length > 400) {
    warn.push(`no pay range in this listing, though ${place} requires one (it may be on the employer's own careers page)`);
  }
  if (reposts >= 2) warn.push(`reposted ${reposts} times: possibly a ghost job or a role that's hard to fill`);
  if (job.description.length < 300 && !["adzuna", "preview"].includes(job.source)) warn.push("very short posting with few details");
  if (hasAiInstructions(job.flags)) warn.push("the posting contains hidden text or instructions aimed at AI software");
  return { severe, warn };
}
