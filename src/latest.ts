import type { Pool } from "./schema.ts";

/** Clubs, volunteering and projects are listed like jobs, but a form that asks for an employer doesn't mean them. */
const NOT_A_JOB = /volunteer|leadership|activit|extracurricular|\bclubs?\b|project|community|campus|affiliation|membership|societ|athletic|\bsports?\b|student org|organi[sz]ations|^service$/i;
const A_JOB = /\b(work (experience|history|and|or)|work(?= ?[&,\/])|(?<=(and|or|[&,\/]) ?)work|employment|professional|jobs?|career|intern(ship)?s?)\b/i;
const BOTH = /&|\/|,|\band\b/i;

const MONTHS = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ");
/** When a role ended, as a number to sort by. "Present" comes last of all; a year alone counts as its December. */
export function ended(dates: string): number {
  if (/present|current|now|ongoing/i.test(dates)) return Infinity;
  const end = dates.split(/\s*[-–—]\s*|\s+to\s+/).pop() ?? "";
  const year = Number(end.match(/\b(19|20)\d{2}\b/)?.[0] ?? 0);
  const month = MONTHS.indexOf(end.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/i)?.[1].toLowerCase() ?? "dec");
  return year * 12 + month;
}

type Section = Pool["sections"][number];
/** Whether a section lists jobs, and not clubs or volunteering: as the pool says, or else by its heading. */
export const listsJobs = (s: Section): boolean => s.type === "experience" && (s.jobs ?? (!NOT_A_JOB.test(s.heading) || (A_JOB.test(s.heading) && (BOTH.test(s.heading) || !/volunteer/i.test(s.heading)))));
/** One line of a section that mixes the two. */
const unpaid = (title: string) => /\bvolunteer\b(?! (coordinator|manager|director|services|program|recruiter|engagement))/i.test(title);

/**
 * The most recent job and its employer, by the dates in the pool. "current" counts only a role that
 * hasn't ended, and "left" only one that has, so neither box is ever given the other's job.
 */
export function latestJob(p: Pool, which: "any" | "current" | "left" = "any"): { org: string; title: string } | undefined {
  const jobs = p.sections.flatMap((s) =>
    s.type === "experience" && listsJobs(s)
      ? s.entries.flatMap((e) => e.roles.filter((r) => !unpaid(r.title)).map((r) => ({ org: e.org, title: r.title, ended: ended(r.dates) })))
      : [],
  );
  // An earlier title at the employer they are still with is no previous job.
  const still = new Set(jobs.filter((r) => r.ended === Infinity).map((r) => r.org));
  const roles = which === "any" ? jobs : jobs.filter((r) => (which === "current" ? r.ended === Infinity : !still.has(r.org)));
  const last = roles.reduce<(typeof roles)[number] | undefined>((a, b) => (a && a.ended >= b.ended ? a : b), undefined);
  return last && { org: last.org, title: last.title };
}

/** A question about one past job ("Your latest job: Reason for Leaving"). Its answer holds only until they have a newer job. */
export const ABOUT_A_JOB = /^(your latest job|job \d+):|\breason for leaving\b|\b(current|previous|latest|last|most recent) (supervisor|manager)\b/i;

export function jobName(p: Pool): string | undefined {
  const j = latestJob(p);
  return j && `${j.title} at ${j.org}`;
}
