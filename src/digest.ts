import { copyFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./config.ts";
import { type JobRow, type Ledger, companyKey, screenOf } from "./ledger.ts";
import { type Checking, employerDoubt } from "./employer.ts";
import { fitFrom } from "./match.ts";
import type { Mailbox } from "./mailbox.ts";
import { knownAt } from "./network.ts";
import { type Research, readResearch, summaryTo, unproven } from "./outreach.ts";
import { type Packet, packetIn } from "./packets.ts";
import type { Job } from "./schema.ts";
import { errorMessage } from "./util.ts";
import { posting } from "./views.ts";

// One email a day: the best jobs that need a person to apply, with everything that helps, and what went out.

/** Jobs in one email. More than a handful is noise. */
const BEST = 5;
const HOURS_BETWEEN = 20;
/** The judge wasn't sure the job is real, so it isn't among the most promising. */
export const DOUBTFUL = /\b(verify|legitimate|legitimacy|is real|reads like|scam|commission|different (company|employer))\b/i;

interface DigestCtx extends Checking {
  cfg: Config;
  ledger: Ledger;
  mailbox?: Mailbox;
  name: string;
  log: (s: string) => void;
  prepare: (job: Job) => Promise<Packet>;
  rejectIfClosed: (job: Job) => Promise<string | undefined>;
}

/** Its score as judged: a job someone asked for by name is put first with a 100 it didn't earn. */
const fitOf = (row: JobRow, cfg: Config) => {
  const { factors } = screenOf(row);
  return factors && row.fit === 100 ? fitFrom(factors as Parameters<typeof fitFrom>[0], cfg.matching.weights) : (row.fit ?? 0);
};
/** How good a match it is, with a job close to what they are after ahead of one they could merely do. */
const worth = (row: JobRow, cfg: Config) => fitOf(row, cfg) + 40 * (screenOf(row).factors?.goals ?? 0.5);

export async function sendDigest(ctx: DigestCtx, waiting: JobRow[]): Promise<void> {
  const { cfg, ledger, mailbox, log } = ctx;
  const last = ledger.meta("digestAt") ?? "";
  if (!mailbox || (last && Date.now() - Date.parse(last) < HOURS_BETWEEN * 3_600_000)) return;
  const best: { row: JobRow; packet?: Packet }[] = [];
  const employers = new Set<string>();
  for (const row of [...waiting].sort((a, b) => worth(b, cfg) - worth(a, cfg))) {
    if (best.length >= BEST) break;
    if (fitOf(row, cfg) < cfg.outreach.minFit || screenOf(row).emailed || employers.has(companyKey(row.company)) || DOUBTFUL.test(row.reason ?? "") || unproven(ledger, row)) continue;
    const job = ledger.job(row);
    if (await ctx.rejectIfClosed(job)) continue;
    const { held, later } = await employerDoubt(ctx, job).catch((): Awaited<ReturnType<typeof employerDoubt>> => ({ later: true })); // out of tokens for this run
    if (held || later) continue;
    const packet = (row.packet_dir ? packetIn(row.packet_dir, ctx.name) : undefined) ?? (await ctx.prepare(job).catch((e) => void log(`  no resume for ${row.company} in the daily email: ${errorMessage(e)}`)));
    if (packet && !row.packet_dir) ledger.setStatus(row.id, row.status, { stop: row.stop ?? undefined, packet_dir: packet.dir });
    best.push({ row: ledger.must(row.id), packet });
    employers.add(companyKey(row.company));
  }
  if (!best.length) return; // nothing to act on is not worth an email
  const sent = ledger.sentApplications().filter((a) => a.submitted_at > (last || new Date(Date.now() - 86_400_000).toISOString()));
  const named = (a: { company: string; title: string }) => `- ${a.company.trim()}: ${a.title.trim()}`;
  const [arrived, unsure] = [sent.filter((a) => ledger.must(a.id).status === "submitted"), sent.filter((a) => ledger.must(a.id).status !== "submitted")];
  const attachments = best.flatMap(({ row, packet }) => {
    if (!packet) return [];
    // Five files called "Resume.pdf" can't be told apart.
    const as = (path: string, what: string) => {
      const copy = join(packet.dir, `${row.company.replace(/[^\p{L}\p{N}]+/gu, "_").slice(0, 40)}_${what}.pdf`);
      copyFileSync(path, copy);
      return copy;
    };
    return [as(packet.resumePath, "Resume"), ...(packet.coverPath ? [as(packet.coverPath, "Cover_Letter")] : [])];
  });
  const subject = `${best.length} job${best.length === 1 ? "" : "s"} worth applying to: ${best.map((b) => b.row.company.trim()).join(", ")}`.slice(0, 150);
  const text = [
    ...best.map(({ row, packet }, i) => `${i + 1}. ${describe(cfg, ledger, row, packet)}`),
    ...(arrived.length ? [`Already sent for you, so there is nothing to do:\n${arrived.map(named).join("\n")}`] : []),
    ...(unsure.length ? [`These may not have arrived, because the site never confirmed them. Look for a confirmation email before you apply again:\n${unsure.map(named).join("\n")}`] : []),
  ].join("\n\n----------\n\n");
  await mailbox.send({ to: summaryTo(cfg), subject, text, attachments });
  for (const { row } of best) ledger.setScreen(row.id, { ...screenOf(row), emailed: true });
  ledger.setMeta("digestAt", new Date().toISOString());
  log(`Daily email sent: ${best.length} job(s) to apply to, ${sent.length} application(s) already sent.`);
}

/** Everything known about one job that helps someone apply to it. */
function describe(cfg: Config, ledger: Ledger, row: JobRow, packet?: Packet): string {
  const job = ledger.job(row);
  const known = screenOf(row);
  const research: Research = (row.packet_dir && readResearch(row.packet_dir)) || { contacts: [], channels: [] };
  const written = new Set(ledger.outreachFor(row.id).map((o) => o.email.toLowerCase()));
  const money = (n: number) => `$${n.toLocaleString("en-US")}`;
  const pay = job.salaryMin || job.salaryMax ? `${[...new Set([job.salaryMin, job.salaryMax].filter((n) => n != null))].map(money).join(" to ")} a year` : "";
  const list = (title: string, items: string[]) => (items.length ? `${title}:\n${items.map((i) => `- ${i}`).join("\n")}` : "");
  const people = [
    ...research.contacts.map((c) => [`${c.name}${c.title ? `, ${c.title}` : ""}`, c.email && `${c.email}${written.has(c.email.toLowerCase()) ? " (already written to)" : ""}`, c.phone, c.linkedin].filter(Boolean).join(" | ")),
    ...knownAt(ledger, row.company).map((c) => `You know ${c.name}${c.position ? `, ${c.position}` : ""}${c.url ? ` | ${c.url}` : ""}`),
  ];
  return [
    `${row.title.trim()} at ${row.company.trim()}\n${[job.location, pay, job.postedAt && `posted ${job.postedAt.slice(0, 10)}`, `fit ${fitOf(row, cfg)} of 100`].filter(Boolean).join(" | ")}`,
    `Apply here: ${row.stop === "human_check" ? row.apply_url : (posting(known.employerUrl) ?? row.url)}${row.stop === "human_check" ? "\nThe site checks for a person, which is why it wasn't sent for you." : ""}`,
    list("Why it fits", known.strengths ?? []),
    list("Check or prepare for", [...(known.gaps ?? []), ...(known.gates ?? []), ...(known.warnings ?? [])]),
    list("People to contact", people),
    list("Also listed at", research.channels.slice(0, 3).map((c) => `${c.label}: ${c.url}`)),
    packet ? `Attached: a resume written for this job${packet.coverPath ? ", and a cover letter" : ""}.` : "",
    job.description ? `About the job:\n${job.description.replace(/\s+/g, " ").slice(0, 700).replace(/\s\S*$/, "")}...` : "",
  ].filter(Boolean).join("\n\n");
}
