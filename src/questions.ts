import { join } from "node:path";
import { AI_CHECK, exactMatch, questionKey, resolveFields } from "./forms/resolve.ts";
import type { Ledger } from "./ledger.ts";
import { readFields, writeFieldsFile } from "./packets.ts";
import type { AnswerBank, Pool } from "./schema.ts";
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
      const key = `${questionKey(f.label)}|${(f.options ?? []).join("|")}`;
      const q = out.get(key) ?? { id: shortHash(key).slice(0, 4), label: f.label, options: f.options ?? [], why: f.reason, jobs: [] };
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

/** Uses the answers you have given since: applications with nothing left open go back in line, the rest keep only their open questions. Returns how many went back. */
export async function releaseAnswered(ledger: Ledger, pool: Pool, bank: AnswerBank): Promise<number> {
  let n = 0;
  for (const row of ledger.byStatus("needs_human")) {
    const data = row.packet_dir ? readFields(row.packet_dir) : undefined;
    if (!row.packet_dir || !data?.fields.some((f) => f.status === "needs_human")) continue;
    const saved = Object.fromEntries(data.fields.flatMap((f) => (f.status === "fill" && f.source === "saved" ? [[f.label, f.value]] : [])));
    const fields = data.fields.map((f, i) => ({ rtId: String(i), kind: f.kind, label: f.label, required: f.required, options: f.options ?? [] }));
    const placeholder = join(row.packet_dir, "resume.pdf");
    const again = await resolveFields(fields, { pool, bank, job: ledger.job(row), resumePath: placeholder, coverPath: placeholder, coverText: "-", resumeText: "", saved, draftLater: true });
    if (again.some((r) => r.status === "needs_human")) {
      const settled = data.fields.map((f, i) => {
        const r = again[i];
        return f.status === "needs_human" && r.status === "fill" ? { label: f.label, kind: f.kind, required: f.required, options: f.options, status: r.status, source: r.source, value: r.value } : f;
      });
      if (settled.some((f, i) => f !== data.fields[i])) writeFieldsFile(row.packet_dir, { ...data, fields: settled });
      continue;
    }
    ledger.setStatus(row.id, "matched", { reason: "its questions are answered now" });
    n++;
  }
  return n;
}
