import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { type Applicant, applicantKey, judge, aboutAsker, aboutThisJob, sentStatement } from "./forms/judge.ts";
import { isAiCheck, wontFit, APPLIED_BEFORE, HISTORY_DATE, bareDate, notOffered, malformed, type Resolution, SENSITIVE, declines, ruledOutReason, exactMatch, questionKey, settle } from "./forms/resolve.ts";
import type { Llm } from "./llm/index.ts";
import { type JobRow, type Ledger, companyKey } from "./ledger.ts";
import { type FieldRecord, asField, boxOf, readFields, writeFieldsFile } from "./packets.ts";
import { escapeRegex, plainDate, shortHash } from "./util.ts";
import { ABOUT_A_JOB, jobName, listsJobs } from "./latest.ts";
import { type Workspace, loadAnswers, loadPool, writeYaml } from "./workspace.ts";

// Forms keep asking the same few things. Every question that is holding applications back is
// listed once, the ones that finish an application by themselves first; one answer releases every application that was waiting on it.

/** What long forms ask on their later steps and these answers don't settle yet, so it can be asked before a form stops on it. */
export function askAhead({ pool, bank }: Pick<Applicant, "pool" | "bank">): string[] {
  const said = bank.answers.map((a) => `${a.match}: ${a.answer.replace(/\n/g, " ")}`).join("\n");
  const employers = pool.sections.flatMap((s) => (listsJobs(s) && s.type === "experience" ? s.entries.map((e) => escapeRegex(e.org)) : []));
  const place = ["employer", "job", "work", "company", "workplace", ...employers].join("|");
  const usual: [string, RegExp][] = [
    ["why they left their last job", /leaving|\bleft\b/i],
    ["their last employer's street address, ZIP code and county", new RegExp(`(${place}).*(address|street|zip|county)|(address|street|zip|county).*(${place})`, "i")],
    ["their last supervisor's name, title, phone and email", /supervisor|manager|boss/i],
    ["the month and year they started and finished at their school", /(school|college|university|enroll|education).*(start|began|date|from)|(start|began|dates?).*(school|college|university|education)/i],
  ];
  return usual.filter(([, re]) => !re.test(said)).map(([what]) => what);
}

export interface OpenQuestion {
  id: string;
  label: string;
  /** What the form prints under it. */
  note?: string;
  kind: FieldRecord["kind"];
  /** Whether it is about a past job or a school. */
  history?: boolean;
  options: string[];
  /** How a date must be written, and the most characters an answer can have, on the strictest of these forms. */
  format?: string;
  max?: number;
  why: string;
  /** Applications waiting on it. */
  jobs: { id: string; company: string; title: string }[];
  /** How many of those wait on nothing else. */
  finishes: number;
}

export function openQuestions(ledger: Ledger): OpenQuestion[] {
  const out = new Map<string, OpenQuestion>();
  for (const row of ledger.byStatus("needs_human")) {
    const fields = (row.packet_dir && readFields(row.packet_dir)?.fields) || [];
    const open = new Set(fields.filter(isOpen).map((f) => questionOf(f, row)));
    for (const f of fields) {
      if (f.status !== "needs_human" || f.kind === "file" || isAiCheck(f)) continue;
      const key = questionOf(f, row);
      const q = out.get(key) ?? { id: shortHash(key).slice(0, 6), label: f.label, note: f.note, kind: f.kind, history: Boolean(f.history || f.section) || undefined, options: f.options ?? [], why: f.reason, jobs: [], finishes: 0 };
      // A full date also answers a form that wants only the month and year.
      if (f.format && f.format.length > (q.format?.length ?? 0)) q.format = f.format;
      if (f.max && f.max < (q.max ?? Infinity)) q.max = f.max;
      q.jobs.push({ id: row.id, company: row.company, title: row.title });
      if (open.size === 1 && open.has(key)) q.finishes++;
      out.set(key, q);
    }
  }
  return [...out.values()].sort((a, b) => b.finishes - a.finishes || b.jobs.length - a.jobs.length);
}

/** "Can you work the hours of this role?": a No here turns the application down. */
export const turnsDown = (label: string, answer: string) => /^no\b/i.test(answer) && aboutThisJob(label) && TERMS.test(label) && (!NOT_TERMS.test(label) || LIVES_THERE.test(label));
/** "Do you currently live in Greater Chicago and can you come in three days a week?" */
const LIVES_THERE = /(?:^|[.?!:]\s+)(do|are) you (currently )?(live|living|reside|located|based)\b(?!.*\b(ever|previously|unable|not|cannot|sponsor\w*|visa)\b)/i;
const TERMS = /\b(can|could|will|would|are|do) you\b[^?]{0,120}\b(able|willing|comfortable|available|meet|agree|commit|live|located|reside|commute|work|relocate|travel|attend|start)\b/i;
const NOT_TERMS = /\b(unable|not|cannot|need|require|restrict\w*|limit\w*|prevent\w*|commitments?|experience|ever|currently|previously|before|sponsor\w*|visa|accommodat\w*|relatives?|conflict)\b/i;

/**
 * Saves an answer: for every form that asks this (answers.yaml), or for one application only.
 * An answer about the employer or the posting ("Have you worked here before?", "Does this schedule suit you?") stays there.
 */
export function answerQuestion(ws: Workspace, ledger: Ledger, q: OpenQuestion, answer: string, onlyJob?: string, shared = false): void {
  // One application's own form decides what it takes.
  const row = onlyJob ? ledger.must(onlyJob) : undefined;
  const itsOwn = row?.packet_dir ? readFields(row.packet_dir)?.fields.find((f) => questionKey(f.label) === questionKey(q.label)) : undefined;
  const box = asField({ ...q, required: true, ...(itsOwn && { format: itsOwn.format, max: itsOwn.max }) });
  answer = plainDate(box.format, answer);
  if (settle(box, answer, "saved").status !== "fill" || (q.kind === "combobox" && notOffered(q, answer))) {
    throw new Error(`"${answer}" isn't one of the form's choices for "${q.label}": ${q.options.join(" / ")}`);
  }
  const problem = wontFit(box, answer);
  if (problem) throw new Error(`"${q.label}" can't take that answer: ${problem.replace("your answers say only", "you gave")}`);
  if (!onlyJob && (theirsAlone(q.label) || aboutThisJob(q.label) || bareDate(q.label) || saysTooLittle(q.label))) {
    for (const j of q.jobs) answerQuestion(ws, ledger, q, answer, j.id);
    return;
  }
  if (!row) {
    const bank = loadAnswers(ws);
    // What was printed under the question may have changed what it asked, so the next form's is weighed against this one's instead of matched.
    const match = q.note ? `${exactMatch(q.label)}$` : exactMatch(q.label);
    const note = q.note && `that form also said: ${q.note.slice(0, 500)}`;
    bank.answers = [...bank.answers.filter((a) => a.match !== match || a.note !== note), { match, answer, ...(note ? { note } : {}), ...(ABOUT_A_JOB.test(q.label) ? { latestJob: jobName(loadPool(ws)) } : {}) }];
    writeYaml(ws.answers, bank);
    // The last reading doesn't question what they said to one employer. Said to several, it may suit only one of them.
    const several = new Set(q.jobs.map((j) => companyKey(j.company))).size > 1;
    for (const j of q.jobs) answerQuestion(ws, ledger, q, answer, j.id, several);
    return;
  }
  const data = row.packet_dir ? readFields(row.packet_dir) : undefined;
  if (!row.packet_dir || !data) throw new Error(`${row.company} | ${row.title} has no form waiting on answers`);
  data.fields = data.fields.map((f) =>
    questionKey(f.label) === questionKey(q.label) ? { ...boxOf(f), status: "fill" as const, source: shared ? ("bank" as const) : ("saved" as const), value: answer } : f,
  );
  writeFieldsFile(row.packet_dir, data);
  if (row.status === "needs_human" && turnsDown(q.label, answer)) {
    ledger.setStatus(row.id, "skipped", { reason: ruledOutReason(q.label, answer), stop: "ruled_out" });
    return;
  }
  if (row.status === "needs_human" && !data.fields.some(isOpen)) ledger.setStatus(row.id, "matched", { reason: ANSWERED });
}

/**
 * Uses what you've said since: applications with nothing left open go back in line, the rest keep
 * only their open questions. Your answer to the exact question always counts. With `llm`, open
 * questions are also read again when anything you've said has changed. Returns how many went back.
 */
export async function releaseAnswered(ledger: Ledger, applicant: Applicant, llm?: Llm): Promise<number> {
  const key = (row: JobRow) => applicantKey(applicant, ledger.sentTo(row.company));
  const waiting = ledger.byStatus("needs_human").flatMap((row) => {
    const file = row.packet_dir ? readFields(row.packet_dir) : undefined;
    return file?.fields.some(isOpen) ? [{ row, file }] : [];
  });
  const decided = new Map<string, Resolved>(); // your own words, wherever this is asked
  const judged = new Map<string, Resolved>(); // read against one employer's form and posting
  const at = (row: JobRow, f: Pick<FieldRecord, "label" | "note" | "options">) => `${row.id}|${keyOf(f)}`;
  for (const { file } of waiting) {
    for (const f of file.fields.filter((f) => isOpen(f) && !f.note && !theirsAlone(f.label) && !aboutThisJob(f.label) && !bareDate(f.label) && !saysTooLittle(f.label))) {
      const own = applicant.bank.answers.find((a) => a.match === exactMatch(f.label));
      const field = asField(f);
      const r = own && settle(field, own.answer, "bank", "your answer to this question");
      if (r?.status === "fill" && !malformed(field, r.value)) decided.set(keyOf(f), r);
    }
  }
  if (llm) {
    const again = new Map(waiting.filter((w) => w.file.key !== key(w.row)).flatMap(({ row, file }) => file.fields.filter((f) => isOpen(f) && f.kind !== "file" && !HISTORY_DATE.test(f.label.trim()) && !(APPLIED_BEFORE.test(f.label) && ledger.sentTo(row.company).length) && !decided.has(keyOf(f))).map((f) => [at(row, f), { ...f, options: f.options ?? [], row }])));
    const fields = [...again.values()];
    for (let i = 0; i < fields.length; i += 25) {
      const batch = fields.slice(i, i + 25);
      const verdicts = await judge(llm, batch.map((f) => ({ ...f, label: `${f.label} [asked by ${f.row.company}]` })), applicant, "several; each question names its own", (f) => SENSITIVE.test(`${f.label} ${f.note ?? ""}`), [...new Set(batch.map((f) => f.row))].map((r) => ledger.job(r)), [...new Set(batch.map((f) => f.row.company))].map((c) => sentStatement(c, ledger.sentTo(c))));
      for (const [k, v] of verdicts.entries()) {
        const none = v.verdict === "ask" ? declines(batch[k]) : undefined;
        if (none) judged.set(at(batch[k].row, batch[k]), { status: "fill", source: "llm", value: none, because: "you haven't said, so it declines to answer" });
        // An empty LinkedIn answer can't go in a box that takes only a link.
        if (v.verdict === "answer" && !malformed(asField(batch[k]), v.value)) judged.set(at(batch[k].row, batch[k]), { status: "fill", source: v.from, value: v.value, because: v.because, rulesOut: v.rulesOut });
      }
    }
  }
  const answerTo = (row: JobRow, f: FieldRecord) => (isOpen(f) ? (decided.get(keyOf(f)) ?? judged.get(at(row, f))) : undefined);
  let released = 0;
  for (const { row, file } of waiting) {
    // Answers decided before something they said changed are dropped, and decided again when the form is next read.
    const stale = Boolean(llm) && file.key !== key(row);
    const fields = file.fields.filter((f) => !stale || isOpen(f) || (f.status === "fill" && ["saved", "identity", "file", "cover"].includes(f.source))).map((f): FieldRecord => {
      const r = answerTo(row, f);
      return r ? { ...boxOf(f), status: "fill", source: r.source, value: r.value, because: r.because } : f;
    });
    writeFieldsFile(row.packet_dir!, { ...file, fields, key: llm ? key(row) : file.key });
    const no = file.fields.flatMap((f) => {
      const r = answerTo(row, f);
      return r?.rulesOut ? [{ label: f.label, value: r.value }] : [];
    })[0];
    if (no) {
      ledger.setStatus(row.id, "skipped", { reason: ruledOutReason(no.label, no.value), stop: "ruled_out" });
      continue;
    }
    if (fields.some(isOpen)) continue;
    ledger.setStatus(row.id, "matched", { reason: ANSWERED });
    released++;
  }
  return released;
}

/** Waiting applications that would come out differently now. `look` is the settings their documents depend on. One that still has a question open waits for its answer. */
export async function changedSince(ws: Pick<Workspace, "pool" | "goal" | "coverTemplate">, look: string, ledger: Ledger, applicant: Applicant, llm: Llm): Promise<JobRow[]> {
  const waiting = ledger.byStatus("ready", "needs_human");
  await releaseAnswered(ledger, applicant, llm);
  const released = ledger.byStatus("matched").filter((r) => r.reason === ANSWERED);
  const edited = Math.max(...[ws.pool, ws.goal, ws.coverTemplate].filter((p) => existsSync(p)).map((p) => statSync(p).mtimeMs));
  const still = waiting.map((r) => ledger.must(r.id)).filter((r) => r.status === "ready" || r.status === "needs_human");
  return [...released, ...still].filter((row) => {
    if (!row.packet_dir || row.reason === ANSWERED) return true;
    const documents = join(row.packet_dir, "packet.json");
    const file = readFields(row.packet_dir);
    // Its resume is written once its questions are answered.
    if (!existsSync(documents)) return !file?.fields.some(isOpen);
    const written: string = JSON.parse(readFileSync(documents, "utf8")).look ?? look; // older ones don't say
    return written !== look || statSync(documents).mtimeMs < edited || file?.key !== applicantKey(applicant, ledger.sentTo(row.company));
  });
}

const ANSWERED = "its questions are answered now";

type Resolved = Extract<Resolution, { status: "fill" }> extends infer R ? Omit<R, "field"> : never;
const isOpen = (f: FieldRecord) => f.status === "needs_human";
const keyOf = (f: Pick<FieldRecord, "label" | "note" | "options">) => `${questionKey(f.label)}|${(f.options ?? []).join("|")}${f.note ? `|${f.note}` : ""}`;
/** Questions whose honest answer depends on which employer is asking. */
const ABOUT_EMPLOYER = /\b(work(ed|ing)?|employ(ed|ee|ment)|appl(y|ied)|interviewed|relatives?|related|family|friends?|know|referred|contractor|intern(ed)?)\b.*\b(us|here|(this|our|the) (company|employer|organi[sz]ation|firm|agency|team))\b|\b(our|this) (communit(y|ies)|products?|platform|app|customers?)\b/i;
/** A history or a tie with an employer. Asked without saying whose, it means the one asking, so its answer is never used for another. */
const TIES = /\b(former|current|previous(ly)?|past|prior|ever|before|already)\b.*\b(employees?|employed by|contractors?|interns?|interned|interviewed|appl(y|ied)|application)\b|\b(employee|employed by|interned|interviewed|appl(y|ied))\b.*\b(before|previously|ever|already|in the past|past)\b|\bre-?hire\b|\b(terminated|dismissed|discharged|fired|let go|asked to (leave|resign))\b|\brelat(ed|ives?)\b|\breferred\b|\bworked (for|at|in) (one of|any of|a|an|this|these|the)\b.*\b(location|store|branch|office|site|subsidiar\w*|affiliate|compan(y|ies)|organi[sz]ation)/i;
const theirsAlone = (label: string) => aboutAsker(label) || ABOUT_EMPLOYER.test(label) || TIES.test(label);
/** "If yes, when?", "Comments", "Years": these mean something else on every form, so an answer stays with the form that asked. */
const saysTooLittle = (label: string) => /^if\b/i.test(label.trim()) || (label.trim().split(/\s+/).length <= 3 && !/\b(you|your)\b|name|county|\bpay\b|salary|pronoun|gender|school|degree|gpa|language|phone|address|city|state|zip|country|birth|linked ?in|website|github|portfolio|skill|certif|licen|citizen|veteran|race|ethnic|disab|start date|sms|text messag|current (company|employer|title|job)/i.test(label));
/** One entry in the queue: a question asked by several employers, or one that is about this employer or this job. */
const questionOf = (f: FieldRecord, row: JobRow) => (aboutThisJob(f.label) || saysTooLittle(f.label) ? `${row.id}|` : theirsAlone(f.label) ? `${row.company}|` : "") + keyOf(f);
