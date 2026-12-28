import type { Config } from "./config.ts";
import { ownAddress } from "./email.ts";
import { isWorkdayUrl } from "./forms/workday.ts";
import { type JobRow, type Ledger, type ScreenDetail, employerForm, screenOf } from "./ledger.ts";
import type { Goal, Job } from "./schema.ts";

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

/** Workday asked for a person or for fewer requests lately, so its jobs wait. */
export const resting = (ledger: Ledger, url: string) => isWorkdayUrl(url) && (ledger.meta("workdayPausedUntil") ?? "") > new Date().toISOString();

/**
 * Applications waiting to go out, best fit first: `queued` go by themselves, `person` need someone
 * to pass the site's human check, `held` are past the monthly limit for their employer, and `yours`
 * have no form Resumetron can fill in.
 */
export function matchesWaiting(ledger: Ledger, cfg: Config, breadth: Goal["breadth"]): { queued: JobRow[]; person: JobRow[]; held: number; yours: JobRow[] } {
  const rows = ledger.screened(breadth === "broad" ? cfg.matching.minFitBroad : cfg.matching.minFit);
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
