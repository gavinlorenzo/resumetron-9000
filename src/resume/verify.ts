import { readFileSync } from "node:fs";
import { contentStems, toolsIn } from "../guard.ts";
import type { Job, ResumeDoc } from "../schema.ts";
import { normalize } from "../util.ts";

// Reads the finished PDF back the way applicant tracking systems do: as extracted text.
// A resume that looks right but parses badly (contact details missing from the text layer,
// broken glyphs, dates an ATS drops) loses to one that parses cleanly.

interface Readability {
  ok: boolean;
  problems: string[];
}

/** Text an ATS would extract from a PDF. */
export async function pdfText(path: string): Promise<string> {
  const { extractText, getDocumentProxy } = await import("unpdf");
  const pdf = await getDocumentProxy(new Uint8Array(readFileSync(path)), { verbosity: 0 }); // its font warnings mean nothing to the reader
  const { text } = await extractText(pdf, { mergePages: true });
  return text as string;
}

const digits = (s: string) => s.replace(/\D/g, "");

/** The first line of the resume that doesn't come where it should, reading the text from start to end. */
function outOfOrder(text: string, doc: ResumeDoc): string | undefined {
  const all = normalize(text);
  let at = 0;
  for (const s of doc.sections) {
    if (s.type !== "experience") continue;
    for (const line of s.entries.flatMap((e) => e.roles.flatMap((r) => [r.title, ...r.bullets.map((b) => b.text)]))) {
      const start = normalize(line).split(" ").slice(0, 6).join(" ");
      const found = all.indexOf(start, at);
      if (found < 0) return line;
      at = found + start.length;
    }
  }
  return undefined;
}

/** Checks extracted resume text for what parsers need to find. */
export function checkReadability(text: string, doc: ResumeDoc): Readability {
  const { contact } = doc;
  const problems: string[] = [];
  if (text.replace(/\s/g, "").length < 200) problems.push("almost no text could be extracted: the PDF may be an image");
  if (!normalize(text).includes(normalize(contact.name))) problems.push("your name isn't in the text layer");
  if (contact.email && !text.toLowerCase().includes(contact.email.toLowerCase())) problems.push("your email isn't in the text layer as plain text");
  if (contact.phone && !digits(text).includes(digits(contact.phone))) problems.push("your phone number isn't in the text layer as plain text");
  if (/\(cid:\d+\)|�/.test(text)) problems.push("some characters extract as garbage (font encoding)");
  if (/[ﬀ-ﬆ]/.test(text)) problems.push("ligatures (fi, fl) extract as single glyphs that parsers may not read");
  // Workday's parser has been seen dropping date ranges joined with an en or em dash.
  const dashed = text.match(/\b(19|20)\d{2}\s?[–—]\s?((19|20)\d{2}|present|current)\b/i);
  if (dashed) problems.push(`date range uses a typographic dash ("${dashed[0]}"); some parsers drop it`);
  const lost = outOfOrder(text, doc);
  if (lost) problems.push(`the text doesn't follow the page: "${lost.slice(0, 60)}" isn't under its own job`);
  return { ok: problems.length === 0, problems };
}

interface Coverage {
  /** Terms from the posting that the resume uses. */
  covered: string[];
  /** Terms your pool has but this resume left out: worth a look. */
  inPool: string[];
  /** Terms nothing you've told Resumetron supports. Never added for you. */
  gaps: string[];
}

/**
 * Which of the posting's key terms (named tools, languages and credentials, plus your goal keywords that
 * the posting uses) appear in the resume, in your pool, or nowhere. Gaps are reported, never stuffed in.
 */
export function keywordCoverage(resumeText: string, poolText: string, job: Pick<Job, "description">, goalKeywords: string[]): Coverage {
  const post = ` ${normalize(job.description)} `;
  const named = [...toolsIn(job.description)];
  const fromGoal = goalKeywords.filter((k) => post.includes(` ${normalize(k)} `)).map((k) => k.toLowerCase());
  const terms = [...new Set([...fromGoal, ...named])].slice(0, 40);
  // "Coordinate schedules" covers "coordination" and "scheduling".
  const stems = new Map([resumeText, poolText].map((x) => [x, contentStems(x)]));
  const has = (hay: string, t: string) => {
    const words = [...contentStems(t)];
    return ` ${normalize(hay)} `.includes(` ${normalize(t)} `) || (words.length > 0 && words.every((w) => stems.get(hay)!.has(w)));
  };
  const out: Coverage = { covered: [], inPool: [], gaps: [] };
  for (const t of terms) {
    if (has(resumeText, t)) out.covered.push(t);
    else if (has(poolText, t)) out.inPool.push(t);
    else out.gaps.push(t);
  }
  return out;
}
