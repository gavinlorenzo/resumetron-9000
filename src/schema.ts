import { z } from "zod";
import { STATES, fullState } from "./places.ts";

const STATE_NAMES = new Set(Object.values(STATES).map((s) => s.toLowerCase()));

// ---- CV pool: everything you've ever done. Also the shape of a composed resume. ----

export const Bullet = z.object({
  id: z.string(),
  text: z.string(),
  tags: z.array(z.string()).default([]),
  /**
   * A figure you confirmed for this bullet ("about 40 students a week"), in your own words,
   * usually from `resumetron strengthen`. Rewordings may use it; the guard treats it as your fact.
   */
  metric: z.string().optional(),
});

/** Words that may be written as a bare number, such as the year "2019". */
const text = z.preprocess((v) => (typeof v === "number" ? String(v) : v), z.string());

export const Role = z.object({
  id: z.string(),
  title: z.string(),
  dates: text,
  meta: z.string().optional(), // e.g. "20hr/wk"
  bullets: z.array(Bullet).default([]),
});

const ExperienceEntry = z.object({
  id: z.string(),
  org: z.string(),
  location: z.string().optional(),
  roles: z.array(Role),
});

const EducationEntry = z.object({
  id: z.string(),
  degree: z.string(),
  date: text,
  school: z.string(),
  location: z.string().optional(),
  left: z.array(z.string()).default([]),
  right: z.array(z.string()).default([]),
});

const InlineItem = z.object({
  id: z.string(),
  text: z.string(),
  note: z.string().optional(),
});

const InlineEntry = z.object({
  id: z.string(),
  label: z.string().optional(),
  items: z.array(InlineItem),
});

const sectionBase = { key: z.string(), heading: z.string() };

export const Section = z.discriminatedUnion("type", [
  z.object({
    ...sectionBase,
    type: z.literal("experience"),
    /** Whether these are jobs, which forms ask about as employers, and not volunteering, clubs or projects. Read from the heading when it isn't given. */
    jobs: z.boolean().optional(),
    layout: z.enum(["org-first", "role-first"]).default("org-first"),
    entries: z.array(ExperienceEntry),
  }),
  z.object({ ...sectionBase, type: z.literal("education"), entries: z.array(EducationEntry) }),
  z.object({ ...sectionBase, type: z.literal("inline"), entries: z.array(InlineEntry) }),
]);

/** Text that may be missing. An empty string is missing too. */
const maybe = z.string().nullish().transform((s) => s?.trim() || undefined);

export const Contact = z
  .object({
    name: z.string(),
    /** For a name of three words or more, where forms ask for the last name alone. */
    lastName: maybe,
    phone: maybe,
    email: maybe,
    links: z.array(z.string()).default([]).transform((l) => l.filter((x) => x.trim())),
    address: maybe,
    city: maybe,
    state: maybe,
    zip: z.preprocess((v) => (typeof v === "number" ? String(v).padStart(5, "0") : v), maybe),
    country: maybe,
  })
  // US resumes rarely name the country; a US state does.
  .transform((c) => ({ ...c, country: c.country ?? (c.state && STATE_NAMES.has(fullState(c.state)!.toLowerCase()) ? "United States" : undefined) }));

export const Pool = z.object({
  contact: Contact,
  sections: z.array(Section),
  /** Loose true statements for cover letters and form questions. Never rendered on the resume. */
  facts: z.array(z.string()).default([]),
});

export type Bullet = z.infer<typeof Bullet>;
export type Role = z.infer<typeof Role>;
export type Section = z.infer<typeof Section>;
export type Contact = z.infer<typeof Contact>;
export type Pool = z.infer<typeof Pool>;
export type ResumeDoc = Pick<Pool, "contact" | "sections">;

/** Every bullet in a pool or resume, with the entry and role it sits under. */
export function* bullets(doc: Pick<Pool, "sections">) {
  for (const s of doc.sections) {
    if (s.type !== "experience") continue;
    for (const entry of s.entries) for (const role of entry.roles) for (const bullet of role.bullets) yield { entry, role, bullet };
  }
}

// ---- Search goal, produced by the interview. ----

const CompanyBoard = z.object({
  ats: z.enum(["greenhouse", "lever", "ashby", "smartrecruiters", "workable", "recruitee", "workday"]),
  token: z.string(),
  name: z.string().optional(),
  /** Your own reasons for wanting to work there. Cover letters may draw on these. */
  notes: z.string().optional(),
});

/**
 * What the seeker has said about their eligibility. Used only by code (src/gates.ts) to reject
 * postings that clearly require something they lack. null means "not said": nothing is rejected on it.
 */
export const Eligibility = z
  .object({
    needsSponsorship: z.boolean().nullable().default(null),
    usCitizen: z.boolean().nullable().default(null),
    /** none: can't get one. eligible: could obtain one. active: holds one now. */
    clearance: z.enum(["none", "eligible", "active"]).nullable().default(null),
    yearsExperience: z.number().nullable().default(null),
    degree: z.enum(["none", "associate", "bachelor", "master", "doctorate"]).nullable().default(null),
    /** Languages other than English they work in. Empty means "not said". */
    languages: z.array(z.string()).default([]),
  })
  .prefault({});
export type Eligibility = z.infer<typeof Eligibility>;

/** One opening bet about where interviews will come from. See src/strategy.ts. */
export const TrackSeed = z.object({
  name: z.string(),
  /** The bet, and what in their background makes them competitive there. */
  hypothesis: z.string(),
  roles: z.array(z.string()).default([]),
  /** 1-4 words each, as typed into a job board. */
  queries: z.array(z.string()).default([]),
  employers: z.array(z.string()).default([]),
});
export type TrackSeed = z.infer<typeof TrackSeed>;

export const Goal = z.object({
  summary: z.string().default(""),
  /**
   * focused: the roles named here. broad: anything the CV makes them roughly half-qualified for;
   * the planner widens the search into adjacent roles and screening accepts stretch roles.
   */
  breadth: z.enum(["focused", "broad"]).default("broad"),
  targetRoles: z.array(z.string()).default([]),
  titleInclude: z.array(z.string()).default([]),
  titleExclude: z.array(z.string()).default([]),
  keywords: z.array(z.string()).default([]),
  locations: z.array(z.string()).default([]),
  remoteOk: z.boolean().default(true),
  remoteOnly: z.boolean().default(false),
  minSalary: z.number().nullable().optional(),
  dealbreakers: z.array(z.string()).default([]),
  companies: z.array(CompanyBoard).default([]),
  searches: z.array(z.object({ query: z.string(), location: z.string().optional() })).default([]),
  blockedCompanies: z.array(z.string()).default([]),
  notes: z.string().default(""),
  /**
   * The opening strategy, when it was worked out with the job seeker (the /resumetron skill
   * writes these). The first run starts these tracks as written instead of drafting its own.
   * Read only once: after that the ledger owns the tracks and the weekly review revises them.
   */
  tracks: z.array(TrackSeed).default([]),
  eligibility: Eligibility,
  /**
   * Standing instructions you gave while reviewing packets ("never lead with the barista job",
   * "skip roles that are mostly sales"). Tailoring, cover letters and screening all follow them.
   */
  lessons: z.preprocess((v) => (typeof v === "string" ? [v] : v), z.array(z.string()).default([])),
});
export type Goal = z.infer<typeof Goal>;

/** goal.yaml as a person writes it, with the mistakes that would change the search without a word. */
const plainNumber = (v: unknown): unknown => {
  if (typeof v === "string" && /^(none|no|any|negotiable|open|flexible|no (minimum|limit))$/i.test(v.trim())) return null;
  if (typeof v === "string" && /^(around|about|roughly|approximately|at least|~)\s*/i.test(v.trim())) return plainNumber(v.trim().replace(/^(around|about|roughly|approximately|at least|~)\s*/i, ""));
  if (typeof v === "string" && /^(minimum|min\.?)\s|\s*(usd|dollars)$/i.test(v.trim())) return plainNumber(v.trim().replace(/^(minimum|min\.?)\s+/i, "").replace(/\s*(usd|dollars)$/i, ""));
  const weekly = typeof v === "string" && v.trim().match(/^\$?\s*([\d,]+(?:\.\d+)?)\+?\s*(?:(?:\/|an?|per)\s*(?:wk|week)|weekly)$/i);
  if (weekly) return Math.round(Number(weekly[1].replace(/,/g, "")) * 52);
  // "$18-22/hr" is taken at its lower end.
  const byTheHour = typeof v === "string" && v.trim().match(/^\$?\s*(\d+(?:\.\d+)?)\s*(?:-|–|to)\s*\$?\s*\d+(?:\.\d+)?\s*((?:\/|an?|per)\s*(?:hr|hour)|hourly)$/i);
  if (byTheHour) return plainNumber(`${byTheHour[1]} ${byTheHour[2]}`);
  const hourly = typeof v === "string" && v.trim().match(/^\$?\s*(\d+(?:\.\d+)?)\+?\s*(?:(?:\/|an?|per)\s*(?:hr|hour)|hourly)$/i);
  if (hourly) return Math.round(Number(hourly[1]) * 2080);
  const monthly = typeof v === "string" && v.trim().match(/^\$?\s*([\d,]+(?:\.\d+)?)\+?\s*(?:(?:\/|an?|per)\s*(?:mo|month)|monthly)$/i);
  if (monthly) return Math.round(Number(monthly[1].replace(/,/g, "")) * 12);
  // "$45k-55k" and "1-2 years" are taken at their lower end.
  const low = typeof v === "string" ? v.trim().replace(/\+$/, "").replace(/^(\$?\s*[\d,.]+)\s*(k?)\s*(?:-|–|to)\s*\$?\s*[\d,.]+\s*(k?)/i, (_, from, k1, k2) => `${from}${k1 || k2}`).replace(/^(\d{1,2})\+?\s*(years?|yrs?)( of experience)?$/i, "$1") : "";
  const [, n, k] = low.match(/^\$?\s*([\d,]+(?:\.\d+)?)\s*(k)?( ?(a|per|\/) ?(year|yr)| yearly| annually)?$/i) ?? [];
  return n ? Number(n.replace(/,/g, "")) * (k ? 1000 : 1) : v;
};
const yesOrNo = (v: unknown) => (typeof v === "string" && /^(yes|no)$/i.test(v.trim()) ? /^yes$/i.test(v.trim()) : v);
/** "Chase, Walmart" is two entries. A place keeps its state: "Chicago, IL; Peoria, IL". */
const split = (v: unknown, at: RegExp) => (typeof v === "string" ? v.split(at).map((s) => s.trim()).filter(Boolean) : v);
const listOf = (v: unknown) => split(v, /[,;\n]|\s\/\s/);
const DEGREES: [string, RegExp][] = [
  ["associate", /^(an? )?(associate('?s)?|a\.?a\.?s?|a\.?s\.?)\b/],
  ["bachelor", /^(an? )?(bachelor('?s)?|b\.?a\.?|b\.?s\.?c?\.?|b\.?b\.?a\.?)(?=\W|$)/],
  ["master", /^(an? )?(master('?s)?|m\.?a\.?|m\.?s\.?c?\.?|m\.?b\.?a\.?)(?=\W|$)/],
  ["doctorate", /^(an? )?(doctor(ate)?|ph\.?\s?d\.?)(?=\W|$)/],
];
/**
 * The highest finished degree, from what a person wrote. Anything beyond the degree and its subject
 * ("not finished", "student") may mean it isn't finished, so it is only taken when it plainly says so,
 * and otherwise handed back to be refused.
 */
const degreeHeld = (said: string): string | null => {
  const text = said.trim().toLowerCase().replace(/’/g, "'");
  if (/^(none|no degree|high school.*|ged|hs|some college.*|(college )?(freshman|sophomore|junior|senior)( (in|at) (college|university).*)?)$/.test(text)) return "none";
  const at = DEGREES.findIndex(([, re]) => re.test(text));
  if (at < 0) return text;
  const rest = text.replace(DEGREES[at][1], "").replace(/^\.?\s*(degree)?\s*((of|in) [a-z&' ]+)?/, (m) => (UNFINISHED.test(m) ? m : "")).trim();
  // "Bachelor's, working on my master's": the first is finished.
  if (/^[\s,;.&]*(and |but )*((now|currently|i am|i'm) )*((working|pursuing|studying|enrolled)\b[^,;]*\b(master|mba|m\.?[as]\b|ph\.?\s?d|doctor|law degree|j\.?d)|(master'?s?|mba|ph\.?\s?d\.?|doctoral|law|j\.?d\.?) (degree )?(student|candidate|in progress))/i.test(rest)) return DEGREES[at][0];
  // Someone working toward a master's or a doctorate may hold a bachelor's or more. Their schools say which, so nothing is assumed.
  if (UNFINISHED.test(rest)) return at < 2 ? "none" : null;
  if (MAY_HAVE_STOPPED.test(text)) return text;
  return rest === "" || /^\(?(finished|completed|earned|done)?[, ]*((19|20)\d\d)?\)?$/.test(rest) && !(Number(rest.match(/\d{4}/)?.[0]) > new Date().getFullYear()) ? DEGREES[at][0] : text;
};
/** Words that tell more than a degree and its subject, such as "BA in History, left early". What happened is theirs to say plainly. */
export const MAY_HAVE_STOPPED = /\b(left|still|paused|on hold|on (a )?(break|leave)|semesters?|almost|nearly|(first|second|third|fourth|final|last)[- ]year|now|quit|stopped|withdr\w+|never|remaining|to go|short of|until|which|yet to)\b/i;
/** Words beside a degree that say it isn't finished. "Communication Studies" and "Student Affairs" are subjects. */
export const UNFINISHED = /\b(expected|in progress|pursuing|studying|years? of stud(y|ies)|my studies|stud(y|ies) (ongoing|continu\w+)|student(?! (affairs|development|services|personnel|counsel\w+))|candidate|candidacy|abd|all but dissertation|current\w*|not (yet )?(finished|completed?|done|earned)|unfinished|incomplete|partial|dropped|working (on|towards?))\b/i;

/** "Chicago, Illinois, USA" and "The Loop, Chicago, IL" are both Chicago. */
const cityOf = (v: unknown) => {
  if (typeof v !== "string") return v;
  const parts = v.split(",").map((p) => p.trim()).filter(Boolean);
  if (parts.length > 1 && COUNTRY.test(parts.at(-1)!)) parts.pop();
  return parts.length === 3 && STATE_NAMES.has((fullState(parts[2]) ?? "").toLowerCase()) ? parts.slice(1).join(", ") : parts.join(", ");
};
const COUNTRY = /^(usa?|u\.s\.(a\.)?|united states( of america)?)$/i;
const placesOf = (v: unknown) => {
  const places = splitPlaces(v);
  return Array.isArray(places) ? places.map(cityOf) : places;
};
const splitPlaces = (v: unknown) => {
  if (Array.isArray(v)) {
    // [Springfield, Chicago, IL] without quotes is read as three places.
    return v.reduce<unknown[]>((all, one) => (typeof one === "string" && /^[A-Z]{2}$/.test(one.trim()) && fullState(one.trim()) !== one.trim() && typeof all.at(-1) === "string" && !/,|^[A-Z]{2}$/.test(all.at(-1) as string) ? [...all.slice(0, -1), `${all.at(-1)}, ${one.trim()}`] : [...all, one]), []);
  }
  if (typeof v !== "string") return v;
  return v.split(/[;\n]|\s+(?:and|or)\s+/).flatMap((group) =>
    group.split(",").map((t) => t.trim()).filter(Boolean).reduce<string[]>((all, t) => {
      const last = all.at(-1);
      const state = STATE_NAMES.has((fullState(t) ?? "").toLowerCase());
      return last?.includes(",") && COUNTRY.test(t) ? all : last && state && !last.includes(",") ? [...all.slice(0, -1), `${last}, ${t}`] : [...all, t];
    }, []),
  );
};
const strings = z.preprocess(listOf, z.array(z.string()).default([]));
export const GoalFile = Goal.extend({
  breadth: z.preprocess((v) => (typeof v === "string" ? v.trim().toLowerCase() : v), Goal.shape.breadth),
  targetRoles: strings,
  titleInclude: strings,
  titleExclude: strings,
  keywords: strings,
  locations: z.preprocess(placesOf, Goal.shape.locations),
  dealbreakers: strings,
  blockedCompanies: strings,
  remoteOk: z.preprocess(yesOrNo, Goal.shape.remoteOk),
  remoteOnly: z.preprocess(yesOrNo, Goal.shape.remoteOnly),
  eligibility: z.preprocess((e) => {
    if (!e || typeof e !== "object" || Array.isArray(e)) return e;
    const said = Object.fromEntries(Object.entries(e).map(([k, v]) => [k, yesOrNo(v)]));
    return {
      ...said,
      ...(typeof said.degree === "string" && { degree: degreeHeld(said.degree) }),
      ...(said.clearance === false && { clearance: "none" }),
      ...(typeof said.clearance === "string" && { clearance: said.clearance.trim().toLowerCase().replace(/^no$/, "none") }),
      ...("yearsExperience" in said && { yearsExperience: typeof said.yearsExperience === "string" && /^(none|no|no experience|zero)$/i.test(said.yearsExperience.trim()) ? 0 : plainNumber(said.yearsExperience) }),
      ...("languages" in said && { languages: listOf(said.languages) }),
    };
  }, Eligibility),
  minSalary: z.preprocess(plainNumber, z.number().refine((n) => n === 0 || n >= 1000, "this is a year's pay, so $18 an hour is about 37000").nullable().optional()),
}).refine((g) => g.remoteOk || !g.remoteOnly, "remoteOnly is true and remoteOk is false, so no job would fit");

// ---- Standing answers to form questions. Only you write these facts. ----

export const AnswerEntry = z.object({
  match: z.string(), // what the answer is about; `^...` is one exact question
  answer: z.preprocess((v) => (typeof v === "number" ? String(v) : v === true ? "Yes" : v === false ? "No" : v), z.string()),
  note: z.string().optional(),
  /** For an answer about a past job: the latest job when it was given. The answer is left out once there is a newer one. */
  latestJob: z.string().optional(),
});
export const AnswerBank = z.object({ answers: z.array(AnswerEntry).default([]) });
export type AnswerBank = z.infer<typeof AnswerBank>;

// ---- What the model returns when tailoring. IDs only, plus reworded bullet text. ----

export const TailorPlan = z.object({
  sections: z.array(
    z.object({
      key: z.string(),
      entries: z.array(
        z.object({
          id: z.string(),
          roles: z
            .array(
              z.object({
                id: z.string(),
                bullets: z.array(z.object({ id: z.string(), text: z.string() })),
              }),
            )
            .optional(),
          items: z.array(z.string()).optional(),
        }),
      ),
    }),
  ),
  /**
   * IDs (bullet, role, entry, inline item, or section key) worth showing if space remains,
   * best first. The renderer adds them in order until the page is full.
   */
  reserve: z.array(z.string()).default([]),
  rationale: z.string().default(""),
});
export type TailorPlan = z.infer<typeof TailorPlan>;

// ---- Interview stories: true STAR accounts, drafted from the pool and edited by you. ----

export const Story = z.object({
  id: z.string(),
  title: z.string(),
  /** Question themes it answers: leadership, conflict, failure, initiative... */
  themes: z.array(z.string()).default([]),
  /** Pool bullet ids it draws on. */
  bullets: z.array(z.string()).default([]),
  situation: z.string(),
  task: z.string(),
  action: z.string(),
  result: z.string(),
  reflection: z.string().optional(),
});
export const StoryBank = z.object({ stories: z.array(Story).default([]) });
export type StoryBank = z.infer<typeof StoryBank>;

// ---- Reusable resumes for efficiency mode. ----

export const Standard = z.object({
  name: z.string(),
  targets: z.array(z.string()),
  keywords: z.array(z.string()).default([]),
  plan: TailorPlan,
});
export type Standard = z.infer<typeof Standard>;

// ---- A job posting, normalized across sources. ----

export interface Job {
  id: string;
  source: string;
  company: string;
  title: string;
  location: string;
  remote: boolean;
  url: string;
  applyUrl: string;
  description: string;
  postedAt?: string;
  salaryMin?: number;
  salaryMax?: number;
  /** False when the posting can only be finished on a portal needing a human login. */
  autoApplicable: boolean;
  /** For remote roles: the countries or regions the employer hires from, when it says. */
  remoteRegions?: string[];
  /** What the posting scrubber and legitimacy checks noticed. Shown to you; screening sees them too. */
  flags?: string[];
}
