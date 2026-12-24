import type { Page } from "playwright";
import type { BrowserHost } from "./browser.ts";
import { ownSite } from "./campaign.ts";
import { extractFields } from "./forms/extract.ts";
import { declineCookies } from "./forms/fill.ts";
import { sameJob } from "./ledger.ts";
import type { Job } from "./schema.ts";
import { normalize } from "./util.ts";

// Some employers take applications on their own website. This follows their page the way a person
// would, by opening the job and pressing Apply, and gives back the address of the form.

const APPLY = /^\s*(apply|apply (now|here|online)|apply (for|to) (this )?(job|position|role))\s*$/i;

/** Clicks, and returns the page it leads to: this one, or a new tab. */
async function follow(page: Page, click: () => Promise<void>): Promise<Page> {
  const tab = page.context().waitForEvent("page", { timeout: 4000 }).catch(() => null);
  await click().catch(() => {});
  const next = (await tab) ?? page;
  await next.waitForLoadState("domcontentloaded", { timeout: 15_000 }).catch(() => {});
  await next.waitForTimeout(3000);
  return next;
}

/** The form for exactly this job on the employer's own site, or undefined when there isn't one. */
export async function findOwnForm(browser: BrowserHost, job: Pick<Job, "company" | "title">, url: string, timeout: number): Promise<string | undefined> {
  // Anyone can put up a form under a company's name, so it has to be on the company's own domain, from start to end.
  if (!ownSite(url, job.company)) return undefined;
  const first = await browser.newPage();
  const opened = new Set([first]);
  try {
    await first.goto(url, { waitUntil: "domcontentloaded", timeout });
    await first.waitForTimeout(3000);
    await declineCookies(first);
    let page = first;
    const named = async () => normalize(await page.locator("h1, h2, h3, title").allInnerTexts().then((t) => t.join(" | "), () => "") + ` | ${await page.title()}`);
    const title = normalize(job.title);
    let isThisJob = (await named()).includes(title);
    if (!isThisJob) {
      const links = page.locator("a").filter({ visible: true });
      const at = (await links.allInnerTexts()).findIndex((t) => t.split("\n").some((line) => sameJob(line, job.title)));
      if (at < 0) return undefined;
      page = await follow(page, () => links.nth(at).click({ timeout: 6000 }));
      opened.add(page);
      isThisJob = (await named()).includes(title);
    }
    if (!isThisJob) return undefined;
    for (let step = 0; step < 3; step++) {
      if (!ownSite(page.url(), job.company)) return undefined;
      const fields = await extractFields(page);
      const has = (re: RegExp) => fields.some((f) => re.test(f.label));
      if (has(/e-?mail/i) && has(/name/i) && fields.some((f) => f.kind === "file")) return page.url();
      const apply = page.locator("a, button").filter({ visible: true, hasText: APPLY }).first();
      if (!(await apply.count())) return undefined;
      page = await follow(page, () => apply.click({ timeout: 6000 }));
      opened.add(page);
    }
    return undefined;
  } finally {
    for (const p of opened) await p.close().catch(() => {});
  }
}
