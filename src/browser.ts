import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { type Browser, type Page, chromium } from "playwright";
import { type Design, coverHtml, resumeHtml } from "./resume/template.ts";
import { addUnit, newestFirst, trimOnce } from "./resume/compose.ts";
import type { Contact, Pool, ResumeDoc } from "./schema.ts";

// Letter paper minus 0.5in margins, at 96 CSS px per inch.
const CONTENT_WIDTH_PX = 720;
const CONTENT_HEIGHT_PX = 960;
const FONT_STEPS = [11, 10.5, 10];

interface BrowserOptions {
  headless: boolean;
  channel?: string;
  /** How resumes and letters look. */
  design?: Design;
}

/** One shared browser for rendering PDFs and filling application forms. */
export class BrowserHost {
  private browser?: Browser;
  /** Browsers a page crashed in. Their other pages may still be working, so they close with the rest. */
  private starting: Promise<Browser> | undefined;
  private worn: Browser[] = [];
  private opts: BrowserOptions;

  constructor(opts: BrowserOptions) {
    this.opts = opts;
  }

  private get design(): Design {
    return this.opts.design ?? "classic";
  }

  async newPage(headless = this.opts.headless): Promise<Page> {
    if (!headless) {
      // Handoff windows get their own visible browser.
      const b = await this.launch(false);
      const page = await (await b.newContext()).newPage();
      page.on("close", () => void b.close());
      return page;
    }
    if (!this.browser?.isConnected()) {
      // Pages opened side by side share the browser the first of them starts.
      this.starting ??= this.launch(true).finally(() => (this.starting = undefined));
      this.browser = await this.starting;
    }
    const browser = this.browser;
    // A page made by browser.newPage() can't open a second tab beside it, which Workday's email link needs.
    const context = await browser.newContext();
    const page = await context.newPage();
    page.once("close", () => void context.close().catch(() => {}));
    page.once("crash", () => {
      if (this.browser !== browser) return;
      this.worn.push(browser);
      this.browser = undefined;
    });
    return page;
  }

  private async launch(headless: boolean): Promise<Browser> {
    try {
      return await chromium.launch({ headless, channel: this.opts.channel });
    } catch (e) {
      if (!this.opts.channel) {
        // No bundled browser installed: fall back to the system's Chrome.
        try {
          return await chromium.launch({ headless, channel: "chrome" });
        } catch {}
        // No Chrome either: download the bundled one, once.
        console.log("Downloading a browser (about 150 MB, first use only)...");
        const cli = join(dirname(createRequire(import.meta.url).resolve("playwright/package.json")), "cli.js");
        if (spawnSync(process.execPath, [cli, "install", "chromium"], { stdio: "inherit" }).status === 0) return chromium.launch({ headless });
      }
      throw new Error(`could not start a browser: ${e}`);
    }
  }

  /**
   * Renders the resume. Overflow: shrink type (11pt down to 10pt), then trim the least
   * relevant lines. Underflow: add `fill.reserve` units in rank order while they fit.
   * Type is never enlarged to fake a full page.
   */
  async renderResume(
    input: ResumeDoc,
    outPath: string,
    maxPages = 1,
    fill?: { pool: Pool; reserve: string[] },
  ): Promise<{ doc: ResumeDoc; trimmed: number; added: number; fontPt: number; fillRatio: number }> {
    let doc: ResumeDoc = structuredClone(input);
    const page = await this.newPage(true);
    try {
      await page.setViewportSize({ width: CONTENT_WIDTH_PX, height: CONTENT_HEIGHT_PX });
      await page.emulateMedia({ media: "print" });
      const limit = CONTENT_HEIGHT_PX * maxPages - 4;
      const measure = async (d: ResumeDoc, pt: number) => {
        await page.setContent(resumeHtml(d, this.design, pt));
        return page.evaluate(() => document.body.getBoundingClientRect().height);
      };
      const height = (pt: number) => measure(doc, pt);
      let fontPt = FONT_STEPS[0];
      let trimmed = 0;
      for (;;) {
        const fit = await (async () => {
          for (const pt of FONT_STEPS) if ((await height(pt)) <= limit) return pt;
          return undefined;
        })();
        if (fit !== undefined) {
          fontPt = fit;
          break;
        }
        if (!trimOnce(doc)) {
          fontPt = FONT_STEPS[FONT_STEPS.length - 1];
          break;
        }
        trimmed++;
      }
      let added = 0;
      if (fill && trimmed === 0) {
        for (const id of fill.reserve) {
          const trial = structuredClone(doc);
          if (!addUnit(trial, fill.pool, id)) continue;
          // A unit that doesn't fit is skipped; smaller ones further down may still fit.
          if ((await measure(trial, fontPt)) <= limit) {
            doc = trial;
            added++;
          }
        }
      }
      const fillRatio = (await height(fontPt)) / (CONTENT_HEIGHT_PX * maxPages);
      doc = newestFirst(doc); // chosen and trimmed by relevance, printed by date
      await page.setContent(resumeHtml(doc, this.design, fontPt, fillRatio < 0.55 ? 1.35 : fillRatio < 0.7 ? 1.2 : 1));
      await page.pdf({ path: outPath, format: "Letter", printBackground: true, preferCSSPageSize: true });
      return { doc, trimmed, added, fontPt, fillRatio };
    } finally {
      await page.close();
    }
  }

  async renderCover(contact: Contact, paragraphs: string[], outPath: string): Promise<void> {
    const page = await this.newPage(true);
    try {
      await page.setContent(coverHtml(contact, paragraphs, this.design));
      await page.pdf({ path: outPath, format: "Letter", printBackground: true, preferCSSPageSize: true });
    } finally {
      await page.close();
    }
  }

  async close(): Promise<void> {
    for (const b of [...this.worn, this.browser]) await b?.close().catch(() => {});
    this.worn = [];
    this.browser = undefined;
  }
}
