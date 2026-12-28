// What a posting pays, as a full-time year in US dollars, so that hourly and yearly figures can be compared.

const PER_YEAR: [RegExp, number][] = [[/hour/i, 2080], [/day|daily/i, 260], [/bi-?week|fortnight/i, 26], [/week/i, 52], [/semi-?month|bi-?month/i, 24], [/month/i, 12], [/year|annual/i, 1]];

/** Pay as a full-time year of it, or undefined when the posting doesn't say what period it covers. */
export function yearly(amount: unknown, period?: string): number | undefined {
  const times = PER_YEAR.find(([re]) => re.test(period ?? ""))?.[1];
  return times && Number(amount) > 0 ? Math.round(Number(amount) * times) : undefined;
}

/** No full-time year pays less than this, so a smaller figure is by the hour, the month or the season, whatever its site calls it. */
const LEAST_A_YEAR = 10_000;

/** A job's pay without figures that can't be a year's. */
export const yearsPay = <J extends { salaryMin?: number; salaryMax?: number }>(job: J): J =>
  (job.salaryMax ?? job.salaryMin ?? LEAST_A_YEAR) < LEAST_A_YEAR ? { ...job, salaryMin: undefined, salaryMax: undefined } : job;

const FIGURE = String.raw`(\d[\d,]*(?:\.\d+)?)\s?(k\b)?`;
const RANGE = new RegExp(String.raw`\$\s?${FIGURE}(?:\s*(?:-|–|—|to)\s*\$?\s?${FIGURE})?([^$]{0,30})`, "i");

/** "$207K - $285K", "$40,000" or "$18 - $22 an hour" -> yearly bounds. Anything else is left unknown. */
export function salaryRange(summary?: string): { salaryMin?: number; salaryMax?: number } {
  const m = summary?.match(RANGE);
  if (!m) return {};
  const [, low, lowK, high, highK, after] = m;
  const hourly = /^[^.;]{0,20}\b(hour|hourly|hr)\b/i.test(after);
  const amount = (v: string, k?: string) => Number(v.replace(/,/g, "")) * (hourly ? 2080 : k ? 1000 : 1);
  const lo = amount(low, lowK ?? highK);
  const hi = high ? amount(high, highK) : lo;
  return lo >= LEAST_A_YEAR && hi >= lo ? { salaryMin: lo, salaryMax: hi } : {};
}

const ABOUT_PAY = /\b(salary|pays?|wages?|compensation|hourly|per hour|an hour|per year|annually)\b/i;
/** The figure is a floor, a part of the pay, or for some other period, so it doesn't say what the job pays at most. */
const NOT_THE_TOP = /\b(commissions?|bonus(es)?|tips?|incentives?|overtime|plus|stipend|starting|starts|from|at least|minimum|depending|differential|weekly|monthly|biweekly|daily|budgets?|grants?|funding|revenue)\b|\bper (week|month|day|diem)\b|\d\+/i;

/** The most a posting's own text says it pays in a year. Undefined unless every line about pay settles it. */
export function statedPay(text: string): number | undefined {
  const lines = text.split(/\n/).filter((l) => l.includes("$") && ABOUT_PAY.test(l));
  if (lines.some((l) => NOT_THE_TOP.test(l) || (l.match(/\$/g)?.length ?? 0) > 2)) return undefined;
  const tops = lines.map((l) => salaryRange(l).salaryMax);
  return tops.length && tops.every((t) => t !== undefined) ? Math.max(...tops) : undefined;
}
