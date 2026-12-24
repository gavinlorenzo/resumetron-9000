import type { Page } from "playwright";
import type { BrowserHost } from "./browser.ts";
import { ownSite } from "./campaign.ts";
import { extractFields } from "./forms/extract.ts";
import { declineCookies } from "./forms/fill.ts";
import { sameJob } from "./ledger.ts";
import type { Job } from "./schema.ts";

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

/** Opens the listing named after this job. Many sites draw their listings as cards and not as links. */
async function openListing(page: Page, title: string): Promise<Page | undefined> {
  const listings = page.locator("a, button, [role=link], [role=button], [role=listitem], li, h2, h3").filter({ visible: true });
  const texts = await listings.allInnerTexts();
  const at = texts.findIndex((t) => t.length < 300 && t.split("\n").some((line) => sameJob(line, title)));
  return at < 0 ? undefined : follow(page, () => listings.nth(at).click({ timeout: 6000 }));
}

/** Types the job's title into the site's job search. */
async function search(page: Page, title: string): Promise<Page | undefined> {
  const boxes = page.locator("input:not([type=hidden], [type=checkbox], [type=radio], [type=file], [type=email])").filter({ visible: true });
  for (let i = 0; i < Math.min(await boxes.count(), 12); i++) {
    const box = boxes.nth(i);
    const about = await box.evaluate((e) => ["type", "name", "id", "placeholder", "aria-label"].map((a) => e.getAttribute(a) ?? "").join(" "));
    if (!/search|keyword|job title/i.test(about) || /location|city|zip|where/i.test(about)) continue;
    return follow(page, async () => {
      await box.fill(title);
      await box.press("Enter");
    });
  }
  return undefined;
}

/**
 * Where to apply for exactly this job, starting from the employer's own site: `form` is a form there, and
 * `elsewhere` is where its Apply button leads when that is another site. Undefined when neither is found.
 */
export async function findOwnForm(browser: BrowserHost, job: Pick<Job, "company" | "title">, url: string, timeout: number): Promise<{ form: string } | { elsewhere: string } | undefined> {
  // Anyone can put up a page under a company's name, so it has to start on the company's own domain.
  if (!ownSite(url, job.company)) return undefined;
  const title = job.title.replace(/\s*\([^()]*\b\d{5}\)\s*$/, ""); // job sites add the place: "Clerk (REMOTE, US, 76131)"
  const first = await browser.newPage();
  const opened = new Set([first]);
  try {
    await first.goto(url, { waitUntil: "domcontentloaded", timeout });
    await first.waitForTimeout(3000);
    await declineCookies(first);
    let page = first;
    const headings = `${(await page.locator("h1").allInnerTexts()).join("\n")}\n${await page.title()}`;
    if (!headings.split(/\n| [|–-] /).some((h) => sameJob(h, title))) {
      let listing = await openListing(page, title);
      if (!listing) {
        const results = await search(page, title);
        if (results) opened.add(results);
        listing = results && (await openListing(results, title));
      }
      if (!listing) return undefined;
      opened.add((page = listing));
    }
    for (let step = 0; step < 3; step++) {
      if (!ownSite(page.url(), job.company)) return { elsewhere: page.url() };
      const fields = await extractFields(page);
      const has = (re: RegExp) => fields.some((f) => re.test(f.label));
      if (has(/e-?mail/i) && has(/name/i) && fields.some((f) => f.kind === "file")) return { form: page.url() };
      const apply = page.locator("a, button").filter({ visible: true, hasText: APPLY }).first();
      if (!(await apply.count())) return undefined;
      opened.add((page = await follow(page, () => apply.click({ timeout: 6000 }))));
    }
    return undefined;
  } finally {
    for (const p of opened) await p.close().catch(() => {});
  }
}
