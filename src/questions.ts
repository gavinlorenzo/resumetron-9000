import { type Applicant, applicantKey, judge } from "./forms/judge.ts";
import { AI_CHECK, type Resolution, SENSITIVE, ruledOutReason, exactMatch, questionKey, settle } from "./forms/resolve.ts";
import type { Llm } from "./llm/index.ts";
import type { Ledger } from "./ledger.ts";
import { type FieldRecord, readFields, writeFieldsFile } from "./packets.ts";
import { shortHash } from "./util.ts";
import { type Workspace, loadAnswers, writeYaml } from "./workspace.ts";

// Forms keep asking the same few things. Every question that is holding applications back is
// listed once, most common first; one answer releases every application that was waiting on it.

export interface OpenQuestion {
  id: string;
  label: string;
  options: string[];
  why: string;
  /** Applications waiting on it. */
  jobs: { id: string; company: string; title: string }[];
}

export function openQuestions(ledger: Ledger): OpenQuestion[] {
  const out = new Map<string, OpenQuestion>();
  for (const row of ledger.byStatus("needs_human")) {
    for (const f of (row.packet_dir && readFields(row.packet_dir)?.fields) || []) {
      if (f.status !== "needs_human" || AI_CHECK.test(f.label)) continue;
      const key = keyOf(f);
      const q = out.get(key) ?? { id: shortHash(key).slice(0, 6), label: f.label, options: f.options ?? [], why: f.reason, jobs: [] };
      q.jobs.push({ id: row.id, company: row.company, title: row.title });
      out.set(key, q);
    }
  }
  return [...out.values()].sort((a, b) => b.jobs.length - a.jobs.length);
}

/** Saves an answer: for every form that asks this (answers.yaml), or for one application only. */
export function answerQuestion(ws: Workspace, ledger: Ledger, q: OpenQuestion, answer: string, onlyJob?: string): void {
  if (!onlyJob) {
    const bank = loadAnswers(ws);
    const match = exactMatch(q.label);
    bank.answers = [...bank.answers.filter((a) => a.match !== match), { match, answer }];
    writeYaml(ws.answers, bank);
    return;
  }
  const row = ledger.must(onlyJob);
  const data = row.packet_dir ? readFields(row.packet_dir) : undefined;
  if (!row.packet_dir || !data) throw new Error(`${row.company} | ${row.title} has no form waiting on answers`);
  data.fields = data.fields.map((f) =>
    questionKey(f.label) === questionKey(q.label) ? { label: f.label, kind: f.kind, required: f.required, options: f.options, status: "fill" as const, source: "saved" as const, value: answer } : f,
  );
  writeFieldsFile(row.packet_dir, data);
}

/**
 * Uses what you've said since: applications with nothing left open go back in line, the rest keep
 * only their open questions. Your answer to the exact question always counts. With `llm`, open
 * questions are also read again when anything you've said has changed. Returns how many went back.
 */
export async function releaseAnswered(ledger: Ledger, applicant: Applicant, llm?: Llm): Promise<number> {
  const key = applicantKey(applicant);
  const waiting = ledger.byStatus("needs_human").flatMap((row) => {
    const file = row.packet_dir ? readFields(row.packet_dir) : undefined;
    return file?.fields.some(isOpen) ? [{ row, file }] : [];
  });
  const decided = new Map<string, Resolved>();
  for (const { file } of waiting) {
    for (const f of file.fields.filter(isOpen)) {
      const own = applicant.bank.answers.find((a) => a.match === exactMatch(f.label));
      const r = own && settle({ rtId: "", label: f.label, kind: f.kind, required: f.required, options: f.options ?? [] }, own.answer, "bank", "your answer to this question");
      if (r?.status === "fill") decided.set(keyOf(f), r);
    }
  }
  if (llm) {
    const again = new Map(waiting.filter((w) => w.file.key !== key).flatMap(({ row, file }) => file.fields.filter((f) => isOpen(f) && f.kind !== "file" && !decided.has(keyOf(f))).map((f) => [keyOf(f), { ...f, options: f.options ?? [], employer: row.company }])));
    const fields = [...again.values()];
    for (let i = 0; i < fields.length; i += 25) {
      const batch = fields.slice(i, i + 25);
      const verdicts = await judge(llm, batch.map((f) => ({ ...f, label: `${f.label} [asked by ${f.employer}]` })), applicant, "several; each question names its own", (label) => SENSITIVE.test(label));
      for (const [k, v] of verdicts.entries()) if (v.verdict === "answer") decided.set(keyOf(batch[k]), { status: "fill", source: v.from, value: v.value, because: v.because, rulesOut: v.rulesOut });
    }
  }
  let released = 0;
  for (const { row, file } of waiting) {
    const fields = file.fields.map((f): FieldRecord => {
      const r = isOpen(f) ? decided.get(keyOf(f)) : undefined;
      return r ? { label: f.label, kind: f.kind, required: f.required, options: f.options, status: "fill", source: r.source, value: r.value, because: r.because } : f;
    });
    writeFieldsFile(row.packet_dir!, { ...file, fields, key: llm ? key : file.key });
    const no = file.fields.flatMap((f) => (isOpen(f) && decided.get(keyOf(f))?.rulesOut ? [{ label: f.label, value: decided.get(keyOf(f))!.value }] : []))[0];
    if (no) {
      ledger.setStatus(row.id, "skipped", { reason: ruledOutReason(no.label, no.value) });
      continue;
    }
    if (fields.some(isOpen)) continue;
    ledger.setStatus(row.id, "matched", { reason: "its questions are answered now" });
    released++;
  }
  return released;
}

type Resolved = Extract<Resolution, { status: "fill" }> extends infer R ? Omit<R, "field"> : never;
const isOpen = (f: FieldRecord) => f.status === "needs_human";
const keyOf = (f: Pick<FieldRecord, "label" | "options">) => `${questionKey(f.label)}|${(f.options ?? []).join("|")}`;
