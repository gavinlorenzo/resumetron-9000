import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FormField } from "./forms/extract.ts";
import type { AnswerSource } from "./forms/resolve.ts";
import type { Asks } from "./instructions.ts";
import type { Job } from "./schema.ts";
import { safeFileName } from "./util.ts";

// One folder per application: the documents, the posting, and every form answer with its source.

export interface Packet {
  dir: string;
  resumePath: string;
  resumeText: string;
  coverPath?: string;
  coverText?: string;
  /** What the posting tells applicants to do. */
  asks?: Asks;
  /** What the posting tells applicants to write in the letter, when nothing they've said answers it. */
  unanswered?: string;
}

export const packetDir = (applications: string, job: Pick<Job, "company" | "id">) => join(applications, `${safeFileName(job.company)}-${job.id}`);

/** What a saved form keeps about each box, so an answer given later is checked like one given on the page. */
type Box = Pick<FormField, "label" | "kind" | "required" | "format" | "max" | "note" | "history" | "section"> & { options?: string[] };
export const boxOf = ({ label, kind, required, options, format, max, note, history, section }: Box): Box => ({ label, kind, required, options: options?.length ? options : undefined, format, max, note, history, section });
/** The same box as a form field, away from its page. */
export const asField = (b: Box): FormField => ({ rtId: "", ...boxOf(b), options: b.options ?? [] });

/** One form field as saved in a packet's fields.json. */
export type FieldRecord = Box & (
  /** `ahead`: their answer to something the form hasn't shown yet. */
  | { status: "fill"; source: AnswerSource; value: string | string[]; because?: string; ahead?: true }
  | { status: "skip" | "needs_human" | "draft"; reason: string }
);

/** A packet's fields.json: the documents' text as sent and every field's answer. */
export interface FieldsFile {
  resumeText: string;
  coverText?: string;
  /** What you had said when these were decided (see `applicantKey`). */
  key?: string;
  fields: FieldRecord[];
}

export function readFields(dir: string): FieldsFile | undefined {
  const path = join(dir, "fields.json");
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as FieldsFile) : undefined;
}

export const writeFieldsFile = (dir: string, file: FieldsFile) => writeFileSync(join(dir, "fields.json"), JSON.stringify(file, null, 2));

export const resumePathIn = (dir: string, contactName: string) => join(dir, `${safeFileName(contactName)}_Resume.pdf`);

function savedChecks(dir: string): Pick<Packet, "asks" | "unanswered"> {
  const meta = join(dir, "packet.json");
  const { asks, cover } = existsSync(meta) ? JSON.parse(readFileSync(meta, "utf8")) : {};
  return { asks, unanswered: cover?.unanswered };
}

/** The documents already prepared in a folder, or undefined when its resume, or the text of it that letters are written from, is missing. */
export function packetIn(dir: string, contactName: string): Packet | undefined {
  const resumePath = resumePathIn(dir, contactName);
  if (!existsSync(resumePath)) return undefined;
  const coverPath = join(dir, `${safeFileName(contactName)}_Cover_Letter.pdf`);
  const saved = readFields(dir);
  if (!saved?.resumeText.trim()) return undefined;
  return { dir, resumePath, resumeText: saved.resumeText, coverPath: existsSync(coverPath) ? coverPath : undefined, coverText: saved.coverText, ...savedChecks(dir) };
}
