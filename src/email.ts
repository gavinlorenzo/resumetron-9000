import { domainOf, lookalike, sentFrom, siteName } from "./domains.ts";
import { unfinished } from "./guard.ts";
import { companyKey } from "./ledger.ts";
import type { Mailbox, OutboundMessage } from "./mailbox.ts";
import type { Job } from "./schema.ts";

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
/** The sentence is about applying... */
const APPLYING = /\b(resum[eé]s?|résumés?|cvs?|cover letters?|letters? of interest|to apply|how to apply|apply (by|via|at|to|with)|applications? (to|by|via|at|materials?)|your application|(interested|qualified) (candidates|applicants|parties|individuals))\b/i;
/** ...and says to send it there. */
const SEND = /\b(send|submit|e-?mail(ed|ing)?|forward|apply|sent|submitted)\b/i;
/** Addresses given for another reason, or that ask people not to write. */
const OTHER_REASON =
  /\b(accommodat\w*|accessib\w*|disabilit\w*|assistance|not|don['’]t|never|no longer|cannot|can['’]t|unsolicited|discard\w*|ignored?|disregard\w*|deleted|rejected|agenc(y|ies)|recruiters?|vendors?|current (employees?|staff)|internal|portal|online|website|web ?site|cop(y|ied)|cc|questions?|inquir\w*|enquir\w*|concerns?|issues?|problems?|trouble|difficult\w*|help|status|report\w*|fraud\w*|scams?|fake|phishing|suspicious|verify|legitima\w*|privacy|personal (data|information)|delete|unsubscribe|opt out)\b/i;

const FOR_OTHERS = /refugee|asylee|newcomer|veteran|military|\bvet(s|[-_.]?(jobs|careers|hiring))\b|volunteer|second.?chance|formerly incarcerated|agencies|vendor|supplier/i;
const EQUAL_OPPORTUNITY = /equal.(employment.)?opportunity|regardless of|without regard|protected veteran|veteran status/i;

/**
 * Whether the words around an address say it is for one group of people, or for other companies: an ordinary
 * application sent there reaches the wrong office. An employer with such a word in its own name is left out of this.
 */
export const forOthers = (words: string, company = ""): boolean => {
  const said = words.replace(/@[\w.-]+/g, " ");
  return FOR_OTHERS.test(said) && !EQUAL_OPPORTUNITY.test(said) && !FOR_OTHERS.test(company);
};

/**
 * The address a posting asks applications to be sent to, if it plainly asks for one. An application
 * sent anywhere else is lost and still looks sent, so any doubt leaves the job to the person.
 */
export function applyByEmailAddress(job: Pick<Job, "description"> & { company?: string }): string | null {
  // An address's own dots don't end a sentence: only a mark followed by a space does.
  const sentences = job.description.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
  for (const [i, s] of sentences.entries()) {
    const found = s.match(EMAIL) ?? [];
    const addr = found[0]?.replace(/\.$/, "");
    // Two addresses in a sentence have two purposes, and which is which is a person's call.
    if (!addr || found.length > 1 || /no-?reply|donotreply|privacy|accommodation|accessibility|security|abuse|fraud|legal/i.test(addr.split("@")[0])) continue;
    const above = sentences[i - 1] ?? "";
    const heading = above.length < 60 && !/[.!?]$/.test(above) ? above : "";
    if (forOthers(`${heading} ${s}`, job.company)) continue;
    // "Need an accommodation? Email hr@..." gives the reason one sentence earlier.
    if (OTHER_REASON.test(`${sentences[i - 1] ?? ""} ${s}`.replace(EMAIL, " "))) continue;
    const words = s.replace(EMAIL, " ");
    if (/\bappl\w+ for (benefits|assistance|unemployment|a loan)\b/i.test(words)) continue;
    if (APPLYING.test(words) && (SEND.test(words) || /^how to apply\b/i.test(words))) return addr;
  }
  return null;
}

const OWN_RULES = /\bsubject\b|reference (number|code)|job (code|id|number)/i;
const MORE_TO_SEND = /\b(references|(writing|work|code|design) samples?|samples of|portfolio|transcripts?|salary|compensation|pay (requirements?|expectations?)|certificat\w*|licen[sc]es?|headshot|photo|video|availability|questionnaire|application form|answers? to|short (essay|paragraph|statement))\b/i;

/** The posting wants its own subject line, or more than a resume and letter: a person sends that one. */
export function hasSendInstructions(job: Pick<Job, "description">): boolean {
  const lines = job.description.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
  const at = lines.findIndex((l) => l.includes(applyByEmailAddress(job) ?? "\n"));
  return OWN_RULES.test(job.description) || (at >= 0 && MORE_TO_SEND.test(lines.slice(Math.max(0, at - 6), at + 7).join("\n")));
}

export function applicationEmail(job: Job, name: string, coverText: string | undefined, resumePath: string, coverPath?: string): OutboundMessage {
  const text = coverText
    ? coverText
    : `Dear ${job.company} Hiring Team,\n\nPlease find my resume attached for the ${job.title} position. Thank you for your consideration.\n\nSincerely,\n${name}`;
  return {
    to: applyByEmailAddress(job)!,
    subject: `Application: ${job.title} - ${name}`,
    text,
    attachments: [resumePath, ...(coverPath ? [coverPath] : [])],
  };
}

/** Whether a failed send plainly never reached the mail server, or was refused by it: no connection, no sign-in, or an error reply. A timeout proves nothing. */
export const neverLeft = (e: unknown): boolean => {
  const { code, responseCode } = (e ?? {}) as { code?: unknown; responseCode?: unknown };
  return ["EAUTH", "EDNS", "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "EENVELOPE"].includes(String(code)) || (typeof responseCode === "number" && responseCode >= 400);
};

/** Every message to an employer goes out through here: text with a placeholder left in it is never sent. */
export async function sendToEmployer(mailbox: Mailbox, m: OutboundMessage, job: Pick<Job, "title" | "company">): Promise<string> {
  const blank = unfinished(m.text, [job.title, job.company]);
  if (blank) throw new Error(`the message to ${m.to} was not sent: it has unfinished text ("${blank.slice(0, 80)}")`);
  return mailbox.send(m);
}

/** Where to email an application, when the address is on the employer's own domain. On a job site, anyone can post any address, so others are left to the person. */
export const ownAddress = (job: Pick<Job, "description" | "company">): string | null => {
  const to = applyByEmailAddress(job);
  // Initials are too easy to come by for an address nobody has checked.
  return to && sentFrom(to, job.company, true) && !lookalike(domainOf(to), job.company) && companyKey(job.company).replace(/ /g, "").startsWith(siteName(domainOf(to))) ? to : null;
};
