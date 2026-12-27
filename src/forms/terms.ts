import type { Page } from "playwright";
import { normalize } from "../util.ts";

/** Things a form can commit someone to that no standing "yes, I agree to the terms" covers. */
const SERIOUS =
  /\barbitrat\w*|\b(background|credit|criminal( record| history)?|consumer) (check|investigation|screening|report)s?\b|\bdrug[- ]?(free|test\w*|screen\w*)|\bdrug (and|or|&) alcohol\b|\bnon-?(compet|solicit)\w*|\bnot to compete\b|\bwaive[rds]?\b|\bclass action\b|\brelease\b.{0,80}\b(liability|claims)\b|\bmedical exam\w*/i;
/** Words that make someone agree, as opposed to a note about how the employer hires. */
const COMMITS =
  /\bi (\w+ ){0,3}(agree|consent|authori[sz]e|understand|acknowledge|accept|certify|waive|release|will)\b|\bby (submitting|signing|clicking|checking|ticking|applying|typing|continuing|selecting|pressing|providing)\b|\byou (\w+ ){0,2}(agree|consent|authori[sz]e|acknowledge|accept|waive)\b|\backnowledge?ments?\b|^\W*(i )?(agreed?|accept(ed)?|acknowledged?)\W*$/i;

/**
 * What the page would commit them to that no question on it carried, word for word. However a box is worded or
 * drawn, a background check or arbitration it agrees to has to stand somewhere on the page.
 */
export async function unjudgedTerms(page: Page, judged: string[]): Promise<string | undefined> {
  const covered = judged.map((t) => ` ${normalize(t)} `);
  const found = new Set<string>();
  for (const frame of page.frames()) {
    if (/captcha|turnstile|challenges\./i.test(frame.url())) continue;
    const reading = frame.evaluate(() => ({
      lines: (document.body?.innerText ?? "").split("\n"),
      documents: [...document.querySelectorAll<HTMLTextAreaElement>("textarea[readonly],textarea[disabled]")].map((t) => t.value),
    }));
    // A frame that never finishes loading would hold everything up.
    const { lines, documents } = await Promise.race([reading, new Promise<never>((_, late) => setTimeout(late, 3000))]).catch(() => ({ lines: [], documents: [] }));
    const add = (text: string) => {
      for (const s of text.replace(/\s+/g, " ").split(/(?<=[.!?;])\s+/)) if (SERIOUS.test(s) && !covered.some((c) => c.includes(` ${normalize(s)} `))) found.add(s.trim());
    };
    for (const [i, line] of lines.entries()) {
      // A document shown inside the page is there to be agreed to.
      if (SERIOUS.test(line) && (frame !== page.mainFrame() || lines.slice(Math.max(0, i - 6), i + 7).some((l) => COMMITS.test(l)))) add(line);
    }
    documents.forEach(add);
  }
  return found.size ? [...found].join(" ").slice(0, 4000) : undefined;
}
