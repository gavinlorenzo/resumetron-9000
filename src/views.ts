import { checkedEmployer } from "./employer.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./config.ts";
import { FIRST_STEP } from "./apply.ts";
import { matchesWaiting } from "./sendable.ts";
import { type JobRow, type Ledger, screenOf } from "./ledger.ts";
import { knownAt } from "./network.ts";
import { readResearch } from "./outreach.ts";
import { readFields } from "./packets.ts";
import { openQuestions } from "./questions.ts";
import type { Goal } from "./schema.ts";

// What `resumetron queue` and `resumetron show` print.

const log = (s: string) => console.log(s);

const minFit = (cfg: Config, breadth: Goal["breadth"]) => (breadth === "broad" ? cfg.matching.minFitBroad : cfg.matching.minFit);
/** Applications the site refused, while the job may still be open. */
const notAccepted = (ledger: Ledger) => ledger.byStatus("failed").filter((r) => !r.reason?.startsWith("closed:"));
const droppedByAnswers = (ledger: Ledger) => ledger.byStatus("skipped").filter((r) => r.stop === "ruled_out");

/** The queue for an assistant to read: every question in full. */
export function queueData(ledger: Ledger, cfg: Config, breadth: Goal["breadth"]) {
  const { person, held } = matchesWaiting(ledger, cfg, breadth);
  const brief = (r: JobRow) => ({ id: r.id.slice(0, 8), company: r.company, title: r.title, fit: r.fit, reason: r.reason, url: r.url });
  return {
    lastRunFailed: ledger.meta("lastFailure") || undefined,
    questions: openQuestions(ledger),
    ready: ledger.byStatus("ready").map(brief),
    waitingForHumanCheck: person.map(brief),
    heldByEmployerLimit: held,
    stopped: ledger.byStatus("needs_human").filter((r) => r.stop !== "human_check").map(brief),
    notAccepted: notAccepted(ledger).map(brief),
    droppedByAnswers: droppedByAnswers(ledger).map(brief),
    turnedDown: ledger.turnedDown(minFit(cfg, breadth)).map(brief),
    ruledOut: ledger.ruledOut().map(brief),
  };
}


/** What the judge was unsure about, where the person would act on the job. */
const doubt = (ledger: Ledger, r: JobRow) => {
  const judged = /\b(verify|legitimate|legitimacy|is real|reads like|scam|different (company|employer))\b/i.test(r.reason ?? "") ? r.reason!.replace(/^screened: /, "") : undefined;
  const said = checkedEmployer(ledger, ledger.job(r))?.doubt?.report ?? judged;
  return said ? `\n            Check first: ${said.slice(0, 260)}` : "";
};

/** A site's front page is no use for finding one job. */
export const posting = (url?: string) => (url && new URL(url).pathname.length > 1 ? url : undefined);
export function printQueue(ledger: Ledger, cfg: Config, breadth: Goal["breadth"]): void {
  const line = (r: { id: string; company: string; title: string; fit: number | null }) => `  ${r.id.slice(0, 8)}  ${r.company} | ${r.title}${r.fit != null ? `  (fit ${r.fit})` : ""}`;
  let empty = true;
  const section = (title: string, lines: string[], max = 10) => {
    if (!lines.length) return;
    empty = false;
    log(`\n${title}`);
    for (const l of lines.slice(0, max)) log(l);
    if (lines.length > max) log(`  ...and ${lines.length - max} more`);
  };
  const questions = openQuestions(ledger);
  const whose = (jobs: { company: string }[]) => {
    const names = [...new Set(jobs.map((j) => j.company))];
    return `${names.slice(0, 2).join(", ")}${names.length > 2 ? ` and ${names.length - 2} more` : ""}`;
  };
  const asked = new Set(questions.flatMap((q) => q.jobs.map((j) => j.id)));
  const { queued, person, held, yours } = matchesWaiting(ledger, cfg, breadth);
  section(
    `Questions only you can answer (resumetron answer)`,
    questions.map((q) => `  ${q.id}  ${q.label.slice(0, 300)}${q.note ? ` (${q.note.slice(0, 300)})` : ""}${q.options.length ? `  [${q.options.slice(0, 6).map((o) => o.slice(0, 80)).join(" / ")}]` : q.format ? `  [${q.format}]` : q.max ? `  [at most ${q.max} characters]` : ""}  (${whose(q.jobs)}${q.finishes ? `, and the last question for ${q.finishes === q.jobs.length ? (q.finishes === 1 ? "it" : "all of them") : q.finishes}` : ""})`),
  );
  const ready = ledger.byStatus("ready");
  const started = ready.filter((r) => r.reason?.includes(FIRST_STEP));
  section("Ready for your approval (resumetron apply <id>)", ready.filter((r) => !started.includes(r)).map(line));
  section("First step filled in, with more to come (resumetron apply <id> fills in the rest and shows it to you)", started.map(line));
  section("Waiting for a person to pass the site's check (resumetron finish opens each one, filled in)", person.map(line));
  section(
    "Stopped on something else (resumetron apply <id> --handoff opens it, filled in)",
    ledger.byStatus("needs_human").filter((r) => r.stop !== "human_check" && !asked.has(r.id)).map((r) => `${line(r)}\n            ${(r.reason ?? "").slice(0, 400)}`),
  );
  section(
    "The site didn't take these (resumetron apply <id> --handoff opens one, filled in, for you to send)",
    notAccepted(ledger).map((r) => `${line(r)}\n            ${(r.reason ?? "").slice(0, 200)}`),
  );
  section(
    "Dropped because of your answers (resumetron apply <id> applies anyway)",
    droppedByAnswers(ledger).map((r) => `${line(r)}\n            ${r.reason!.slice(0, 200)}`),
  );
  section(
    "Turned down this week, but close (resumetron restore <id> applies after all)",
    ledger.turnedDown(minFit(cfg, breadth)).map((r) => `${line(r)}\n            ${(r.reason ?? "").replace(/^screened: /, "").slice(0, 200)}`),
    5,
  );
  section(
    "Left out this week for something the posting says (resumetron restore <id> if that's wrong)",
    ledger.ruledOut().map((r) => `${line(r)}\n            ${(r.reason ?? "").replace(/^gate: /, "").slice(0, 200)}`),
    5,
  );
  section("Sent, latest first", ledger.sentApplications().map((a) => `  ${a.id.slice(0, 8)}  ${a.submitted_at.slice(0, 10)}  ${a.company} | ${a.title}${a.status === "unconfirmed" ? "  (may not have arrived: the site never confirmed it)" : ""}${a.outcome && a.outcome !== "none" ? `  (${a.outcome})` : ""}`));
  section(`${cfg.submit === "auto" ? "Next to go out" : "Next to be prepared for you"} (${queued.length})`, queued.map((r) => `${line(r)}${doubt(ledger, r)}`), 5);
  if (held) log(`  ${held} more wait: the limit is ${cfg.quota.maxPerCompanyPer30Days} applications per employer in 30 days`);
  section("Good matches to finish yourself (open the link, or resumetron apply <id> --handoff)", yours.map((r) => `${line(r)}${doubt(ledger, r)}\n            ${(checkedEmployer(ledger, ledger.job(r))?.doubt ? undefined : posting(screenOf(r).employerUrl)) ?? r.url}${/myworkdayjobs\.com/.test(`${r.url} ${r.apply_url ?? ""}`) && !cfg.workday.createAccounts ? "  (Workday: Resumetron can send these once you allow accounts, see the README)" : ""}`));
  if (empty) log("Nothing is waiting for you, and nothing has been sent yet. `resumetron run` looks for jobs.");
}

export function printApplication(ledger: Ledger, id: string): void {
  const row = ledger.must(id);
  log(`${row.company} | ${row.title}\n${row.location}\n${row.url}\nstatus: ${row.status}${row.reason ? ` (${row.reason})` : ""}`);
  const sc = screenOf(row);
  if (sc.factors) log(`fit ${row.fit}: ${Object.entries(sc.factors).map(([k, v]) => `${k} ${Math.round(v * 100)}`).join(", ")}`);
  if (sc.strengths?.length) log(`strengths: ${sc.strengths.join("; ")}`);
  if (sc.gaps?.length) log(`gaps: ${sc.gaps.join("; ")}`);
  for (const g of sc.gates ?? []) log(`check: ${g}`);
  for (const w of sc.warnings ?? []) log(`warning: ${w}`);
  if (row.reposts) log(`reposted ${row.reposts} time(s)`);
  const checked = checkedEmployer(ledger, ledger.job(row));
  if (checked) log(`employer looked up on ${checked.at.slice(0, 10)}: ${checked.doubt?.report ?? (checked.trusted ? "there was a doubt, and you chose to go ahead" : "no sign that it is a fake")}`);
  const known = knownAt(ledger, row.company);
  if (known.length) log(`people you know there: ${known.map((c) => `${c.name}${c.position ? ` (${c.position})` : ""}`).join("; ")}`);
  const research = row.packet_dir ? readResearch(row.packet_dir) : undefined;
  for (const c of research?.contacts ?? []) log(`contact: ${[c.name, c.title, c.email, c.phone, c.linkedin].filter(Boolean).join(", ")}`);
  for (const o of ledger.outreachFor(row.id)) log(`wrote to: ${o.name} <${o.email}> on ${o.sent_at.slice(0, 10)}`);
  for (const c of research?.channels ?? []) log(`also at: ${c.label}: ${c.url}`);
  if (!row.packet_dir) return;
  log(`packet: ${row.packet_dir}`);
  const pj = join(row.packet_dir, "packet.json");
  if (existsSync(pj)) {
    const p = JSON.parse(readFileSync(pj, "utf8"));
    const reworded = (p.provenance ?? []).filter((b: any) => b.label === "reworded").length;
    if (p.provenance) log(`bullets: ${p.provenance.length} total, ${reworded} reworded (checked), ${p.guard?.revertedBullets?.length ?? 0} reverted to your wording`);
    if (p.readability && !p.readability.ok) log(`resume parsing: ${p.readability.problems.join("; ")}`);
    if (p.keywords) {
      const k = p.keywords;
      if (k.inPool.length) log(`in your pool but not on this resume: ${k.inPool.join(", ")}`);
      if (k.gaps.length) log(`posting terms you haven't claimed (never added for you): ${k.gaps.join(", ")}`);
    }
  }
  const filled = readFields(row.packet_dir);
  if (filled?.coverText) log(`cover letter, sent only when the employer asks for one:\n${filled.coverText.replace(/^(?=.)/gm, "    ")}`);
  for (const f of filled?.fields ?? []) {
    const v = f.status !== "fill" ? "" : f.source === "file" ? "attached when it is sent" : Array.isArray(f.value) ? f.value.join(", ") : f.value;
    log(`  [${f.status}${f.status === "fill" ? `:${f.source}` : ""}] ${f.label}${f.required ? " *" : ""}: ${v}${f.status !== "fill" ? (f.reason ? `  (${f.reason})` : "") : f.because ? `  (because: ${f.because.slice(0, 200)})` : ""}`);
  }
}
