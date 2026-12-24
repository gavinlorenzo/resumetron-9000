import type { Page } from "playwright";

// Paylocity spreads one application over several steps ("Step 1 of 5") and opens on a pop-up that
// takes the resume. Its resume reader would fill the form with guesses, so that is turned off first.

const PAYLOCITY = /^https:\/\/recruiting\.paylocity\.com\//i;
export const isPaylocityUrl = (url: string) => PAYLOCITY.test(url);

const POPUP = "#forceUploadResumeModal";

/** Gives the pop-up the resume, or takes the pop-up away when the form is only being read. False when the upload didn't finish. */
export async function passResumePopup(page: Page, resumePath?: string): Promise<boolean> {
  await page.evaluate(() => {
    const autofill = document.querySelector<HTMLInputElement>("#useAttachedResumeToFillOutApplication");
    if (autofill?.checked) autofill.click();
  });
  const popup = page.locator(POPUP);
  if (!(await popup.isVisible())) return true;
  if (!resumePath) {
    await page.evaluate((sel) => {
      const popup = document.querySelector(sel);
      popup?.closest('[id$="modal-wrapper"]')?.remove();
      document.querySelectorAll(`${sel}, .modal-backdrop, .backdrop`).forEach((e) => e.remove());
    }, POPUP);
    return true;
  }
  await popup.locator("input[type=file]").setInputFiles(resumePath);
  await popup.waitFor({ state: "hidden", timeout: 60_000 }).catch(() => {});
  await page.waitForTimeout(1500);
  return !(await popup.isVisible());
}

export const stepOf = async (page: Page) => (await page.locator("body").innerText().catch(() => "")).match(/\bStep (\d+) of (\d+)/)?.[0] ?? "";

/** Goes to the next step. "last" when this step has none; otherwise false with what the page still wants when it won't move. */
export async function nextStep(page: Page): Promise<{ moved: true } | { moved: false; last: boolean; wants: string }> {
  const next = page.locator("button, input[type=submit]").filter({ visible: true, hasText: /^\s*(next( step)?|continue)\s*$/i }).first();
  if (!(await next.count())) return { moved: false, last: true, wants: "" };
  const before = await stepOf(page);
  await next.click();
  for (let i = 0; i < 30; i++) {
    await page.waitForTimeout(500);
    const now = await stepOf(page);
    if (now && now !== before) {
      await page.waitForTimeout(1500); // the new step is still being drawn
      return { moved: true };
    }
  }
  const wants = await page.locator('[role=alert], [class*="error"], [class*="invalid"]').filter({ visible: true }).allInnerTexts().catch(() => []);
  return { moved: false, last: false, wants: [...new Set(wants.map((w) => w.replace(/\s+/g, " ").trim()).filter(Boolean))].slice(0, 5).join("; ") };
}
