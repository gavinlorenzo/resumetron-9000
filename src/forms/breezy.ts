import type { Page } from "playwright";

/**
 * Breezy reads an uploaded resume into Work History and Education entries on its own, guessing
 * what it can't read (every start date becomes January 1st; a degree entry can come with blank
 * required dates). Like Workday's autofill, none of that is the applicant's: once the upload has
 * finished, every parsed entry is deleted, leaving the attached resume to speak for itself.
 * Returns false when the upload never finished, so the application isn't sent without it.
 */
export async function clearBreezyParse(page: Page, timeoutMs = 60_000): Promise<{ uploaded: boolean; removed: number; wantsHistory?: true }> {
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
  // Some employers insist on typed entries, with dates a resume often doesn't give.
  const wantsHistory = await page.evaluate(() => /^(work history|education)\s*\*\s*$/im.test(document.body.innerText));
  return { uploaded: attached, removed, ...(wantsHistory ? { wantsHistory } : {}) };
}
