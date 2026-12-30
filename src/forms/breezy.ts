import type { Page } from "playwright";
import { ended, jobsIn } from "../latest.ts";
import type { Pool } from "../schema.ts";
import { fieldAt } from "./background.ts";

/**
 * Breezy reads an uploaded resume into Work History and Education entries on its own, guessing
 * what it can't read (every start date becomes January 1st; a degree entry can come with blank
 * required dates). Like Workday's autofill, none of that is the applicant's: once the upload has
 * finished, every parsed entry is deleted, leaving the attached resume to speak for itself.
 * Returns false when the upload never finished, so the application isn't sent without it.
 */
export async function clearBreezyParse(page: Page, timeoutMs = 60_000): Promise<{ uploaded: boolean; removed: number }> {
  const uploading = () => page.evaluate(() => /uploading resume/i.test(document.body.innerText));
  await page.waitForFunction(() => !/uploading resume/i.test(document.body.innerText), null, { timeout: timeoutMs }).catch(() => {});
  if (await uploading()) return { uploaded: false, removed: 0 };
  await page.waitForTimeout(1500); // the parsed entries render just after the upload settles
  let removed = 0;
  for (let i = 0; i < 50; i++) {
    const del = page.locator('a:text-is("Delete"), button:text-is("Delete")').first();
    if (!(await del.count())) break;
    await del.click();
    removed++;
    await page.waitForTimeout(250);
  }
  const attached = await page.evaluate(() => /\battached\b/i.test(document.body.innerText));
  return { uploaded: attached, removed };
}

const LISTS = [
  { heading: "Work History", add: "addPosition", list: "work_history" },
  { heading: "Education", add: "addEducation", list: "education" },
] as const;

/**
 * Some employers insist on entries typed in one at a time. Breezy wants two names in each and takes it
 * without dates. Its date boxes ask for a day, which a resume doesn't give, so the dates go in the summary
 * as they are written there. `failed` names the lists that couldn't be filled in.
 */
export async function typeBreezyHistory(page: Page, pool: Pool): Promise<{ typed: string[]; failed: string[] }> {
  const schools = pool.sections.flatMap((s) => (s.type === "education" ? s.entries : [])).sort((a, b) => ended(b.date) - ended(a.date) || 0);
  const entries = {
    work_history: jobsIn(pool).sort((a, b) => b.ended - a.ended || 0).map((j) => [j.org, j.title, [j.dates, ...j.bullets].join("\n")]),
    education: schools.flatMap((s) => (fieldAt(s) ? [[s.school, fieldAt(s)!, `${s.degree}, ${s.date}`]] : [])),
  };
  const typed: string[] = [];
  const failed: string[] = [];
  for (const { heading, add, list } of LISTS) {
    if (!(await page.evaluate((h) => new RegExp(`^${h}\\s*\\*\\s*$`, "im").test(document.body.innerText), heading))) continue;
    const items = page.locator(`li[ng-repeat*="candidate.${list}"]`);
    try {
      for (const [i, values] of entries[list].entries()) {
        await page.locator(`a[ng-click*="${add}"]`).click({ timeout: 5000 });
        const boxes = items.nth(i).locator("input[type=text], textarea");
        for (const [n, value] of values.entries()) await boxes.nth(n).fill(value, { timeout: 5000 });
      }
      const all = entries[list].length > 0 && (await items.count()) === entries[list].length;
      (all ? typed : failed).push(all ? `${heading} (${entries[list].length})` : heading);
    } catch {
      failed.push(heading);
    }
  }
  return { typed, failed };
}
