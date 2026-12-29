import type { Config } from "./config.ts";
import { ownAddress } from "./email.ts";
import { isWorkdayUrl } from "./forms/workday.ts";
import { type JobRow, type Ledger, type ScreenDetail, employerForm, screenOf } from "./ledger.ts";
import type { Goal, Job } from "./schema.ts";
import { HttpError } from "./util.ts";

/** Whether Resumetron can send this application itself: a form it fills, or an email address the posting gives. */
export const canSend = (job: Job, cfg: Pick<Config, "email" | "workday">) =>
  (employerForm(job) && (!isWorkdayUrl(job.applyUrl) || workdayReady(cfg))) || Boolean(cfg.email?.send && ownAddress(job));

/** Nearly every employer on Workday wants an account there, so those jobs need a password and your permission to register. */
export const workdayReady = (cfg: Pick<Config, "workday">) => cfg.workday.createAccounts && Boolean(process.env[cfg.workday.passwordEnv]);

/** Workable checks for a person on every application, so these never go out by themselves. */
export const wantsPerson = (url: string) => /^https:\/\/apply\.workable\.com\//i.test(url);

/** Leaves every employer on Workday alone for a while. A longer pause already in place stays. */
export function restWorkday(ledger: Ledger, hours: number): void {
  const until = new Date(Date.now() + hours * 3_600_000).toISOString();
  if (until > (ledger.meta("workdayPausedUntil") ?? "")) ledger.setMeta("workdayPausedUntil", until);
}

/** How long Workday is left alone after it asked for fewer requests. */
export const REST_HOURS = 3;

/** One limit covers all of Workday's employers, so asking the next one after a refusal only makes it last longer. */
export function restIfRefused(ledger: Ledger, url: string, e: unknown): void {
  if (isWorkdayUrl(url) && tooMany(e)) restWorkday(ledger, REST_HOURS);
}

/** After this many human checks in a row, what waits on Workday is the person's to send. */
const GIVE_UP_AFTER = 3;

/**
 * Workday asked whether a person is there. Each time in a row it is left alone longer, up to a week.
 * Returns how many waiting applications were handed to the person because it keeps asking.
 */
export function workdayAskedForPerson(ledger: Ledger, minFit: number): number {
  const times = Number(ledger.meta("workdayHumanChecks") ?? 0) + 1;
  ledger.setMeta("workdayHumanChecks", String(times));
  restWorkday(ledger, 24 * Math.min(2 ** (times - 1), 7));
  if (times < GIVE_UP_AFTER) return 0;
  const waiting = ledger.screened(minFit).filter((r) => isWorkdayUrl(ledger.job(r).applyUrl));
  for (const row of waiting) ledger.setStatus(row.id, "needs_human", { reason: "the site asked for a human check on Workday, as it has every time lately", stop: "human_check" });
  return waiting.length;
}

/** An application went through, so Workday is letting this computer in. */
export const workdayLetIn = (ledger: Ledger) => ledger.setMeta("workdayHumanChecks", "0");

export const tooMany = (e: unknown) => e instanceof HttpError && e.status === 429;

/**
 * Whether the search leaves Workday alone: during a pause, and while applications wait there, since
 * reading postings and applying count toward the same limit. One run every two days searches it anyway.
 */
export function sparesWorkday({ ledger, cfg, goal, searchesWorkday }: { ledger: Ledger; cfg: Config; goal: Goal; searchesWorkday?: boolean }): boolean {
  if (workdayPaused(ledger)) return true;
  if (searchesWorkday) return false;
  const waiting = ledger.screened(leastFit(cfg, goal.breadth)).filter((r) => isWorkdayUrl(ledger.job(r).applyUrl) && canSend(ledger.job(r), cfg));
  return ledger.underCompanyLimit(waiting, cfg.quota.maxPerCompanyPer30Days).length > 0;
}

/** Whether this run is the one that searches Workday even while applications wait there, so they can't close that search for weeks. */
export function takesWorkdayTurn(ledger: Ledger): boolean {
  const next = ledger.meta("workdaySearchAt");
  const turn = Boolean(next) && next! <= new Date().toISOString() && !workdayPaused(ledger);
  if (!next || turn) ledger.setMeta("workdaySearchAt", new Date(Date.now() + 48 * 3_600_000).toISOString());
  return turn;
}

/** The lowest fit that counts as a good match. */
export const leastFit = (cfg: Pick<Config, "matching">, breadth: Goal["breadth"]) => (breadth === "broad" ? cfg.matching.minFitBroad : cfg.matching.minFit);

const workdayPaused = (ledger: Ledger) => (ledger.meta("workdayPausedUntil") ?? "") > new Date().toISOString();

/** Workday asked for a person or for fewer requests lately, so its jobs wait. */
export const resting = (ledger: Ledger, url: string) => isWorkdayUrl(url) && workdayPaused(ledger);

/**
 * Applications waiting to go out, best fit first: `queued` go by themselves, `person` need someone
 * to pass the site's human check, `held` are past the monthly limit for their employer, and `yours`
 * have no form Resumetron can fill in.
 */
export function matchesWaiting(ledger: Ledger, cfg: Config, breadth: Goal["breadth"]): { queued: JobRow[]; person: JobRow[]; held: number; yours: JobRow[] } {
  const rows = ledger.screened(leastFit(cfg, breadth));
  const sendable = rows.filter((r) => canSend(ledger.job(r), cfg));
  const allowed = ledger.underCompanyLimit(sendable, cfg.quota.maxPerCompanyPer30Days);
  const waits = (r: JobRow) => resting(ledger, ledger.job(r).applyUrl) || wantsPerson(ledger.job(r).applyUrl);
  const stopped = ledger.byStatus("needs_human").filter((r) => r.stop === "human_check");
  return {
    queued: allowed.filter((r) => !waits(r)),
    person: [...allowed.filter(waits), ...stopped].sort((a, b) => (b.fit ?? 0) - (a.fit ?? 0)),
    held: sendable.length - allowed.length,
    yours: rows.filter((r) => !canSend(ledger.job(r), cfg)),
  };
}

/** How much of the line can go out as it stands: ", 9 of them with every question answered, 2 with an essay still to write". */
export function formsRead(line: JobRow[]): string {
  const n = (part: ScreenDetail["formRead"]) => line.filter((r) => screenOf(r).formRead === part).length;
  const rest = [n("essays") ? `${n("essays")} with a longer answer still to write` : "", n("first step") ? `${n("first step")} with only the first step read` : ""].filter(Boolean);
  return line.length ? `, ${[`${n("all")} of them with every question answered`, ...rest].join(", ")}` : "";
}
