import type { Pool } from "./schema.ts";

/** Clubs, volunteering and projects are listed like jobs, but a form that asks for an employer doesn't mean them. */
const NOT_A_JOB = /volunteer|leadership|activit|extracurricular|\bclubs?\b|project|community|campus|affiliation|membership|societ|athletic|\bsports?\b|student org|organi[sz]ations|^service$/i;
const A_JOB = /\b(work (experience|history|and|or)|work(?= ?[&,\/])|(?<=(and|or|[&,\/]) ?)work|employment|professional|jobs?|career|intern(ship)?s?)\b/i;
const BOTH = /&|\/|,|\band\b/i;

/** "2023 - Present", "Since March 2025", "2024 -": it hasn't ended. */
export const OPEN_ENDED = /\b(present|current(ly)?|now|ongoing|(till|to) date)\b|^\s*since\b|[-–—]\s*$/i;
/** When a role ended, as a number to sort by, or undefined for a date that can't be read. A year alone counts as its December. */
export function endOf(dates: string): number | undefined {
  if (OPEN_ENDED.test(dates)) return Infinity;
  const iso = /\b((?:19|20)\d{2})-(0[1-9]|1[0-2])\b/g; // "2025-03 - 2025-11", while "2008-12" alone is four years
  const plain = [...dates.matchAll(iso)].length > 1 ? dates.replace(iso, "$2/$1") : dates;
  const end = [...plain.matchAll(/(?:\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+|\b(\d{1,2})\/)?\b((?:19|20)\d{2})\b/gi)].pop();
  if (!end) return undefined;
  const month = end[1] ? "janfebmaraprmayjunjulaugsepoctnovdec".indexOf(end[1].toLowerCase()) / 3 + 1 : Number(end[2] ?? 12);
  return Number(end[3]) * 12 + month;
}
export const ended = (dates: string): number => endOf(dates) ?? 0;

type Section = Pool["sections"][number];
/** Whether a section lists jobs, and not clubs or volunteering: as the pool says, or else by its heading. */
export const listsJobs = (s: Section): boolean => s.type === "experience" && (s.jobs ?? (!NOT_A_JOB.test(s.heading) || (A_JOB.test(s.heading) && (BOTH.test(s.heading) || !/volunteer/i.test(s.heading)))));
/** One line of a section that mixes the two. */
const unpaid = (title: string) => /\bvolunteer\b(?! (coordinator|manager|director|services|program|recruiter|engagement))/i.test(title);

/** Every job in the pool, and no clubs or volunteering. */
export const jobsIn = (p: Pool) =>
  p.sections.flatMap((s) =>
    s.type === "experience" && listsJobs(s)
      ? s.entries.flatMap((e) => e.roles.filter((r) => !unpaid(r.title)).map((r) => ({ org: e.org, title: r.title, dates: r.dates, bullets: r.bullets.map((b) => b.text), ended: ended(r.dates) })))
      : [],
  );

/**
 * The most recent job and its employer, by the dates in the pool. "current" counts only a role that
 * hasn't ended, and "left" only one that has, so neither box is ever given the other's job.
 */
export function latestJob(p: Pool, which: "any" | "current" | "left" = "any"): { org: string; title: string } | undefined {
  const jobs = jobsIn(p);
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
