import type { Page } from "playwright";
import { hiringSystem } from "../lookup.ts";
import { asksForContact, fillsFromResume } from "./background.ts";

export type FieldKind =
  | "text" | "email" | "tel" | "url" | "number" | "date" | "textarea"
  | "select" | "radio" | "checkbox" | "checkbox-group" | "file" | "combobox"
  /** A search-and-pick input (Workday's prompts): type, then choose from what the site offers. */
  | "prompt";

export interface FormField {
  /** Stable handle written onto the element as data-rt-id. Radio/checkbox groups key options separately. */
  rtId: string;
  kind: FieldKind;
  label: string;
  required: boolean;
  options: string[];
  /** How a date box wants its date written, such as "MM/DD/YYYY". */
  format?: string;
  /** The most characters a box for written text takes, when it sets a limit. */
  max?: number;
  /** For radio and checkbox groups: option label -> element handle. A checkbox group without them is a list that takes several choices. */
  optionIds?: Record<string, string>;
  /** The last titles and lines of text on the page before this box, word for word. */
  under?: string;
  /** What the form prints under the question's title. */
  note?: string;
  /** What the form already says (a site default or an earlier draft), if anything. */
  value?: string;
  /** For a start or end date: whether it belongs to a school or a job on the form. */
  section?: "education" | "employment";
  /** True for a box about a past job or a school, where the applicant's own contact details are wrong. */
  history?: boolean;
  /** Its own words, when the terms beside it have been added to its label. */
  says?: string;
  /** True when it agrees to terms that couldn't be found on the page, or not in full. */
  unreadTerms?: boolean;
  /** A contact detail that may be someone else's, such as a reference's. */
  unclear?: boolean;
}

/** Ends the label of an upload box that wants a recording. */
export const VIDEO = " (a video you record)";
/** The label of a box the form gives no question for that can be read. */
export const UNREAD = "Unlabeled question";

/**
 * Reads the application form on the page into a list of labeled fields. Lists already in `known`
 * stay closed: opening an address box again can make it swap the address for its own suggestion.
 */
export async function extractFields(page: Page, known: ReadonlySet<string> = new Set()): Promise<FormField[]> {
  const ownSite = hiringSystem(page.url()) === "employer site";
  const fields: (FormField & { many?: boolean })[] = await page.evaluate(([ownSite, unread, video]) => {
    // Boxes above the window's top edge count as hidden, so a form that was scrolled down is read from its start.
    for (const e of [document.scrollingElement, ...document.querySelectorAll("*")]) if (e && e.scrollTop > 0) e.scrollTo({ top: 0, behavior: "instant" }); // some sites glide there otherwise, and the form is read halfway
    // Continue from an earlier reading of the page: questions can appear while a form is filled in.
    let counter = Math.max(0, ...[...document.querySelectorAll("[data-rt-id^=rt]")].map((e) => Number(e.getAttribute("data-rt-id")!.slice(2)) || 0));
    const tag = (el: Element) => {
      const existing = el.getAttribute("data-rt-id");
      if (existing) return existing;
      const id = `rt${++counter}`;
      el.setAttribute("data-rt-id", id);
      return id;
    };
    const textOf = (node: Element | null): string => {
      if (!node) return "";
      const clone = node.cloneNode(true) as Element;
      clone.querySelectorAll("input,select,textarea,option,ul,[role=listbox],[aria-haspopup=listbox],script,style,svg").forEach((n) => n.remove());
      return (clone.textContent ?? "").replace(/\s+/g, " ").trim();
    };
    const visible = (el: Element) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return (
        r.width > 2 && r.height > 2 && s.visibility !== "hidden" && s.display !== "none" && s.opacity !== "0" &&
        r.right > 0 && r.bottom > 0 && r.left < innerWidth + 50
      );
    };
    const container = (el: Element) =>
      el.closest("[data-automation-id^='formField-'],.application-question,.field,.form-group,.form-field,[class*='question'],[class*='Field'],[class*='field'],fieldset,li");
    // Ashby, Lever, Breezy and Paylocity wrap each question in an entry whose title is not tied to the control.
    const entryOf = (el: Element) => el.closest(".ashby-application-form-field-entry,fieldset[class*='ashby-application-form'],.application-question,li.question,.desired-salary,.editable-screener");
    /** Ashby asks about a school in several boxes of one entry, each under a title of its own. */
    const SCHOOLS = ".ashby-application-form-input-education-entry";
    const schoolBox = (el: Element): string => {
      const entry = el.closest(SCHOOLS);
      for (let p = el.parentElement; entry && p && p !== entry; p = p.parentElement) {
        const title = textOf(p.querySelector(".ashby-application-form-question-title"));
        const part = el.tagName === "SELECT" ? (textOf(el.querySelector("option")).match(/month|year/i)?.[0].toLowerCase() ?? "") : "";
        if (title) return part ? title.replace(/\s*\*?$/, ` ${part}`) : title;
      }
      return "";
    };
    const entryTitle = (el: Element) => entryOf(el)?.querySelector(".ashby-application-form-question-title,.application-label .text,.application-label,h3,.form-group > p") ?? null;
    /** Text of the nearest wrapper that says something and holds no other question. */
    const nearbyText = (el: Element): string => {
      const name = (el as HTMLInputElement).name;
      for (let p = el.parentElement, d = 0; p && d < 6; p = p.parentElement, d++) {
        if ([...p.querySelectorAll<HTMLInputElement>("input:not([type=hidden]),select,textarea")].some((x) => x !== el && (!name || x.name !== name))) return "";
        const t = textOf(p);
        if (t) return t.slice(0, 300);
      }
      return "";
    };
    /** The nearest wrapper that names a school or an employer says which block a date is in. */
    const sectionOf = (el: Element): "education" | "employment" | undefined => {
      for (let p = el.parentElement, d = 0; p && d < 10; p = p.parentElement, d++) {
        const t = [...p.querySelectorAll("label,legend,h1,h2,h3,h4,h5")].map(textOf).join(" | ");
        const school = /\b(school|university|college|degree)\b/i.test(t);
        const job = /\b(company|employer|job title|employment)\b/i.test(t);
        if (school !== job) return school ? "education" : "employment";
        if (school) return undefined;
      }
      return undefined;
    };
    /** Pinpoint: a label tied to nothing, in the nearest wrapper that holds no other question. */
    const looseLabel = (el: Element): HTMLLabelElement | undefined => {
      const name = (el as HTMLInputElement).name;
      for (let p = el.parentElement, d = 0; p && d < 7; p = p.parentElement, d++) {
        const others = [...p.querySelectorAll<HTMLInputElement>("input:not([type=hidden]),select,textarea")].filter((x) => x !== el && (!name || x.name !== name));
        if (others.some(visible)) return undefined;
        const loose = [...p.querySelectorAll("label")].find((l) => !l.control && !l.hasAttribute("aria-labelledby") && textOf(l));
        // The label asks the list drawn between it and these buttons (Paylocity).
        if (loose && el.matches("[type=radio],[type=checkbox]") && [...p.querySelectorAll("[role=combobox],button[aria-haspopup=listbox]")].some((x) => !x.contains(el) && loose.compareDocumentPosition(x) & Node.DOCUMENT_POSITION_FOLLOWING && x.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) return undefined;
        if (loose) return loose;
      }
      return undefined;
    };
    /** A star drawn by the page's styling is in no text. */
    const starred = (label?: Element) =>
      Boolean(label && [label, ...label.querySelectorAll("*")].some((e) => ["::before", "::after"].some((side) => /[*✱]/.test(getComputedStyle(e, side).content))));
    const seenVideo = new Set<Element>();
    const questionLabel = (el: Element): string => {
      const titled = schoolBox(el) || textOf(entryTitle(el));
      if (titled) return titled;
      // Workday wraps each question in formField-*, whose <label> is the question; its controls'
      // own aria-labels add the current value ("Country United States of America Required").
      const wd = el.closest('[data-automation-id^="formField-"]');
      if (wd) {
        const t = textOf(wd.querySelector("label,legend"));
        if (t) return t;
      }
      // BambooHR: a list's own aria-label adds what it shows ("State –Select–"), and the upload box is only called "file-input".
      const bamboo = textOf(el.closest('[data-fabric-component$="InputWrapper"]')?.querySelector("label") ?? null);
      if (bamboo) return bamboo;
      if (el.getAttribute("aria-label") === "file-input") {
        for (let p = el.parentElement, d = 0; p && d < 5; p = p.parentElement, d++) {
          const t = textOf(p).replace(/choose file|no file selected|\*/gi, "").trim();
          if (t) return t.slice(0, 100);
        }
      }
      const labelledBy = el.getAttribute("aria-labelledby");
      if (labelledBy) {
        const t = labelledBy.split(/\s+/).map((id) => textOf(document.getElementById(id))).join(" ").trim();
        if (t) return t;
      }
      const aria = el.getAttribute("aria-label");
      if (aria) return aria;
      const input = el as HTMLInputElement;
      if (input.labels?.length) {
        const t = textOf(input.labels[0]);
        if (t) return t;
      }
      const loose = looseLabel(el);
      if (loose) return textOf(loose);
      const c = container(el);
      if (c) {
        const l = c.querySelector("legend,label,.application-label,[class*='label'],[class*='Label']");
        const t = textOf(l);
        if (t) return t;
      }
      // In a table, the head of the column asks and the row says which job or person.
      const cell = el.closest<HTMLTableCellElement>("td");
      const head = textOf(cell?.closest("table")?.querySelector("tr")?.children[cell.cellIndex] ?? null);
      if (cell && head && !cell.closest("tr")!.querySelector("th[scope=col]")) {
        // A row called "High school" or "College" says which one.
        const row = textOf(cell.closest("tr")!.children[0]);
        return cell.cellIndex > 0 && row !== head && /[a-z]{3}/i.test(row) && row.length <= 60 && !cell.closest("tr")!.children[0].querySelector("input,select,textarea") ? `${row}: ${head}` : head;
      }
      const left = cell?.previousElementSibling;
      if (left && !left.querySelector("input,select,textarea") && /\w{2}/.test(textOf(left))) return textOf(left);
      if (/^(your |full |first |last |family |given )?(name|e-?mail|phone|city|state|zip)\b/i.test(input.placeholder ?? "")) return input.placeholder;
      // A heading just above the field (Breezy: <div class="section-header"><h3>Cover Letter</h3></div><textarea>).
      const prev = el.previousElementSibling;
      if (prev && !prev.querySelector("input,select,textarea")) {
        const t = textOf(prev);
        if (t && t.length <= 120) return t;
      }
      return nearbyText(el) || input.placeholder || input.name || "";
    };
    /** The words around or just before a set of buttons, which are its question when no label says so. */
    const asksNearby = (el: Element): string => {
      const name = (el as HTMLInputElement).name;
      const controls = (e: Element) => [...e.querySelectorAll<HTMLInputElement>("input:not([type=hidden]),select,textarea")];
      const mine = (e: Element) => controls(e).every((x) => x === el || (name && x.name === name));
      let set = el.closest("label") ?? el;
      while (set.parentElement && set.parentElement !== document.body && mine(set.parentElement)) {
        set = set.parentElement;
        const clone = set.cloneNode(true) as Element;
        for (const x of controls(clone)) (x.closest("label") ?? (x.id ? [...clone.querySelectorAll("label")].find((l) => l.htmlFor === x.id) : undefined))?.remove();
        const t = textOf(clone);
        if (/\w{2}/.test(t) && !controls(set).some((x) => x.value === t)) return t.slice(0, 300);
      }
      for (let p = set.previousSibling; p; p = p.previousSibling) {
        if (p instanceof Element && (p.matches("input,select,textarea,label") || controls(p).length)) return "";
        const t = p instanceof Element ? textOf(p) : (p.textContent ?? "").replace(/\s+/g, " ").trim();
        if (/\w{2}/.test(t)) return t.slice(0, 300);
      }
      return "";
    };
    const groupLabel = (el: Element): string => {
      const titled = textOf(entryTitle(el));
      if (titled) return titled;
      const wd = el.closest('[data-automation-id^="formField-"]');
      if (wd) {
        const t = textOf(wd.querySelector("legend,label"));
        if (t && t !== textOf(el.closest("label"))) return t;
      }
      const loose = looseLabel(el);
      if (loose) return textOf(loose);
      const group = el.closest("fieldset,[role=radiogroup],[role=group]");
      if (group) {
        const legend = group.querySelector("legend");
        // Over several questions, a legend names the section and not the question.
        const several = [...group.querySelectorAll<HTMLInputElement>("input[type=radio],select,textarea")].some((x) => x !== el && x.name !== (el as HTMLInputElement).name && x.type === (el as HTMLInputElement).type);
        if (legend) return (several && asksNearby(el)) || textOf(legend);
        const by = group.getAttribute("aria-labelledby");
        if (by) return textOf(document.getElementById(by));
        const aria = group.getAttribute("aria-label");
        if (aria) return aria;
      }
      const c = el.closest(".application-question,[class*='question'],.field,.form-group");
      const l = c?.querySelector(".application-label,label,[class*='label']");
      const box = el as HTMLInputElement;
      // A box on its own says what it is itself.
      if (box.type === "checkbox" && (!box.name || [...document.getElementsByName(box.name)].filter((x) => (x as HTMLInputElement).type === "checkbox").length === 1)) return c ? textOf(l ?? null) : box.name;
      // The first label in the wrapper may be the first answer's own.
      if (l && !l.contains(el) && !((l as HTMLLabelElement).control as HTMLInputElement | null)?.matches("[type=radio],[type=checkbox]")) return textOf(l);
      return asksNearby(el) || (el as HTMLInputElement).name;
    };
    // An unlabeled box that sits alone in its wrapper ("[ ] I agree to the terms...") is labeled by the wrapper's text.
    const ownText = (el: HTMLInputElement) => {
      const p = el.parentElement;
      return p && p.querySelectorAll("input").length === 1 ? textOf(p).slice(0, 4000) : "";
    };
    const optionLabel = (el: HTMLInputElement) =>
      (el.labels?.length ? textOf(el.labels[0]) : "") || el.getAttribute("aria-label") || ownText(el) || el.value;
    const requiredOf = (el: Element, rawLabel: string) => {
      const c = container(el);
      return (
        (el as HTMLInputElement).required ||
        el.getAttribute("aria-required") === "true" ||
        /[*✱]|\(required\)/i.test(rawLabel) ||
        Boolean(entryTitle(el)?.matches("[class*='_required_']")) ||
        starred((el as HTMLInputElement).labels?.[0] ?? looseLabel(el)) ||
        Boolean(c?.querySelector(".required,[aria-required='true']"))
      );
    };
    const clean = (s: string) => s.replace(/[*✱]|\((required|optional)\)/gi, " ").replace(/\s+/g, " ").trim();

    // Choose the form holding the application: prefer one with a file input, then the largest.
    const forms = [...document.querySelectorAll("form")];
    const score = (f: Element) => f.querySelectorAll("input,select,textarea").length + (f.querySelector("input[type=file]") ? 100 : 0);
    const scope: Element =
      document.querySelector('[data-automation-id="applyFlowPage"]') ?? forms.sort((a, b) => score(b) - score(a))[0] ?? document.body;

    // Whose block a box is in. A bare "Phone" is the applicant's only while nothing above it is about someone or somewhere else.
    const PERSON = /\b(contact at|references?|referees?|referred|referral|referrer|emergency|next of kin|supervisor|landlord|manager'?s?|spouse|partner|parent|guardian|dependents?|relatives?|relationship|witness(es)?|notary|preparer|interpreter|recommended (you|the|this|by)|(someone|person|anyone) other than)\b/i;
    const PAST = /^(address history|(your )?(previous|prior|past|former) (address\w*|residences?|landlords?)|residen\w+ history)|^(your |list (your )?)?((employment|work|job|career|educational?|academic) (history|background|record|experience)|(previous|past|prior|former|current|recent|most recent|last) (employ\w*|jobs?|positions?|schools?)|(employer|employment|job|position|school) #?\d+|(education|college|university)$|education #?\d)/i;
    const ASKS_APPLICANT = /\b(you|your)\b(?!.{0,30}\b(relationship|relat(ed|ive)|know))|linked ?in|github|portfolio|website|languages?|skills?|tools|software|salary|resume|cover letter/i;
    const HIGH_SCHOOL = /\b(high|secondary) (school|education)\b/i;
    const MINE = /^(your|personal|applicant|candidate|basic) (contact )?(info\w*|details?|data)\b|^(the )?(applicant|candidate)$|^(tell us )?about you(rself)?$|^your (profile|address|name)$|^(submit your|job) application$|^apply\b/i;
    /** Names a detail and not whose it is. */
    const DETAIL_TITLE = /^((legal|preferred|home|mailing|current|permanent|contact) )?(name|address|phone( number)?|e-?mail( address)?|location|contact|info\w*|details?|links|profile|resume)( (info\w*|details?))?$/i;
    const ORG = /^((name of )?(your |the )?(current|present|previous|last|most recent)( or (current|previous|last|most recent))? (employer|company|organi[sz]ation)( name)?|(employer|company|organi[sz]ation|school|work)('s)? (address|name|location)|(company|employer) you (last )?work(ed)? (for|at)|(name of )?(the )?(company|employer|firm|business|organi[sz]ation|school|college|university|institution)( name| attended)?( #?\d+)?|employer'?s name|(previous|past|prior|former|last|most recent) (employer|company|workplace|job|position|school)|(job|position) title|(position|title) held|reason for leaving|degree( earned)?)$/i;
    /** "Name of business where you last worked", "College or university attended": what follows is about that place. */
    const NAMES_ORG = /\b(name of|where) .{0,30}\b(business|company|employer|firm|school|college|university)\b|\b(business|company|employer|firm|school|college|university)\b.{0,30}\b(attended|worked)\b/i;
    const namesOrg = (t: string) => ORG.test(t) || (t.length <= 70 && NAMES_ORG.test(t) && !/^(have|did|do|are|were|how|why|which|if)\b/i.test(t));
    /** Titles over the address or details of something other than the applicant, on any site. */
    const ELSEWHERE = /^(place|city|country) of birth\b|^birth ?place\b|\b(licen[sc]e|licensure|military service|service record)\b|\bwhich (office|store|location|branch|restaurant|site)\b|\b(office|store|branch|restaurant) (you|location|preference)/i;
    const bare = (t: string) => t.replace(/[*✱:]|\((required|optional)\)|^\s*\d+[.)](?=\s*[a-z])/gi, " ").replace(/\s+/g, " ").trim();
    const aboutOthers = (t: string) => t.length <= 80 && ((PERSON.test(t) && (/\b(witness|notary|other than|recommended)\b/i.test(t) || !/\b(position|job|role|apply|application|opening)\b/i.test(t))) || HIGH_SCHOOL.test(t));
    const isHeading = (e: Element) => e.matches("h2,h3,h4,h5,h6,[role=heading]");
    /** Ashby's and Breezy's hints under a question, and the title of a school in its list, say nothing about the next question. */
    const NOTE = ".ashby-application-form-question-description,.question-body";
    const HINT = `${NOTE},.ashby-application-form-input-education-entry-header`;
    // A block's title may be a heading, a line in bold, or plain text that says whose block it is.
    const titles = [...scope.querySelectorAll("h2,h3,h4,h5,h6,[role=heading],b,strong,div,p,span")].filter((e) => {
      if (isHeading(e)) return true;
      if (e.childElementCount || e.closest(`label,legend,h1,h2,h3,h4,h5,h6,button,a,option,li,nav,${HINT}`)) return false;
      const t = bare(textOf(e));
      return t !== "" && t.length <= 60 && !/[.?]$/.test(t) && (aboutOthers(t) || PAST.test(t) || MINE.test(t));
    });
    const jobTitle = `${document.title} ${textOf(document.querySelector("h1"))}`.toLowerCase();
    // Any line of text standing on its own, to say what a second set of contact boxes is about.
    const lines = [...scope.querySelectorAll("h2,h3,h4,h5,h6,div,p,span,b,strong,legend,summary")].filter((e) => !e.childElementCount && visible(e) && !e.closest(`label,button,a,option,li,nav,[role=listbox],[role=alert],[class*='single-value'],${HINT}`) && /\w{3}/.test(textOf(e)) && textOf(e).length <= 120);
    /** Titles of the fieldset, group or section a box stands in, kept from the first box read there. */
    const groupTitles = new Map<Element, string>();
    const groupTitle = (el: Element, label: string): string => {
      let nearest = "";
      for (let g = el.parentElement; g && g !== scope.parentElement; g = g.parentElement) {
        if (!g.matches("fieldset,section,details,[role=group],[role=region]")) continue;
        let title = groupTitles.get(g);
        if (title === undefined) {
          const ids = (g.getAttribute("aria-labelledby") ?? "").split(/\s+/).filter(Boolean);
          const t = bare(g.getAttribute("aria-label") || ids.map((id) => textOf(document.getElementById(id))).join(" ") || textOf(g.querySelector(":scope > legend, :scope > summary")));
          const theirs = aboutOthers(t) || PAST.test(t);
          title = t !== label && (theirs || (ownSite && named && t !== "" && t.length <= 80 && !MINE.test(t) && !DETAIL_TITLE.test(t) && !jobTitle.includes(t.toLowerCase()))) ? t : "";
          groupTitles.set(g, title);
        }
        nearest ||= title;
      }
      return nearest;
    };
    const texts = [...new Set([...titles, ...lines, ...scope.querySelectorAll("legend,summary")])].sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
    let section = ""; // the block a title opened
    let near = ""; // what the boxes just above are about, when no title says
    let mine = 0; // which title saying the boxes are the applicant's these stand under; 0 for none
    let mineSoFar = 0;
    const NUMBERED = /^\s*\d+[.)]\s/;
    let numbered = false; // the block was opened by a numbered title
    let named = false; // the applicant's own name or email has been asked for
    /** Called for each box in page order: the block it is in when that may not be the applicant's own, and `from` when only a box above says so. `whole` when every box in it is about someone else. */
    const whoseBlock = (el: Element, rawLabel: string): { block?: string; from?: "person" | "org"; whole?: boolean; above?: string; mine: number } => {
      const label = bare(rawLabel);
      const before = (e?: Element) => e && Boolean(e.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
      while (before(titles[0])) {
        const title = titles.shift()!;
        const t = bare(textOf(title));
        if (t === label) continue; // the box's own question
        const partOfOwn = numbered && NUMBERED.test(textOf(title));
        if (!DETAIL_TITLE.test(t)) numbered = NUMBERED.test(textOf(title));
        if (aboutOthers(t) || PAST.test(t)) [section, near, mine] = [t, "", 0];
        else if (MINE.test(t)) [section, near, mine] = ["", "", ++mineSoFar];
        // "6. Mailing address" after "5. Anyone we both know?" starts a part of its own.
        else if (DETAIL_TITLE.test(t) && partOfOwn) [section, near, mine] = ["", "", ++mineSoFar];
        // "Address" under "References" is the reference's.
        else if (DETAIL_TITLE.test(t)) section &&= `${section}: ${t}`;
        // On an employer's own site, once they have given their name, a title nobody foresaw ("People who can vouch for you") may open someone else's block.
        else if (isHeading(title)) [section, near, mine] = [ELSEWHERE.test(t) || (ownSite && named && t.length <= 80 && !jobTitle.includes(t.toLowerCase())) ? t : "", "", 0];
      }
      let above: string | undefined; // the last line of text since the box before
      while (before(lines[0])) {
        const t = bare(textOf(lines.shift()!));
        if (t !== label) above = MINE.test(t) ? undefined : t;
      }
      const block = groupTitle(el, label) || section;
      if (!block && /\b(name|e-?mail)\b/i.test(label)) named = true;
      // "What languages do you speak?" under "Parent or guardian" is a question for the applicant again.
      const back = aboutOthers(block) && !HIGH_SCHOOL.test(block) && ASKS_APPLICANT.test(label);
      if (back) section = near = "";
      if (namesOrg(label)) near = ""; // "Company" after "Supervisor" starts the next job
      const found = { block: back ? undefined : block || near || undefined, from: block || !near ? undefined : aboutOthers(near) ? ("person" as const) : ("org" as const), whole: (aboutOthers(block) && !back) || undefined, above, mine };
      if (!el.closest(SCHOOLS) && (aboutOthers(label) || namesOrg(label))) near = label;
      else if (el.closest(SCHOOLS) || /\?$|linkedin|github|portfolio/i.test(label) || label.split(" ").length > 5) near = "";
      return found;
    };

    const out: any[] = [];
    const groups = new Map<string, any>();
    const seen = new Set<Element>();
    for (const el of scope.querySelectorAll('input,select,textarea,[role=combobox],button[aria-haspopup="listbox"],[role=radio],[role=checkbox],[role=switch],[contenteditable=""],[contenteditable=true]')) {
      if (seen.has(el)) continue;
      seen.add(el);
      const role = el.tagName === "INPUT" ? null : el.getAttribute("role");
      if (role === "radio" || role === "checkbox" || role === "switch") {
        // Drawn by the site and not a real input. When there is a real one behind it, that one is read.
        const set = el.closest("[role=radiogroup],[role=group],fieldset");
        const behind = (e?: Element | null) => e?.querySelector("input[type=radio],input[type=checkbox]");
        if (!visible(el) || behind(el) || behind(el.closest("label")) || [el.previousElementSibling, el.nextElementSibling].some((e) => e?.matches("input[type=radio],input[type=checkbox]")) || (role === "radio" && behind(set)) || el.closest("[role=listbox],[role=menu],[role=dialog],nav,header,footer")) continue;
        const own = (el.textContent ?? "").replace(/\s+/g, " ").trim() || el.getAttribute("aria-label") || "";
        const on = el.getAttribute("aria-checked") === "true";
        const key = role === "radio" ? `drawn:${tag(set ?? el)}` : `drawn:${tag(el)}`;
        let g = groups.get(key);
        if (!g) {
          const named = set?.getAttribute("aria-labelledby")?.split(/\s+/).map((id) => textOf(document.getElementById(id))).join(" ").trim() || set?.getAttribute("aria-label");
          const raw = role === "radio" ? named || groupLabel(el) : questionLabel(el) || own;
          g = { ...whoseBlock(el, raw), rtId: tag(el), kind: role === "radio" ? "radio" : "checkbox", label: clean(raw), required: requiredOf(el, raw) || set?.getAttribute("aria-required") === "true", options: [], optionIds: {} };
          groups.set(key, g);
          out.push(g);
        }
        const opt = clean(own || g.label);
        g.options.push(opt);
        g.optionIds[opt] = tag(el);
        if (on) (g.ticked ??= []).push(opt);
        continue;
      }
      if (el.hasAttribute("contenteditable") && !role?.includes("combobox")) {
        if (!visible(el) || el.closest("[aria-hidden=true]") || el.parentElement?.closest("[contenteditable]")) continue;
        const raw = questionLabel(el);
        out.push({ ...whoseBlock(el, raw), rtId: tag(el), kind: "textarea", label: clean(raw), required: requiredOf(el, raw), options: [], value: (el.textContent ?? "").trim() || undefined });
        continue;
      }
      const input = el as HTMLInputElement;
      const type = (input.type || "").toLowerCase();
      if (el.tagName === "INPUT" && ["hidden", "submit", "button", "reset", "image", "search"].includes(type)) continue;
      if (el.tagName === "TEXTAREA" && input.readOnly && input.value.trim()) continue; // a text to read, not to write
      if (input.disabled || el.closest("#forceUploadResumeModal")) continue; // Paylocity's pop-up is handled before the form is read

      if (el.closest("[class*='autofill']")) continue; // "upload a resume to fill this form": values must come from you

      if (type === "file") {
        const entry = entryOf(el);
        if (entry?.querySelector("input[type=file][accept^=video]")) {
          if (seenVideo.has(entry)) continue; // a recorder has several inputs for one question
          seenVideo.add(entry);
        }
      }
      if (type === "file") {
        // Upload buttons say "Attach"; the field's own heading says what to attach.
        const c = container(el);
        const own = [...(input.labels ?? [])].map((l) => textOf(l)).find((t) => /\b(resume|cv|curriculum|cover|letter|transcript|portfolio|samples?|certificat\w*|licen[sc]e|photo|references?|diploma)\b/i.test(t));
        const raw = textOf(entryTitle(el)) || own || textOf(c?.querySelector("label,legend,[class*='label'],[class*='Label']") ?? null) || questionLabel(el);
        out.push({ rtId: tag(el), kind: "file", label: clean(raw) + (el.matches("[accept^=video]") ? video : ""), required: requiredOf(el, raw), options: [] });
        continue;
      }
      // Ashby's Yes/No questions are two buttons over a hidden checkbox.
      const pair = type === "checkbox" ? [...(el.parentElement?.querySelectorAll("button[data-option]") ?? [])] : [];
      if (pair.length) {
        const raw = questionLabel(el);
        const optionIds = Object.fromEntries(pair.map((b) => [textOf(b), tag(b)]));
        out.push({ rtId: tag(el), kind: "radio", label: clean(raw), required: requiredOf(el, raw), options: Object.keys(optionIds), optionIds });
        continue;
      }
      if (type === "radio" || type === "checkbox") {
        const host = el.closest("label") ?? el.parentElement ?? el;
        if (!visible(el) && !visible(host)) continue;
        // Ashby names each box in a group separately; the question they share is the group.
        const group = type === "checkbox" && el.closest("fieldset[class*='ashby-application-form']");
        const name = group ? tag(group) : input.name || tag(el);
        const key = `${type}:${name}`;
        let g = groups.get(key);
        if (!g) {
          // "4. Submit Application" over a box to tick is the name of the step, not what the box says.
          const heading = groupLabel(el);
          const raw = (type === "checkbox" && /^\d+\. [^?]{1,30}$/.test(heading) ? "" : heading) || optionLabel(input);
          g = { ...whoseBlock(el, raw), rtId: tag(el), kind: type, label: clean(raw), required: requiredOf(el, raw), options: [], optionIds: {} };
          groups.set(key, g);
          out.push(g);
        }
        const opt = clean(optionLabel(input));
        g.options.push(opt);
        g.optionIds[opt] = tag(el);
        if (input.checked) (g.ticked ??= []).push(opt); // by the site, or by an earlier pass
        continue;
      }
      if (!visible(el) || (el.getAttribute("aria-hidden") === "true" && input.tabIndex < 0)) continue; // hidden text inputs are honeypots or framework internals
      // Breezy puts "Hourly / Weekly / Monthly / Yearly" beside the amount, and sometimes a list of currencies.
      const beside = el.tagName === "SELECT" && el.closest(".desired-salary") ? (/hourly/i.test(el.textContent ?? "") ? " (pay period)" : " (currency)") : "";
      // Paylocity asks for one pay answer in three boxes: the period, the least and the most.
      const pay = { "info.desiredSalaryType": "Desired pay (pay period) *", "info.minimumDesiredSalary": "Desired pay *", "info.maximumDesiredSalary": "Desired pay (up to) *" }[el.id];
      // Paylocity repeats "City" and "Zip Code" for each past job and school, and only the box's id says which.
      const [, past, nth] = el.id.match(/(work-?history|educationHistory)\D*(\d+)/i) ?? [];
      const about = past ? `${/^edu/i.test(past) ? (nth === "0" ? "Your latest school" : `School ${Number(nth) + 1}`) : nth === "0" ? "Your latest job" : `Job ${Number(nth) + 1}, counting back from the latest`}: ` : "";
      const whoseIs = about ? {} : whoseBlock(el, questionLabel(el));
      const raw = pay ?? `${about}${questionLabel(el)}${beside}`;
      const isPrompt = el.getAttribute("data-uxi-widget-type") === "selectinput" || Boolean(el.closest('[data-automation-id="multiselectInputContainer"]'));
      const list = el.getAttribute("aria-autocomplete") === "list" ? el.closest('[aria-haspopup="listbox"]') : null; // a typing box inside a custom list
      const isCombo = el.getAttribute("role") === "combobox" || el.tagName === "BUTTON" || Boolean(list);
      const kind =
        el.tagName === "SELECT" ? ((el as HTMLSelectElement).multiple ? "checkbox-group" : "select") :
        el.tagName === "TEXTAREA" ? "textarea" :
        isPrompt ? "prompt" :
        isCombo ? "combobox" :
        ["email", "tel", "url", "number", "date"].includes(type) ? type : "text";
      const wrapper = el.closest('[data-automation-id^="formField-"]');
      const current =
        kind === "prompt" ? textOf(wrapper?.querySelector('[data-automation-id="selectedItemList"]') ?? null) :
        list || el.matches("div[role=combobox]") ? textOf(list ?? el) :
        el.tagName === "BUTTON" ? (el.textContent ?? "").replace(/\s+/g, " ").trim() :
        el.tagName === "SELECT" ? ((el as HTMLSelectElement).value ? (el as HTMLSelectElement).selectedOptions[0]?.text.trim() ?? "" : "") :
        (input.value ?? "").trim() || (isCombo ? textOf(el.closest('[class*="value-container"]')?.querySelector('[class*="single-value"]') ?? null) : "");
      const value = current && !/^((select|choose)( one| an?( [\w ]+)?)?|--|0 items selected)$/i.test(current) ? current : undefined;
      const options =
        el.tagName === "SELECT"
          ? [...(el as HTMLSelectElement).options]
              .filter((o) => o.value !== "" && !/^(select|choose|--|please select)/i.test(o.text.trim()))
              .map((o) => o.text.trim())
          : [];
      const format = type === "date" ? "YYYY-MM-DD" : input.matches(".ashby-application-form-input-date") ? "MM/DD/YYYY" : /^(mm|dd|yyyy)([/.-](mm|dd|yyyy)){1,2}$/i.test(input.placeholder ?? "") ? input.placeholder.toUpperCase() : undefined;
      // A short limit belongs to a zip code or a pay figure, which has rules of its own.
      const max = (kind === "text" || kind === "textarea") && input.maxLength >= 100 ? input.maxLength : undefined;
      const block = /^(start|end|from|to)\b.*(month|year|date)/i.test(clean(raw)) ? sectionOf(el) : undefined;
      // "Start date year" is asked once about a school and once about a job, and one answer never fits both.
      const whose = block && /^(start|end|from|to)( date)? (month|year)\b/i.test(clean(raw)) ? (block === "education" ? "School: " : "Past job: ") : "";
      out.push({ ...whoseIs, rtId: tag(el), kind, label: whose + clean(raw), required: requiredOf(el, raw), options, value, format, max, history: Boolean(past) || undefined, section: block, ...(el.closest('[class*="value-container"]')?.matches('[class*="is-multi"]') && { many: true }),
        // "q_17" says nothing, unlike "first_name".
        ...(kind !== "file" && raw === input.name && !/name|mail|phone|mobile|tel|address|street|city|state|zip|postal|country|linkedin|website|portfolio|github|cover|message|salary|company|school/i.test(raw) && { coded: input.name }) });
    }
    // What a person would have read just before each box: the last two titles or lines that aren't questions themselves.
    const questions = new Set(out.map((f) => bare(f.label)));
    const read = texts.map((e) => ({ e, t: bare(textOf(e)) })).filter(({ t }) => t.length >= 4 && t.length <= 160 && !questions.has(t));
    for (const f of out) {
      const el = document.querySelector(`[data-rt-id="${Object.values(f.optionIds ?? {})[0] ?? f.rtId}"]`);
      const before = el ? read.filter(({ e, t }) => !f.label.includes(t) && e.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING).slice(-2).map(({ t }) => t) : [];
      if (before.length) f.under = [...new Set(before)].join(" / ");
    }
    // "If yes, please explain" can stand under two questions, and each belongs to the one above it.
    // Only one that names nothing of its own: "Describe your duties" asks about the duties.
    const DETAIL = /^(if (yes|so|no|not|other|applicable)\b.*|(please )?(explain|specify|describe|elaborate|provide details)( (it|this|that|why|how|here|below|further|briefly|more|in detail|which|your answer|the details))*\W*)$/i;
    let above = "";
    for (const f of out) {
      if (!DETAIL.test(f.label)) above = f.label;
      else if (above) f.label = `${above.slice(0, 250)} ${f.label}`;
    }
    // Boxes with a name each ("Monday", "Tuesday") under one question are one choice of several. Boxes to agree to stay apart.
    for (let i = out.length - 1; i > 0; i--) {
      const [a, b] = [out[i - 1], out[i]];
      const choice = (f: any) => f.kind === "checkbox" && f.optionIds && f.options.every((o: string) => o !== f.label && o.length <= 40 && !/\b(agree|accept|consent|confirm|acknowledge|certify|understand)\b/i.test(`${f.label} ${o}`));
      if (!choice(a) || !choice(b) || a.label !== b.label || a.options.some((o: string) => b.options.includes(o))) continue;
      a.options.push(...b.options);
      Object.assign(a.optionIds, b.optionIds);
      a.required ||= b.required;
      if (b.ticked) (a.ticked ??= []).push(...b.ticked);
      out.splice(i, 1);
    }
    // A code name or one of the answers is no question. Nothing is answered on the strength of it.
    for (const f of out) {
      const answers = f.kind === "radio" || (f.kind === "checkbox" && f.options.length > 1);
      const code = answers ? document.querySelector<HTMLInputElement>(`[data-rt-id="${f.rtId}"]`)?.name : f.coded;
      if ((code && f.label === clean(code) && !/\s/.test(f.label)) || (answers && /^(yes|no|true|false)$/i.test(f.label))) f.label = unread;
      delete f.coded;
    }
    const AGREES = /\b(agree[ds]?|accept(ed|s|ance)?|acknowledg\w*|consent\w*|certif(y|ied|ies)|confirm(ed|s)?|attest|affirm|authori[sz]e|underst(and|ood)|have read)\b|['’]ve read\b/i;
    /** Words that agree without saying to what: "I have read and accept the above acknowledgement". */
    const POINTS = /\b(i|we|you|do|have|has|been|read|reviewed|and|or|to|the|this|that|these|those|it|all|of|with|in|by|is|as|yes|no|not|hereby|here|box|checking|ticking|clicking|please|fully|carefully|agree[ds]?|accept(ed|s|ance)?|acknowledge[ds]?|consent|certify|confirm(ed)?|attest|affirm|understand|understood|above|below|foregoing|preceding|following|stated|listed|acknowledge?ments?|agreements?|statements?|certifications?|declarations?|disclaimers?|disclosures?|notices?)\b/gi;
    for (const f of out) {
      const note = clean(entryOf(document.querySelector(`[data-rt-id="${Object.values(f.optionIds ?? {})[0] ?? f.rtId}"]`)!)?.querySelector<HTMLElement>(NOTE)?.innerText ?? "").slice(0, 2000);
      if (!note) continue;
      // Under "Salary and benefits", the question itself may be here: "Is this acceptable to you?" Terms to agree to are added below.
      if (note.includes("?") && !f.label.includes("?") && !AGREES.test(note) && !DETAIL_TITLE.test(f.label)) f.label = `${f.label}: ${note}`;
      else f.note = note;
    }
    const CONTROL = "input:not([type=hidden]),select,textarea,[role=combobox],[role=radio],[role=checkbox],[role=switch],button[aria-haspopup],button[data-option]";
    const controls = [...scope.querySelectorAll(CONTROL)].filter((x) => visible(x) || (x.matches("[type=radio],[type=checkbox]") && visible(x.closest("label") ?? x.parentElement ?? x)));
    const labelFor = (x: Element) => x.closest("label") ?? (x as HTMLInputElement).labels?.[0];
    const follows = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    const outer = (x: Element, side: "first" | "last") => {
      const l = labelFor(x);
      return l && (l.contains(x) || (side === "last" ? follows(x, l) : follows(l, x))) ? l : x;
    };
    /** Everything written between two boxes, with lists and text boxes that can only be read. A page shown inside this one can't be. */
    const between = (from: Element | undefined, to: Element | undefined): { text: string; hidden: boolean } => {
      const range = document.createRange();
      range.selectNodeContents(scope);
      if (from) range.setStartAfter(from);
      if (to) range.setEndBefore(to);
      const part = range.cloneContents();
      const hidden = [...part.querySelectorAll<HTMLIFrameElement>("iframe,embed,object")].some((e) => !/captcha|turnstile|challenges\./i.test(`${e.src} ${e.title} ${e.className}`) && e.style.display !== "none");
      part.querySelectorAll<HTMLTextAreaElement>("textarea[readonly],textarea[disabled]").forEach((t) => t.replaceWith(` ${t.value || t.textContent} `));
      part.querySelectorAll("input,select,textarea,option,button,[role=listbox],script,style,noscript,svg").forEach((n) => n.remove());
      part.querySelectorAll("p,div,li,br,h1,h2,h3,h4,h5,h6,section,tr,td,legend,label").forEach((n) => n.after(" "));
      return { text: clean(part.textContent ?? ""), hidden };
    };
    /** What a box agrees to: the text since the box before it, and further up when it points at something "above". */
    const termsOf = (f: any, says: string): { text: string; found: boolean } => {
      const [first, last] = [Object.values(f.optionIds ?? {})[0] ?? f.rtId, Object.values(f.optionIds ?? {}).at(-1) ?? f.rtId].map((id) => document.querySelector(`[data-rt-id="${id}"]`)!);
      const before = controls.filter((x) => follows(x, first) && !x.contains(first));
      const after = controls.find((x) => follows(last, x) && !last.contains(x));
      const vague = !/[a-z]{3}/i.test(says.replace(POINTS, " "));
      let text = "";
      let hidden = false;
      for (let i = before.length - 1; i >= -1; i--) {
        const above = between(before[i] && outer(before[i], "last"), outer(first, "first"));
        hidden = above.hidden;
        text = above.text;
        if (text.startsWith(f.label)) text = text.slice(f.label.length).trim();
        else if (text.endsWith(f.label)) text = text.slice(0, -f.label.length).trim();
        if (text.length >= 40 || !(vague || /\b(above|foregoing|preceding)\b/i.test(says))) break;
      }
      if (/\b(below|following)\b/i.test(says)) text = `${text} ${between(outer(last, "last"), after && outer(after, "first")).text}`.trim();
      return { text, found: (!hidden || (/\bcertify\b.*\b(true|accurate|correct)\b/i.test(says) && !/\b(read|accept\w*|agree\w*|consent|above|below|documents?|terms|policy)\b/i.test(says))) && (!vague || text.length >= 40) };
    };
    // A lone checkbox is a yes/no field, not a group.
    for (const f of out) {
      // A group without a title of its own is read with its options run onto the end.
      const run = f.options.join("");
      if (f.optionIds && run && f.label.length > run.length && f.label.endsWith(run)) f.label = f.label.slice(0, -run.length).trim();
      if (f.kind === "checkbox" && f.options.length > 1) f.kind = "checkbox-group";
      if (f.ticked) f.value = f.kind !== "checkbox" ? f.ticked.join(", ") : "Yes";
      delete f.ticked;
      // Its label may only be the input's name ("terms_and_condition"); the box's own text says more.
      const codeName = /^[\w-]+$/.test(f.label) && /\s/.test(f.options[0] ?? "");
      if (f.kind === "checkbox" && f.options.length === 1 && (!f.label || f.label === f.options[0] || codeName)) f.label = f.options[0];
      // "I accept" agrees to whatever stands beside it, which may include a background check.
      const own = f.kind === "checkbox" ? f.options[0] ?? "" : "";
      const typed = !f.optionIds && f.kind !== "select" && f.kind !== "combobox";
      if (typed ? !/\b(signature|sign (here|below)|initials?)\b(?!.*\bdate\b)/i.test(f.label) : !AGREES.test(`${f.label} ${f.label.includes("?") ? "" : f.note ?? ""} ${f.options.length <= 5 ? f.options.join(" ") : own}`) && !(f.kind === "checkbox" && /^(yes|ok|i do)$/i.test(f.label))) continue;
      const box = document.querySelector(`[data-rt-id="${f.rtId}"]`)!;
      if (AGREES.test(own) && !textOf(entryTitle(box))) {
        f.label = own; // a box's own words, before any label near it
        f.required ||= /[*✱]|\(required\)/i.test(textOf(labelFor(box) ?? null));
      }
      const { text, found } = termsOf(f, `${f.label} ${own}`);
      if (typed && !AGREES.test(text)) continue;
      if (/[a-z]{3}/i.test(text)) {
        [f.says, f.label] = [f.label, `${f.label}: ${text.slice(0, 8000)}`];
        if (f.note && text.includes(f.note)) delete f.note;
      }
      if (!found || text.length > 8000) f.unreadTerms = true;
    }
    return out;
  }, [ownSite, UNREAD, VIDEO] as const);

  // Custom dropdowns only reveal their options when opened.
  for (const f of fields.filter((x) => x.kind === "combobox" && !known.has(x.rtId))) {
    try {
      await openCombo(page, f.rtId);
      await page.waitForTimeout(300);
      f.options = (await comboOptions(page, f.rtId).allInnerTexts()).map((t) => t.trim()).filter((t) => t && t !== "--");
      await closeCombo(page, f.rtId);
      if (f.many && f.options.length) f.kind = "checkbox-group";
    } catch {
      f.options = [];
    }
    delete f.many;
  }
  return nameBlocks(fields, ownSite);
}

/** A line above the boxes that is about the form, and not about a person. */
const SAYS_NOTHING = /\b(no (results|options|file)|loading|search|select(ed)?|choose|characters?|required|optional|mandatory|marked|fields?|form|fill|complete|apply|applying|application|upload|attach\w*|resume|cv|step \d|submit|start|welcome|join|privacy|format|e\.?g|example)\b|\*/i;
const ANOTHER_PERSON = /\b(emergency|a person (we|you|who)|someone (we|you|who)|parents?|guardian|spouse|next of kin|your (manager|supervisor))\b/i;
/** A name asked for again to sign with is the applicant's. */
const SIGNS = /\b(disabilit(y|ies)|self-?identif\w*|sign(ed|ing|ature)?|certif\w*|acknowledg\w*|consent|agree\w*)\b|\b(applicant|candidate)(['’]s)?\b|\byour (name|details|information|contact)\b/i;
const SOMEONE_ELSE = /\b(witness\w*|notar\w*|prepare[rd]|interpreter|translator|recommend\w*|refer(red|ral|rer|ence|ee)s?|other than|someone|on behalf|parent|guardian|supervisor|manager|physician|doctor|contact person|colleagues?|co-?workers?|friend|teacher|instructor|adult|co-?applicant|another|spouse|partner|former)\b/i;
/** Whether a heading is over a place for the applicant to sign, and nobody else. */
export const theySign = (heading: string) => SIGNS.test(heading) && !SOMEONE_ELSE.test(heading);
/** A second name or phone on a page is rarely the applicant's again, unless its label says so. */
const THEIRS_AGAIN = /\b(confirm|verify|re-?enter|repeat|legal|preferred|alternate|secondary)\b/i;
/** "Verify Your First Name" is the applicant's whatever it stands under. */
const YOURS_AGAIN = /^(please )?(confirm|verify|re-?enter|re-?type) your (own |legal |full |first |middle |last |preferred )*(name|e-?mail|phone)\b/i;

/**
 * Says in a contact box's label whose block it is in ("Reference 1: Phone"), so it isn't answered as
 * the applicant's own. Being asked for a detail a second time means somebody else is on the form,
 * whatever words introduce them. Then only a block that names the applicant is taken to be theirs,
 * and the model or the person says whose the others are.
 */
function nameBlocks(fields: (FormField & { block?: string; from?: "person" | "org"; whole?: boolean; above?: string; mine?: number })[], ownSite: boolean): FormField[] {
  const asked = new Set<string>();
  const set = { intro: "", again: false, mine: 0 };
  let another = false;
  let last = "";
  let inside = { block: "", line: "" }; // a line met inside someone else's block, which starts another
  const read = fields.map(({ block: given, from, whole, above, mine = 0, ...f }) => {
    const contact = f.history ? undefined : asksForContact(f.label);
    const kind = contact?.kind ?? "";
    const mayRepeat = Boolean(contact?.plain && !THEIRS_AGAIN.test(f.label));
    const line = above && (!SAYS_NOTHING.test(above) || ANOTHER_PERSON.test(above)) && !asksForContact(above)?.plain ? above : "";
    if (line) set.intro = line;
    if (given !== inside.block) inside = { block: given ?? "", line: from && ownSite ? line : "" };
    // "Last workplace" under "Professional references" isn't about a reference.
    else if (given && line && ownSite && !given.endsWith(line)) inside.line = line;
    // An address after "Referred by" is as likely the applicant's. Only the way to reach that person is surely theirs.
    const maybe = from === "person" && !/^(first name|last name|name|email|phone)$/.test(kind);
    const block = inside.line ? `Under "${inside.line}"` : maybe ? `After "${given}"` : given;
    // A new title that names the applicant starts their own set, even after someone else's.
    if (mine && mine !== set.mine) {
      set.again = false;
      another ||= asked.size > 0;
      asked.clear();
    }
    set.mine = mine;
    if (mayRepeat && !block && ["text", "email", "tel", "select", "combobox", "textarea"].includes(f.kind)) {
      // "Phone" right after "Mobile phone" is still about them, and so are the parts of the name just given.
      const same = (kind === last && /phone|email/.test(kind)) || (!set.again && ((last === "name" && kind === "first name") || (last === "first name" && kind === "last name")));
      if (asked.has(kind) && !same) {
        set.again = true;
        // "Location" and "City" can both be asked of the applicant. A second name can't.
        another ||= !theySign(set.intro) && /name|email|phone|street/.test(kind);
      }
      if (kind === "name") for (const n of ["first name", "last name", "name"]) asked.add(n);
      else if (/ name$/.test(kind)) asked.add(kind).add("name");
      else asked.add(kind);
    }
    last = kind;
    return { f, block, from, whole, contact, own: Boolean(mine) && !set.again, mayRepeat, again: set.again, intro: set.intro };
  });
  return numberRepeats(read.map(({ f, block, from, whole, contact, own, mayRepeat, again, intro }): FormField & { block?: string; signs?: boolean } => {
    if (block && YOURS_AGAIN.test(f.label)) return f;
    if (block && !whole && theySign(block) && contact?.kind === "name") return { ...f, signs: true }; // the government's disability form is signed with a name and a date
    if (block) return contact || whole ? { ...f, label: `${block}: ${f.label}`, ...(contact && { history: true, unclear: true }) } : saysWhose(f, ownSite, from) ? { ...f, label: `${block}: ${f.label}`, history: true } : { ...f, block };
    if (own || !mayRepeat) return f;
    if (again && theySign(intro) && contact?.kind === "name") return { ...f, signs: true };
    if (again) return { ...f, label: `${intro ? `Asked again, under "${intro}"` : "Asked again"}: ${f.label}`, history: true, unclear: true };
    // Somebody else may be on this form, and these come under a line that doesn't say whose they are. An employer's own site can
    // introduce them in any words. The forms of the known hiring systems don't.
    return intro && (another || ownSite) ? { ...f, label: `Under "${intro}": ${f.label}`, history: true, ...(another && { unclear: true }) } : f;
  }));
}

/** Boxes of a job, school or address entry, which mean something else with nothing around them: "Start date", "County". */
const ENTRY = /^((start|end|from|to|starting|ending|hire|leaving)\b.*|dates?\b.*|(job )?title|position|role|department|supervisor.*|reason\b.*|duties|responsibilities|county|hours\b.*|salary|pay|wage|(final|ending|last) (salary|pay)|month|year|gpa)$/i;
/** Whether a box needs its block in its label, so that an answer given there is never used for the same words elsewhere. */
const saysWhose = (f: FormField, ownSite: boolean, from?: "person" | "org") =>
  f.kind !== "checkbox" && f.kind !== "file" && !/[?]|\b(you|your)\b/i.test(f.label) && (ENTRY.test(f.label) || (ownSite && !from && f.label.split(" ").length <= 4 && !/desired|expected|cover letter|summary|resume|languages?|skills?|certific|linked ?in|website/i.test(f.label) && !fillsFromResume(f.label)));

/** Gives boxes with the same label different ones, by block and by number, so an answer about one job or reference is never used for the next. */
function numberRepeats(fields: (FormField & { block?: string; signs?: boolean })[]): FormField[] {
  const key = (f: FormField) => `${f.label}|${f.kind}|${f.options.join("|")}`;
  const count = (all: FormField[]) => all.reduce((m, f) => m.set(key(f), (m.get(key(f)) ?? 0) + 1), new Map<string, number>());
  const times = count(fields);
  const theirs = new Set<string>(); // their name again, to sign with
  const placed = fields.map(({ block, signs, ...f }) => (signs ? (theirs.add(f.rtId), f) : block && f.kind !== "checkbox" && times.get(key({ ...f }))! > 1 ? { ...f, label: `${block}: ${f.label}`, history: true } : f));
  const met = new Map<string, number>();
  return placed.map((f) => {
    if (theirs.has(f.rtId)) return f;
    const n = (met.get(key(f)) ?? 0) + 1;
    met.set(key(f), n);
    if (n === 1 || f.kind === "checkbox" || f.kind === "file") return f;
    const [, block, label] = f.label.match(/^(.+?): (.+)$/) ?? [];
    return { ...f, label: block ? `${block} (${n}): ${label}` : `${f.label} (${n})`, history: true };
  });
}

/** Opens a custom list. Some lay their placeholder text over the box, which takes an ordinary click. */
export async function openCombo(page: Page, rtId: string): Promise<void> {
  const box = page.locator(`[data-rt-id="${rtId}"]`);
  if ((await box.getAttribute("aria-expanded")) === "true") return;
  const click = () => box.click({ timeout: 2000 }).catch(() => box.click({ force: true, timeout: 2000 }));
  await click();
  await page.waitForTimeout(200);
  // Leaving the box before it can redraw the page, which closes a list that was just opened.
  if ((await box.getAttribute("aria-expanded")) === "false") await click();
}

/** Closes a list without choosing. Some ignore Escape and only close when their box is clicked, after a moment. */
async function closeCombo(page: Page, rtId: string): Promise<void> {
  const box = page.locator(`[data-rt-id="${rtId}"]`);
  const open = async () => (await box.getAttribute("aria-expanded")) === "true";
  await page.keyboard.press("Escape");
  await page.waitForTimeout(100);
  if (!(await open())) return;
  await box.click({ timeout: 2000 }).catch(() => {});
  for (let i = 0; i < 15 && (await open()); i++) await page.waitForTimeout(100);
}

/** The options of one open combobox, found through the listbox it points at. */
async function listboxFor(page: Page, rtId: string) {
  const id = await page
    .locator(`[data-rt-id="${rtId}"]`)
    .evaluate((el) => (el.closest("[aria-controls],[aria-owns]") ?? el).getAttribute("aria-controls") || el.closest("[aria-owns]")?.getAttribute("aria-owns"));
  const scope = id ? page.locator(`[id="${id}"]`) : page.locator("[role=listbox]").filter({ visible: true }).last();
  return scope.locator("[role=option], [role=listitem], [id^=react-select-][id*=-option-]"); // older react-selects give options only an id
}

export function comboOptions(page: Page, rtId: string) {
  return {
    allInnerTexts: async () => (await listboxFor(page, rtId)).allInnerTexts(),
    /** Clicks the option whose text matches exactly (or contains `text`); false when absent. */
    pick: async (text: string) => {
      const opts = await listboxFor(page, rtId);
      const texts = (await opts.allInnerTexts()).map((t) => t.trim());
      const i = texts.indexOf(text) >= 0 ? texts.indexOf(text) : texts.findIndex((t) => t.includes(text));
      if (i < 0) return false;
      await opts.nth(i).click();
      return true;
    },
  };
}
