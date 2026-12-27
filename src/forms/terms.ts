import type { Page } from "playwright";
import { normalize } from "../util.ts";
import type { Resolution } from "./resolve.ts";

/** Things a form can commit someone to that no standing "yes, I agree to the terms" covers. */
const SERIOUS =
  /\barbitrat\w*|\bjury trial\b|\b(background|credit|criminal|consumer)\b.{0,40}\b(checks?|investigations?|screenings?|reports?)\b|\bdrug[- ]?(free|test\w*|screen\w*)|\b(test|screen)(ed|ing)? for (illegal )?drugs\b|\bdrug (and|or|&) alcohol\b|\bnon[- ]?(compet|solicit)\w*|\bnot to compete\b|\bwaive[rds]?\b|\bclass action\b|\brelease\b.{0,80}\b(liability|claims)\b|\bmedical exam\w*/i;
/** Words that make someone agree, as opposed to a note about how the employer hires. */
const COMMITS =
  /\bi (\w+ ){0,3}(agree|consent|authori[sz]e|understand|acknowledge|accept|certify|waive|release|will)\b|\bby (submitting|signing|clicking|checking|ticking|applying|typing|continuing|selecting|pressing|providing)\b|\byou (\w+ ){0,2}(agree|consent|authori[sz]e|acknowledge|accept|waive)\b|\bconstitutes? (\w+ ){0,3}(consent|acceptance|agreement)\b|\b(the )?(applicant|undersigned) (\w+ ){0,2}(agrees|consents|authori[sz]es|acknowledges|accepts|waives)\b|\backnowledge?ments?\b|^\W*(i )?(agreed?|accept(ed)?|acknowledged?)\W*$/i;
/** Sending or signing agrees to these, whatever is answered in the box beside them. */
const REGARDLESS = /\bby (submitting|signing|applying|typing|continuing|clicking|pressing|selecting)\b|\b(submission|submitting) of\b|\b(applicant|undersigned)\b|^\W*i\b/i;

const sentences = (text: string) => text.replace(/\s+/g, " ").split(/(?<=[.!?;])\s+/).map((s) => s.trim());

/** The words that questions on the page have already carried to the person's own statements. */
const carried = (all: Resolution[]): string[] =>
  all.flatMap((r) => {
    // The line a second name box stands under was never judged.
    const label = r.field.label.replace(/^(asked again, under|under|after) ".*?": /i, "");
    const agreed = r.status === "fill" && !/^\s*(no\b|false\b|i (do not|don['’]t)\b|disagree|decline)|^$/i.test([r.value].flat().join(", "));
    return [...sentences(agreed ? label : r.field.says ?? label), ...r.field.options].filter((s) => SERIOUS.test(s) && (agreed || !REGARDLESS.test(s))).map(normalize);
  });

/**
 * What the page would commit them to that no question on it carried, after the words on the page that agree to it.
 * However a box is worded or drawn, a background check or arbitration it agrees to has to stand somewhere on the page.
 */
export async function unjudgedTerms(page: Page, all: Resolution[]): Promise<string | undefined> {
  const judged = carried(all);
  const found = new Set<string>();
  const agreeing = new Set<string>();
  // A label can share its line with the one before it, or carry more than the line shows.
  const uncovered = (text: string) =>
    sentences(text).filter((s) => {
      const words = ` ${normalize(s)} `;
      return SERIOUS.test(s) && !judged.some((j) => ` ${j} `.includes(words)) && SERIOUS.test(judged.reduce((left, j) => left.replace(` ${j} `, " "), words));
    });
  let pageAgrees: string[] = [];
  for (const frame of page.frames()) {
    if (/captcha|turnstile|challenges\./i.test(frame.url())) continue;
    const reading = frame.evaluate(() => ({
      lines: (document.body?.innerText ?? "").split("\n").map((l) => l.trim()).filter(Boolean),
      documents: [...document.querySelectorAll<HTMLTextAreaElement>("textarea[readonly],textarea[disabled]")].map((t) => t.value),
      // "Show more", still closed.
      folded: [...document.querySelectorAll("details:not([open])"), ...[...document.querySelectorAll("button[aria-expanded=false][aria-controls]:not([aria-haspopup])")].map((b) => document.getElementById(b.getAttribute("aria-controls")!))].map((e) => e?.textContent ?? ""),
    }));
    // A frame that never finishes loading would hold everything up.
    const { lines, documents, folded } = await Promise.race([reading, new Promise<never>((_, late) => setTimeout(late, 3000))]).catch(() => ({ lines: [], documents: [], folded: [] }));
    const main = frame === page.mainFrame();
    if (main) pageAgrees = lines.filter((l) => COMMITS.test(l));
    for (const [i, line] of lines.entries()) {
      const hits = uncovered(line);
      if (!hits.length) continue;
      const near = lines.slice(Math.max(0, i - 15), i + 16).filter((l) => l !== line && COMMITS.test(l));
      // A document shown inside the page is there to be agreed to.
      if (main && !COMMITS.test(line) && !near.length) continue;
      for (const s of hits) found.add(s);
      if (!COMMITS.test(line)) for (const l of main ? near : pageAgrees) agreeing.add(l);
    }
    for (const text of [...documents, ...(pageAgrees.length ? folded : [])]) {
      const hits = uncovered(text);
      for (const s of hits) found.add(s);
      if (hits.length) for (const l of pageAgrees) agreeing.add(l);
    }
  }
  if (!found.size) return undefined;
  const says = [...agreeing].slice(0, 6).map((l) => l.slice(0, 400)).join(" ");
  return `${says && `${says}: `}${[...found].join(" ")}`.slice(0, 5000);
}
