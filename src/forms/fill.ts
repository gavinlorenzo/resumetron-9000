import type { Locator, Page, Request } from "playwright";
import { comboOptions, openCombo } from "./extract.ts";
import type { Stop } from "../ledger.ts";
import { inFormat, normalize } from "../util.ts";
import { matchOption, type Resolution } from "./resolve.ts";

const el = (page: Page, id: string) => page.locator(`[data-rt-id="${id}"]`);

/** Whether a list now shows the option that was picked, in its box or beside it. */
async function shows(box: Locator, option: string): Promise<boolean> {
  for (let i = 0; i < 5; i++) {
    const now = await box.evaluate((e) => {
      const value = (e as HTMLInputElement).value;
      if (typeof value === "string" && value.trim()) return value;
      let wrap: Element = e;
      for (let d = 0; d < 4 && wrap.parentElement; d++) wrap = wrap.parentElement;
      return (wrap as HTMLElement).innerText;
    }, undefined, { timeout: 2000 }).catch(() => option); // the box was redrawn, which only happens when a choice is taken
    if (normalize(now).includes(normalize(option)) || /^\W*\+\d/.test(now.trim())) return true;
    await box.page().waitForTimeout(200);
  }
  return false;
}

const PAY = /salary|\bpay\b|compensation|wage|\brate\b/i;
const bare = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}.]/gu, "").replace(/\.(?!\d)/g, "");
const digits = (s: string) => s.replace(/\D/g, "");

/** Whether a box shows the answer, however the site formats it: "(312) 555-0142" for "312-555-0142", "Columbus, OH, USA" for "Columbus, OH". */
export function holds(shown: string, want: string, format?: string): boolean {
  const date = format && inFormat(format, want);
  // A calendar box may show 01/25/2027 as 2027-01-25, or with other marks and no zeros. Day and month never trade places.
  const plain = (s: string) => (s.match(/\d+/g) ?? []).map(Number).join("/");
  if (date) return /^\d{4}-\d/.test(shown.trim()) ? inFormat(format, shown) === date : plain(shown) === plain(date);
  const [s, w] = [bare(shown), bare(want)];
  if (!s) return false;
  if (s === w || s.startsWith(w)) return true;
  if (/^https?:/i.test(want) && w.endsWith(s)) return true;
  if (/^[\d\s().+-]+$/.test(want) && digits(want).length >= 10) return digits(shown).slice(-10) === digits(want).slice(-10);
  return /^[\d.,]+$/.test(want) && /^[\d.,\s$]+$/.test(shown) && Number(shown.replace(/[^\d.]/g, "")) === Number(want.replace(/,/g, ""));
}

/** "$45,000 to $55,000 a year" -> "45000"; "$50k" -> "50000". */
export function firstNumber(text: string): string | undefined {
  const m = text.match(/(\d[\d,]*(?:\.\d+)?)\s*(k\b)?/i);
  if (!m) return undefined;
  const n = Number(m[1].replace(/,/g, ""));
  // In "45-55k" the k belongs to both.
  const thousands = m[2] || (n < 1000 && /\d\s*(-|–|to)\s*\$?\s*\d[\d,.]*\s*k\b/i.test(text));
  return String(thousands ? n * 1000 : n);
}

/** Types into a box that only accepts its own suggestions (Lever's location) and picks the one that matches. */
async function pickSuggestion(page: Page, loc: Locator, value: string): Promise<boolean> {
  await loc.click();
  await loc.pressSequentially(value, { delay: 40 });
  const match = page.locator(".dropdown-results > *, [role=option]").filter({ visible: true, hasText: value }).first();
  await match.click({ timeout: 8000 });
  await page.waitForTimeout(300);
  return true;
}

type Filled = Extract<Resolution, { status: "fill" }>;
const TYPED = ["text", "textarea", "email", "tel", "url", "number", "date"];
const isTicked = (r: Resolution) => ["radio", "checkbox"].includes(r.field.kind) || (r.field.kind === "checkbox-group" && Boolean(r.field.optionIds));

const DECLINE = /^((decline|reject|refuse|deny)( all| optional| non-essential)*( cookies)?|(use )?(only )?(necessary|essential)( cookies)?( only)?)$/i;

/** A cookie banner covers the form and takes the clicks meant for it. Cookies that aren't needed are declined. */
export async function declineCookies(page: Page): Promise<void> {
  const decline = page.locator("button, a[role=button]").filter({ visible: true, hasText: DECLINE });
  const close = page.locator(".onetrust-close-btn-handler").filter({ visible: true }); // OneTrust banners without a decline button take closing as a no
  await decline.or(close).first().click({ timeout: 1500 }).catch(() => {});
}

/** Every box or button of an answer that is ticked, with whether it should be on. */
const ticks = (page: Page, { field: f, value }: Filled): [Locator, boolean][] =>
  f.kind === "checkbox"
    ? [[el(page, f.rtId), value === "true"]]
    : f.kind === "radio"
      ? [[el(page, f.optionIds![String(value)]), true]]
      : Object.entries(f.optionIds!).map(([option, id]) => [el(page, id), value.includes(option)]);

/** Ashby's Yes/No questions are a pair of buttons, not radio inputs. */
const isButton = (loc: Locator) => loc.evaluate((e) => e.tagName === "BUTTON" && !e.matches("[role=radio],[role=checkbox],[role=switch]"), undefined, { timeout: 5000 });

async function choose(page: Page, r: Filled): Promise<void> {
  for (const [loc, on] of ticks(page, r)) {
    if (await isButton(loc)) {
      await loc.click();
      continue;
    }
    const was = await loc.evaluate((e: HTMLInputElement) => ({ id: e.dataset.rtId, name: e.name, at: [...document.getElementsByName(e.name)].indexOf(e) }));
    const problem = await loc.setChecked(on, { force: true, timeout: 5000 }).then(() => undefined, (e) => e);
    // A box hidden behind a styled card takes no click of its own, but its label does.
    if (problem && (await loc.count())) await loc.evaluate((e: HTMLInputElement) => e.labels?.[0]?.click());
    // Paylocity draws a new box in place of one that is clicked. The new one takes over its number.
    if (was.name && !(await loc.count())) {
      await page.evaluate((was) => {
        const now = document.getElementsByName(was.name)[was.at];
        if (now) now.dataset.rtId = was.id;
      }, was);
    }
  }
}

/** Whether the page shows the ticks as chosen. A plain button doesn't say, so it is believed. */
async function chosen(page: Page, r: Filled): Promise<boolean> {
  for (const [loc, on] of ticks(page, r)) {
    const shown = await isButton(loc).then((button) => (button ? on : loc.isChecked()), () => undefined);
    if (shown !== on) return false;
  }
  return true;
}

/** A pop-up that wants an agreement before the form goes on: its text, and the button that agrees. */
export async function noticeOver(page: Page): Promise<{ text: string; agree: Locator } | undefined> {
  const box = page.locator("[role=dialog], [aria-modal=true]").filter({ visible: true }).last();
  if (!(await box.count())) return undefined;
  const agree = box.locator("button").filter({ hasText: /^\s*(i )?(agree|accept)( and continue)?\s*$/i }).first();
  if (!(await agree.count())) return undefined;
  const text = await box.evaluate((e) => {
    const parts = [...e.querySelectorAll("h1, h2, h3, h4, p, li, label")].filter((x) => !x.closest("button") && !x.querySelector("p, li, label"));
    return (parts.length ? parts.map((x) => x.textContent ?? "").join(" ") : (e.textContent ?? "")).replace(/\s+/g, " ").trim();
  });
  return { text, agree };
}

/** Whether a one-at-a-time box holds every item. Undefined for any other box. */
async function holdsItems(input: Locator, value: string): Promise<boolean | undefined> {
  const box = tagBox(input);
  if (!(await box.count())) return undefined;
  const added = (await box.textContent()) ?? "";
  return listItems(value).every((i) => added.includes(i));
}

/** The answers the page no longer shows as given: a site can overwrite a box after it was filled in. */
export async function overwritten(page: Page, resolutions: Resolution[]): Promise<Filled[]> {
  const out: Filled[] = [];
  for (const r of resolutions) {
    if (r.status !== "fill" || r.field.kind === "file" || !String(r.value)) continue;
    if (isTicked(r)) {
      if (!(await chosen(page, r))) out.push(r);
      continue;
    }
    const loc = el(page, r.field.rtId);
    if (r.shown !== undefined) {
      if (!(await shows(loc, r.shown))) out.push(r);
      continue;
    }
    if (!TYPED.includes(r.field.kind)) continue;
    const items = await holdsItems(loc, String(r.value));
    if (items !== undefined) {
      if (!items) out.push(r);
      continue;
    }
    const now = await loc.inputValue({ timeout: 2000 }).catch(() => undefined);
    if (now !== undefined && !holds(now, String(r.value), r.field.format)) out.push(r);
  }
  return out;
}

/** A box that takes one item at a time, each followed by Enter, such as Paylocity's Skills. */
const tagBox = (input: Locator) => input.locator("xpath=ancestor::*[contains(concat(' ', @class, ' '), ' react-tagsinput ')]");
const listItems = (value: string) => value.split(/[,;\n](?![^()]*\))/).map((i) => i.trim()).filter(Boolean);

/** Writes resolved values into the form. Returns labels that could not be filled. */
export async function fillForm(page: Page, resolutions: Resolution[]): Promise<string[]> {
  const failed: string[] = [];
  const refused = (r: Resolution) => {
    if (r.field.required) failed.push(r.field.label);
    else Object.assign(r, { status: "skip", reason: "optional, and the form wouldn't take the answer" });
  };
  const uploads = watchUploads(page);
  for (const r of resolutions) {
    if (r.status !== "fill") continue;
    const f = r.field;
    // Already showing this answer (a site default or saved draft): re-picking can only break it.
    if (f.value && ["prompt", "combobox", "select"].includes(f.kind) && matchOption(String(r.value), [f.value])) continue;
    try {
      const loc = el(page, f.rtId);
      switch (f.kind) {
        case "file":
          await loc.setInputFiles(String(r.value));
          break;
        case "select":
          await loc.selectOption({ label: String(r.value) });
          break;
        case "radio":
        case "checkbox":
        case "checkbox-group":
          if (isTicked(r)) {
            await choose(page, r);
            break;
          }
          if (await loc.evaluate((e) => e.tagName === "SELECT")) {
            await loc.selectOption([...r.value].map((label) => ({ label })));
            break;
          }
          for (const option of r.value) {
            await openCombo(page, f.rtId);
            await page.waitForTimeout(300);
            if (!(await comboOptions(page, f.rtId).pick(option)) || !(await shows(loc, option))) throw new Error("no matching option");
          }
          break;
        case "combobox": {
          const value = String(r.value);
          await openCombo(page, f.rtId);
          const typing = (await loc.evaluate((e) => e.tagName)) === "INPUT";
          // An option that is on show already is simply clicked.
          await page.waitForTimeout(300);
          const listed = matchOption(value, (await comboOptions(page, f.rtId).allInnerTexts()).map((t) => t.trim()).filter(Boolean));
          if (listed && (await comboOptions(page, f.rtId).pick(listed).catch(() => false)) && (await shows(loc, listed))) {
            r.value = r.shown = listed; // the record says what the form shows
            break;
          }
          // Typing filters the menu; a few characters keep option text intact for matching. It starts from an empty box.
          if (typing && (await loc.inputValue())) await loc.fill("");
          if (typing) await loc.pressSequentially(value.replace(/^the\s+/i, "").replace(/,.*$/, "").slice(0, 24), { delay: 15 }).catch(() => {});
          await page.waitForTimeout(700);
          // Only an option that matches the answer is ever chosen; never "whatever is first".
          const shown = (await comboOptions(page, f.rtId).allInnerTexts()).map((t) => t.trim()).filter(Boolean);
          // A list of schools shows the country and website below each name. Two of one name can't be told apart.
          const names = shown.map((o) => o.split("\n")[0].trim());
          const name = matchOption(value, names);
          const pick = name && names.filter((n) => n === name).length === 1 ? shown[names.indexOf(name)] : undefined;
          if (!name || !pick || !(await comboOptions(page, f.rtId).pick(pick))) {
            await page.keyboard.press("Escape").catch(() => {});
            // A box that only suggests (a street address) keeps what is typed. One that needs a pick empties itself.
            if (f.options.length || !typing) throw new Error("no matching option");
            await loc.fill(value);
            await loc.evaluate((e: HTMLInputElement) => e.blur()); // Tab would take whichever option is first
            await page.waitForTimeout(500);
            if (!holds(await loc.inputValue(), value)) throw new Error("no matching option");
            r.value = r.shown = await loc.inputValue();
          } else if (await shows(loc, name)) r.value = r.shown = name;
          break;
        }
        case "prompt":
          r.value = await pickPrompt(page, f.rtId, String(r.value), f.label);
          break;
        default:
          if (f.format && f.kind === "text") {
            // A box with a calendar only takes a date that is typed, and Tab closes the calendar.
            await loc.fill("");
            await loc.pressSequentially(String(r.value), { delay: 30 });
            await loc.press("Tab");
            await page.waitForTimeout(300);
            if (!holds(await loc.inputValue(), String(r.value), f.format)) {
              // Paylocity's box has its slashes in place already and takes only the digits, from the start.
              await loc.click();
              await loc.press("Home");
              await loc.pressSequentially(String(r.value).replace(/\D/g, ""), { delay: 30 });
              await loc.press("Tab");
            }
          } else if (await tagBox(loc).count()) {
            const added = (await tagBox(loc).textContent()) ?? "";
            for (const item of listItems(String(r.value)).filter((i) => !added.includes(i))) {
              await loc.fill(item);
              await loc.press("Enter");
            }
          } else await loc.fill(String(r.value));
      }
    } catch {
      if (!isTicked(r)) refused(r); // a tick gets a second try below
    }
  }
  const file = resolutions.find((r) => r.status === "fill" && r.field.kind === "file");
  if (!(await uploads.done(file ? 60_000 : 0)) && file) failed.push(`${file.field.label}: the upload didn't finish`);
  // A page may redraw itself when an upload finishes and lose a tick made in the meantime.
  for (const r of resolutions) {
    if (r.status !== "fill" || !isTicked(r) || (await chosen(page, r))) continue;
    await choose(page, r).catch(() => {});
    if (!(await chosen(page, r))) refused(r);
  }
  // Some boxes empty themselves unless one of their own suggestions is picked, so what the page
  // shows is read back: an answer that didn't stick is never reported as given.
  const typed = resolutions.filter((r) => r.status === "fill" && TYPED.includes(r.field.kind) && String(r.value));
  if (typed.length) {
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.waitForTimeout(500);
  }
  for (const r of typed) {
    if (r.status !== "fill") continue;
    const loc = el(page, r.field.rtId);
    const want = String(r.value);
    const items = await holdsItems(loc, want);
    if (items !== undefined) {
      if (!items) refused(r);
      continue;
    }
    const shown = () => loc.inputValue().catch(() => undefined);
    let now = await shown();
    if (now === undefined) continue; // not a box whose text can be read
    if (!now.trim() && (await pickSuggestion(page, loc, want).catch(() => false))) now = (await shown()) ?? "";
    if (!holds(now, want) && PAY.test(r.field.label) && firstNumber(want)) {
      // A digits-only box runs "$45,000 to $55,000" together. It gets the first figure alone.
      r.value = firstNumber(want)!;
      await loc.fill(r.value).catch(() => {});
      now = (await shown()) ?? "";
    }
    if (!holds(now, String(r.value), r.field.format)) {
      await loc.fill("").catch(() => {});
      refused(r);
    }
  }
  return failed;
}

/** Follows what the page sends while it is being filled: most sites upload a file as soon as it is chosen. */
function watchUploads(page: Page) {
  const open = new Set<Request>();
  const start = (r: Request) => void (/^(POST|PUT)$/.test(r.method()) && ["fetch", "xhr"].includes(r.resourceType()) && open.add(r));
  const end = (r: Request) => void open.delete(r);
  page.on("request", start).on("requestfinished", end).on("requestfailed", end);
  return {
    /** Waits until nothing has been on its way for a second; false when that takes longer than `ms`. */
    async done(ms: number): Promise<boolean> {
      const until = Date.now() + ms;
      for (let quiet = 0; ms && quiet < 4 && Date.now() < until; ) {
        await page.waitForTimeout(250);
        quiet = open.size ? 0 : quiet + 1;
      }
      page.off("request", start).off("requestfinished", end).off("requestfailed", end);
      return open.size === 0;
    },
  };
}

/** Other names for "an online job board" in an employer's own list of sources, tried in order. */
const HEARD = /how did you (hear|find|learn)|where did you (hear|find|see)|\bsource\b/i;
const HEARD_SEARCHES = ["Job Board", "Other", "Website"];
const HEARD_OPTION = /^(other )?(online |internet )?(job ?(board|site)s?|((company|corporate|our|career|careers) )*(web ?site|web site|career site|careers page))( other)?$|^other$/;

/**
 * Workday's search-and-pick prompts: type the answer, press Enter, and choose the offered option
 * that matches it (one level of nesting, e.g. "Job Board" > "LinkedIn"). A search with a single
 * result picks it by itself, so what ended up chosen is always checked. Returns it, or throws when nothing matches.
 */
async function pickPrompt(page: Page, rtId: string, value: string, label: string): Promise<string> {
  const loc = el(page, rtId);
  const wrapper = loc.locator('xpath=ancestor::*[starts-with(@data-automation-id, "formField-")][1]');
  const chosen = async () => (await wrapper.locator('[data-automation-id="selectedItemList"]').innerText({ timeout: 1000 }).catch(() => "")).replace(/\s+/g, " ").trim();
  const heard = HEARD.test(label);
  const match = (texts: string[]) => matchOption(value, texts) ?? (heard ? texts.find((t) => HEARD_OPTION.test(normalize(t))) : undefined);
  const close = async () => {
    await page.keyboard.press("Escape").catch(() => {});
    await page.locator("h2, h3").first().click({ timeout: 2000 }).catch(() => {}); // an open list swallows the next field's click
    await page.waitForTimeout(400);
  };
  /** What is chosen, when it's right. A wrong pick is taken out again. */
  const settled = async () => {
    const now = await chosen();
    if (!now || match([now])) return now;
    await wrapper.locator('[data-automation-id="DELETE_charm"]').first().click({ timeout: 3000 }).catch(() => {});
    await page.waitForTimeout(600);
    return "";
  };
  const already = await settled();
  if (already) return already;
  for (const search of heard ? [value, ...HEARD_SEARCHES] : [value]) {
    await loc.click({ timeout: 5000 });
    await loc.fill(search.slice(0, 40));
    await page.keyboard.press("Enter");
    await page.waitForTimeout(1500);
    for (let level = 0; level < 2 && !(await chosen()); level++) {
      const options = page.locator('[data-automation-id="promptOption"], [data-automation-id="promptLeafNode"]').filter({ visible: true });
      const texts = (await options.allInnerTexts()).map((t) => t.replace(/\s+/g, " ").trim());
      const pick = match(texts);
      if (!pick) break;
      await options.nth(texts.indexOf(pick)).click({ timeout: 5000 });
      await page.waitForTimeout(1200);
    }
    const done = await settled();
    await close();
    if (done) return done;
  }
  throw new Error("no matching option");
}

export interface Sent {
  outcome: "submitted" | "unconfirmed" | "failed" | "blocked";
  detail: string;
  stop?: Stop;
  /** What the page said once it was sent, when that reads as a confirmation. */
  said?: string;
}

/** Said by a page that still has more to fill in. */
const UNFINISHED = /\bstep \w+ (of|\/) \w+\b|\bstep (\d+|two|three|four|five) ?:|\bcreate (an|your) (account|profile)\b(?! to (keep|track|view|check|see|follow)\b)|\b(sign|log) in\b(?! to (keep|track|view|check|see|follow)\b)|\bto (begin|start|continue|complete|finish|submit)\b[^.]{0,30}\bapplication\b|\bnext step\b[^.]{0,20}\bbutton\b/i;
const CONFIRM = /thank(s| you)(?! for (your|the) interest in applying)[^.]{0,40}\b(applying|application|submission)\b|thank(s| you) for submitting( (your|the|this|an?) (\w+ )?(application|resume|cv|form|materials|information|details)\b|\s*[.!]|\s*$)|application submitted|you('ve| have) (successfully )?applied|application (has been |was )?(received|submitted|sent)|we('ve| have) received your application|thank(s| you)\b.{0,40}\bwe('ve| have)? (got|received) it\b|successfully (submitted|applied)|\byour (submission|application) was successful\b/i;
/** A page that thanks them and still says it didn't go through, or that something is left to do. */
const FAILED = /\bapplication\b[^.!\n]{0,30}\b(could not|couldn['’]t|cannot|can['’]t|was not|wasn['’]t|has not been|failed to) (be )?(submit|process|sen[dt]|receiv|complet|sav|accept)\w*|\b(unable|failed) to (submit|process|send|receive) (your|the) application\b|\b(could not|couldn['’]t|(was|were) unable to) (accept|submit|process|receive|save|send|upload) (it|this|your|the)\b|\bflagged as\b/i;
/** The site plainly has it, whatever else the page says. */
const RECEIVED = /application (has been |was )?(successfully )?(received|submitted)\b|received your application|successfully (submitted|applied)/i;
const NOT_DONE = /\b(is|are) missing\b|\bprint (this|the|and)\b|\bsign (it|and|the)\b[^.!\n]{0,30}\b(mail|return|send|fax)\b|\byou have \d+ (hours?|days?) to\b|\b(choose|select|pick) a (job|position|role)\b|\b(was|were|is) not accepted\b|\bone (more|last|final) (thing|step)\b|\b(complete|take|finish) (the|an|our|your) (\w+ )?(assessment|questionnaire|test)\b|\bto finali[sz]e\b|(?<!\b(if|once|when|after|until) )\bthis (position|job|role|posting) (has been|is|was) (already |now )?(filled|closed)\b|\b(position|job|posting|role)\b[^.!\n]{0,20}\b(no longer|not) (open|available)\b|\b(not able|unable|could not|couldn['’]t|cannot|can['’]t)\b[^.!\n]{0,30}\b(record|read|open|find|verify)\b[^.!\n]{0,30}\b(application|resume|file|document|e-?mail)\b|\b(resume|file|document)\b[^.!\n]{0,20}\b(could not|couldn['’]t|cannot|can['’]t) be\b|\bapplication is (still )?(pending|on hold)\b|\bto finish\b|\balmost (done|there|finished)\b|\b(check|open) your (inbox|e-?mail)\b[^.!\n]{0,40}\b(finish|complete|confirm|verify)\b|\bwent wrong\b|\b(an|unexpected|server) error\b|\berror (has )?occurred\b|\bthere (was|is) (a|an) [^.!\n]{0,20}(problem|error|issue)\b|\b(start(ed|ing)|resum(e|ing)|continu(e|ing)|finish(ing)?|complet(e|ing)) your application\b|\bdraft\b[^.!\n]{0,30}\bsaved\b|\bsaved\b[^.!\n]{0,20}\bdraft\b|\bsession (has )?(expired|timed out|ended)\b|\b(position|job|posting|role) is (now |already )?closed\b|\b(not|no longer) (currently )?accepting applications\b|\balready applied\b|\bpreviously applied\b|\btry again\b|\b(confirm|verify|activate) your (e-?mail|address|account)\b|\b(or|until|unless|before)\b[^.!\n]{0,60}\bapplication\b[^.!\n]{0,20}\b(will not|won['’]t|can(not| be))\b|\bapplication (is|remains) (incomplete|not complete)/i;
const SENT_BACK = /\b(can['’]t|cannot|must not|should not) be (left )?(blank|empty)\b|^please (select|enter|fill (in|out)|choose|complete|provide|answer)\b|\b(is|are) (a )?required( field)?[.!]?$|\b(is|are) (invalid|not valid|not a valid [\w -]+)[.!]?$/i;
const CONFIRM_URL = /\/(thank-?you|thanks|confirmation|confirmed|success|submitted|application-submitted)\b/i;
/** Greenhouse emails a code when it doubts a person is there. It is yours to enter, unless you had the tool do it (email.enterCodes). */
const EMAILED_CODE = /verification code was sent to|confirm you('re| are) (a )?human/i;
/** Starts the reason of an application a site stopped to ask for a person. */
const HUMAN_CHECK = "the site asked for a human check";
/** Google's "I'm not a robot" box, and not the badge it shows on pages that ask nothing. */
const ROBOT_BOX = ':is(iframe[src*="recaptcha"][src*="size=normal"], iframe[src*="recaptcha"][src*="size=compact"])';
const CHALLENGE = 'iframe[src*="recaptcha"][src*="bframe"], iframe[src*="hcaptcha"], iframe[src*="challenges.cloudflare"], iframe[title*="challenge" i]';

/**
 * The button that sends the application. Postings carry others that look like it: an "Apply" button
 * above the form that only scrolls down to it, "Apply with LinkedIn", "Autofill my application".
 */
async function submitButton(page: Page) {
  const buttons = page.locator('button, input[type=submit], [role=button]').filter({ visible: true });
  const i = await buttons.evaluateAll((els) => {
    const score = (el: Element) => {
      const text = ((el as HTMLInputElement).value || el.textContent || el.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim();
      const form = el.closest("form");
      const sends = (el.getAttribute("type") ?? "").toLowerCase() === "submit" && Boolean(form?.querySelector("input[type=file], input[type=email], textarea"));
      if (/linkedin|indeed|google|facebook|seek|autofill|auto-fill|resume|save|draft|alert/i.test(text)) return 0;
      if (/^submit\b.*\bapplication\b|^send (my |your )?application\b/i.test(text)) return 4;
      if (/^submit\b/i.test(text)) return 3;
      if (sends) return 2;
      return form && /^(apply( now| for this job)?|send|finish)$/i.test(text) ? 1 : 0;
    };
    const scores: number[] = els.map(score);
    const best = Math.max(0, ...scores);
    return best ? scores.lastIndexOf(best) : -1; // the form's own button comes after any repeated above it
  });
  return i < 0 ? null : buttons.nth(i);
}


export interface PageState {
  url: string;
  lines: Set<string>;
}

/** What a page shows before Submit is pressed, to tell what the site answers. */
export async function pageState(page: Page): Promise<PageState> {
  const text = await page.locator("body").innerText({ timeout: 5000 }).catch(() => "");
  return { url: page.url(), lines: new Set(text.split("\n").map((l) => l.trim())) };
}

async function challenged(page: Page): Promise<boolean> {
  for (const frame of await page.locator(CHALLENGE).all()) if (await frame.isVisible().catch(() => false)) return true;
  return false;
}

/** Visitor counters, error reporters and human checks, by host alone: an address can hold an employer's name. */
const TRACKERS =
  /(^|\.)(google-analytics\.com|googletagmanager\.com|doubleclick\.net|googleadservices\.com|google\.com|gstatic\.com|facebook\.com|ads\.linkedin\.com|segment\.(io|com)|sentry\.io|bugsnag\.com|hotjar\.(io|com)|clarity\.ms|browser-intake-[\w-]+\.com|nr-data\.net|fullstory\.com|amplitude\.com|mixpanel\.com|heapanalytics\.com|hcaptcha\.com|recaptcha\.net|challenges\.cloudflare\.com|cloudflareinsights\.com|analytics\.tiktok\.com|bat\.bing\.com|cookielaw\.org|onetrust\.com)$/i;

const CODE_BOX = "#security-input-";
export const asksForCode = (page: Page) => page.locator(`${CODE_BOX}0`).isVisible().catch(() => false);
/** Types an emailed code into its boxes, one character in each. False when they don't hold it. */
export async function enterCode(page: Page, code: string): Promise<boolean> {
  for (const [i, c] of [...code].entries()) await page.locator(`${CODE_BOX}${i}`).fill(c, { timeout: 3000 }).catch(() => {});
  const shown = await page.locator(`input[id^="${CODE_BOX.slice(1)}"]`).evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value).join(""));
  return shown === code;
}

/** Clicks submit once and reports what the page did. Never retries, never works around a CAPTCHA. */
export async function submitForm(page: Page): Promise<Sent> {
  const button = await submitButton(page);
  if (!button) return { outcome: "failed", detail: "no submit button found" };
  const before = await pageState(page);
  const home = new URL(before.url).hostname;
  let sent = false;
  const watch = (r: Request) => {
    if (mayCarryForm(r, home)) sent = true;
  };
  page.on("request", watch);
  try {
    await button.evaluate((b) => b.setAttribute("data-rt-pressed", "")).catch(() => {});
    await button.click();
    const result = await readOutcome(page, before);
    // Still on the form and nothing went out: it was never sent, so trying again is safe.
    if (result.outcome === "unconfirmed" && !sent && page.url() === before.url) {
      if (await page.locator(ROBOT_BOX).filter({ visible: true }).count()) return { outcome: "blocked", detail: `${HUMAN_CHECK} ("I'm not a robot")`, stop: "human_check" };
      // Cloudflare's check has no picture to solve: the form just waits for it, with its button saying "Submitting".
      if (await page.locator('script[src*="challenges.cloudflare.com/turnstile"]').count()) return { outcome: "blocked", detail: `${HUMAN_CHECK} before it would send`, stop: "human_check" };
      if (!(await submitButton(page))) return result;
      return { outcome: "failed", detail: `the form never sent anything after Submit was pressed; it is safe to try again`, stop: "never_sent" };
    }
    return result;
  } finally {
    page.off("request", watch);
  }
}

/** Whether a request may carry the application: some employers' forms post to another company's server, so anything but a tracker counts. */
const mayCarryForm = (r: Request, home: string) => {
  const host = new URL(r.url()).hostname;
  return ["POST", "PUT"].includes(r.method()) && ["document", "fetch", "xhr"].includes(r.resourceType()) && (host === home || !TRACKERS.test(host));
};

/** Waits while a person finishes a form themselves, until the page confirms it or they close the window. "maybe": they pressed a button that sends, something went out, and nothing confirmed it. */
export async function sentByPerson(page: Page): Promise<"confirmed" | "maybe" | "no"> {
  const before = await pageState(page);
  const home = URL.canParse(before.url) ? new URL(before.url).hostname : "";
  // Many forms save themselves while they are filled in, so a request counts only after the form was sent off by hand.
  let pressed = false;
  let sent = false;
  await page.exposeBinding("rtPressed", () => void (pressed = true));
  const listen = () => {
    const tell = () => void (window as unknown as { rtPressed: () => void }).rtPressed();
    document.addEventListener("submit", tell, true);
    document.addEventListener("click", (e) => {
      const button = (e.target as Element | null)?.closest?.("button, input[type=submit], [role=button], a");
      if (button && /submit|send|apply|finish|complete/i.test(`${button.textContent} ${(button as HTMLInputElement).value ?? ""} ${button.getAttribute("aria-label") ?? ""}`)) tell();
    }, true);
  };
  await page.addInitScript(listen);
  for (const frame of page.frames()) await frame.evaluate(listen).catch(() => {});
  page.on("request", (r) => void (pressed && mayCarryForm(r, home) && (sent = true)));
  while (!page.isClosed()) {
    await page.waitForTimeout(1000).catch(() => {});
    if (await confirms(page, before)) return "confirmed";
  }
  return sent ? "maybe" : "no";
}

/** Whether something is left to do. A page that still asks for things isn't the end of the form, whatever it thanks them for. */
async function unfinished(page: Page, news: string): Promise<boolean> {
  // Another button that sends or goes on means they are still on the form. The one just pressed often stays on the page.
  const go = await page.locator(":is(button, input[type=submit], [role=button]):not([data-rt-pressed], footer *, header *, nav *)").filter({ visible: true }).evaluateAll((els) => els.some((e) => /^(submit|send|finish|next|continue|save (and|&) continue)( (my|your|the))?( application)?$/i.test(((e as HTMLInputElement).value || e.textContent || "").trim()))).catch(() => false);
  return go || UNFINISHED.test(news) || (await page.locator(":is(input:not([type=hidden], [type=search], [type=submit]), textarea, select):not(footer *)").filter({ visible: true }).count().catch(() => 0)) > 1;
}

/** A posting may thank you for your interest before anything is sent, so only words that are new count. */
async function confirms(page: Page, before: PageState): Promise<boolean> {
  const now = await pageState(page);
  const news = [...now.lines].filter((l) => !before.lines.has(l)).join("\n");
  if (FAILED.test(news) || NOT_DONE.test(news) || (await unfinished(page, news))) return false;
  return CONFIRM.test(news) || (now.url !== before.url && CONFIRM_URL.test(new URL(now.url).pathname));
}

/** After a submit click: what the page says happened. Reads up to three times as it settles. */
export async function readOutcome(page: Page, before: PageState): Promise<Sent> {
  await Promise.race([page.waitForLoadState("networkidle", { timeout: 20_000 }).catch(() => {}), page.waitForTimeout(20_000)]);
  await page.waitForTimeout(1500);

  // Some confirmations render late or after a redirect: read the page up to three times.
  let body = "";
  for (let i = 0; i < 3; i++) {
    body = (await page.locator("body").innerText({ timeout: 1000 }).catch(() => "")) ?? "";
    // A posting may thank you for your interest before anything is sent: only words that are new count.
    const news = body.split("\n").filter((l) => !before.lines.has(l.trim())).join("\n");
    if (await challenged(page)) break;
    // Some check behind the scenes and only say so afterwards: "Please fill in the CAPTCHA and try again."
    if (/captcha\b[^.\n]{0,40}\b(try again|failed|required|invalid|incorrect|error)\b|\b(fill in|complete|solve) the captcha\b/i.test(news) && !RECEIVED.test(news)) return { outcome: "blocked", detail: `${HUMAN_CHECK} with a CAPTCHA`, stop: "human_check" };
    const failed = news.split("\n").find((l) => FAILED.test(l));
    // "Received. If you were unable to upload your transcript, email it": sending it again would be a second application.
    if (failed && RECEIVED.test(news)) return { outcome: "unconfirmed", detail: `the site said it has the application, and also: "${failed.trim().slice(0, 200)}"` };
    if (failed) return { outcome: "failed", detail: `the site said: "${failed.trim().slice(0, 200)}"` };
    if (NOT_DONE.test(news)) return { outcome: "unconfirmed", detail: `the site said: "${news.split("\n").find((l) => NOT_DONE.test(l))?.trim().slice(0, 200)}"` };
    if (!(await unfinished(page, news))) {
      if (CONFIRM.test(news)) return { outcome: "submitted", detail: "confirmation page recognized", said: news };
      if (page.url() !== before.url && CONFIRM_URL.test(new URL(page.url()).pathname)) return { outcome: "submitted", detail: `the site moved to a confirmation page (${page.url()})`, said: news };
    }
    await page.waitForTimeout(2500);
  }
  if (EMAILED_CODE.test(body)) return { outcome: "blocked", detail: `${HUMAN_CHECK} with a code it emailed to you`, stop: "human_check" };
  if (await challenged(page)) return { outcome: "blocked", detail: `${HUMAN_CHECK} with a CAPTCHA`, stop: "human_check" };
  // A message about an error is new text; "no-errors" on a wrapper is only a class name.
  const invalid = await page.locator('[aria-invalid="true"], [class*="error" i]:visible').evaluateAll(
    (els, old) => els.filter((el) => el.getAttribute("aria-invalid") === "true" || (!/\b(no|without|has-no)[-_]?errors?\b/i.test(el.getAttribute("class") ?? "") && (el.textContent ?? "").trim() !== "" && (el as HTMLElement).innerText.split("\n").some((l) => l.trim() && !old.includes(l.trim())))).length,
    [...before.lines],
  );
  // The same form again, naming what it still wants: the site took nothing.
  const wants = body.split("\n").map((l) => l.trim()).find((l) => !before.lines.has(l) && SENT_BACK.test(l));
  if (wants && (await submitButton(page)) && (await unfinished(page, ""))) return { outcome: "blocked", detail: `the form came back and said: "${wants.slice(0, 250)}"` };
  if (invalid > 0 && page.url() === before.url) return { outcome: "failed", detail: `${invalid} field(s) flagged by the site after submit` };
  return { outcome: "unconfirmed", detail: `no confirmation text recognized (now at ${page.url()})` };
}
