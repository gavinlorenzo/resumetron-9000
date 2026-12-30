import { COMMON_WORD, ownSite } from "./domains.ts";
import type { Alert } from "./inbox.ts";
import { REST_HOURS, restWorkday, sparesWorkday, tooMany } from "./sendable.ts";
import { z } from "zod";
import type { Config } from "./config.ts";
import { type BoardRow, type ExclusionKind, type ExclusionRow, type Ledger, NO_ROOM, companyKey, namesEmployer, employerForm, sameJob, screenOf } from "./ledger.ts";
import type { TitlePicker } from "./directory.ts";
import { isWorkdayUrl } from "./forms/workday.ts";
import { type Llm, completeJson } from "./llm/index.ts";
import { docToText } from "./resume/compose.ts";
import type { Goal, Job, Pool } from "./schema.ts";
import { checkedEmployer } from "./employer.ts";
import { isHimalayasUrl } from "./himalayas.ts";
import { CANT_FILL, fillableUrls, hiringSystem, pageLinks } from "./lookup.ts";
import { FILLABLE, type SearchSource, type SourceSet, boardFromUrl, isSinglePostingUrl, selfServicePage, searchSources, searchesByPlace } from "./sources.ts";
import { errorMessage, escapeRegex, normalize, sleep } from "./util.ts";

// The search side of a job hunt. Every board and query is a row with a cursor and yield
// stats, so each run re-checks page 1 for fresh postings and digs deeper where digging pays.
// Seen jobs never resurface (the ledger dedupes), exhausted searches retire, and a planner
// widens or narrows the search from what the stats show.

export interface CampaignCtx {
  cfg: Config;
  goal: Goal;
  pool: Pool;
  ledger: Ledger;
  llm: Llm;
  sources: SourceSet;
  log: (s: string) => void;
  /** Whether a search of the web shows that the employer is a real business. */
  isReal?: (job: Job) => Promise<boolean>;
  /** This run searches Workday even while applications wait there. */
  searchesWorkday?: boolean;
}

const POLITE_DELAY_MS = 300;

/** Puts goal.yaml's boards and searches into the campaign. Rows the campaign already knows are left alone. */
export function syncGoal(ctx: CampaignCtx): void {
  const { ledger, goal } = ctx;
  for (const c of goal.companies) ledger.addBoard(c.ats, c.token, c.name ?? c.token, "goal");
  for (const s of goal.searches) addSearch(ctx, s.query, s.location, "goal", "from goal.yaml");
}

/** Adds a search to every source that can run it. Returns whether any of them was new. */
export function addSearch(ctx: Pick<CampaignCtx, "cfg" | "goal" | "ledger">, query: string, location: string | undefined, origin: string, why: string, trackId: number | null = null): boolean {
  let any = false;
  for (const s of searchSources(ctx.cfg, ctx.goal.remoteOk)) any = ctx.ledger.addQuery(s, query, searchesByPlace(s) ? (location ?? "") : "", origin, why, trackId) || any;
  return any;
}

/** Where a job from the daily job index came from. Its title was already judged worth reading. */
export const FROM_INDEX = "index";

/** Pulls new postings from the job index, boards and searches. Boards and searches share a request budget. */
export async function gather(ctx: CampaignCtx, pick: TitlePicker): Promise<{ requests: number; fresh: number; seen: number }> {
  const { ledger, cfg, goal, sources, log } = ctx;
  const c = cfg.campaign;
  let budget = c.maxRequestsPerRun;
  const out = { requests: 0, fresh: 0, seen: 0 };

  try {
    // Some picks are already known from an employer's board, so it asks again until there is enough to judge.
    for (let room = cfg.matching.maxScreenPerRun - ledger.unscreened(FROM_INDEX); room > 0 && sources.openings; ) {
      const jobs = await sources.openings(room, pick);
      if (!jobs.length) break;
      const r = ledger.addJobs(jobs, FROM_INDEX);
      out.fresh += r.fresh;
      out.seen += r.seen;
      room -= r.fresh;
    }
  } catch (e) {
    log(`  job index skipped: ${errorMessage(e)}`);
  }

  for (const b of ledger.boards("active")) {
    if (budget <= 0) break;
    if (b.ats === "workday" && sparesWorkday(ctx)) continue;
    if (b.last_swept_at && Date.now() - Date.parse(b.last_swept_at) < c.boardSweepHours * 3_600_000) continue;
    budget--;
    out.requests++;
    const r = await sweepBoard(ctx, b);
    out.fresh += r.fresh;
    out.seen += r.seen;
  }

  const usable = new Set(searchSources(cfg, goal.remoteOk));
  const queries = ledger
    .queries("active")
    .filter((q) => usable.has(q.source as SearchSource))
    .filter((q) => !q.last_run_at || Date.now() - Date.parse(q.last_run_at) >= c.searchHours * 3_600_000)
    // Untried searches first, then the ones whose results most often pass screening.
    .sort((a, b) => (a.runs === 0 ? -1 : 0) - (b.runs === 0 ? -1 : 0) || (b.matched + 1) / (b.fresh + 3) - (a.matched + 1) / (a.fresh + 3));

  for (const q of queries) {
    if (budget <= 0) break;
    const pages = [1];
    for (let p = Math.max(q.next_page, 2); q.next_page > 0 && pages.length < c.maxPagesPerQuery; p++) pages.push(p);
    let next = q.next_page;
    let fresh = 0;
    let seen = 0;
    for (const page of pages) {
      if (budget <= 0) break;
      budget--;
      out.requests++;
      try {
        const r = await sources.search(q.source as SearchSource, q.query, q.location, page);
        const added = ledger.addJobs(r.jobs, `q:${q.id}`);
        fresh += added.fresh;
        seen += r.jobs.length;
        if (!r.more) {
          next = 0;
          break;
        }
        if (page > 1) next = page + 1;
      } catch (e) {
        log(`  search "${q.query}" on ${q.source} failed: ${errorMessage(e)}`);
        break;
      }
      await sleep(POLITE_DELAY_MS);
    }
    const status = ledger.queryRan(q.id, { seen, fresh, next, exhaustAfter: c.exhaustAfterEmptyRuns });
    if (status === "exhausted") ledger.note("search", `retired "${q.query}" on ${q.source}: covered (${q.fresh + fresh} new jobs over ${q.runs + 1} runs)`);
    out.fresh += fresh;
    out.seen += seen;
  }
  return out;
}

/**
 * Titles worth fetching in full from boards that charge a request per posting (Workday,
 * SmartRecruiters): not excluded, and sharing a meaningful word with a target role or search.
 */
function titleFilter(ctx: Pick<CampaignCtx, "goal" | "ledger">): (title: string) => boolean {
  const { goal } = ctx;
  const generic = new Set(["and", "of", "the", "for", "to", "a", "in", "i", "ii", "iii", "senior", "junior", "sr", "jr", "associate", "lead", "staff", "specialist", "manager", "coordinator", "assistant"]);
  const words = new Set(
    [...goal.targetRoles, ...goal.titleInclude, ...ctx.ledger.queries("active").map((q) => q.query)]
      .flatMap((t) => normalize(t).split(" "))
      .filter((w) => w.length > 2 && !generic.has(w)),
  );
  return (title: string) => {
    if (goal.titleExclude.some((t) => phrase(t).test(normalize(title)))) return false;
    if (goal.titleInclude.length && !goal.titleInclude.some((t) => phrase(t).test(normalize(title)))) return false;
    return !words.size || normalize(title).split(" ").some((w) => words.has(w));
  };
}

async function sweepBoard(ctx: CampaignCtx, b: BoardRow): Promise<{ fresh: number; seen: number }> {
  const refused = (e: unknown) => {
    if (b.ats === "workday" && tooMany(e)) restWorkday(ctx.ledger, REST_HOURS);
  };
  try {
    const jobs = await ctx.sources.sweep(b.ats, b.token, b.company, titleFilter(ctx), refused);
    const r = ctx.ledger.addJobs(jobs, `b:${b.ats}:${b.token}`);
    ctx.ledger.boardSwept(b, r);
    await sleep(POLITE_DELAY_MS);
    return r;
  } catch (e) {
    // A board that asks for fewer requests still works: the next run reads it.
    refused(e);
    if (!tooMany(e)) ctx.ledger.boardSwept(b, null);
    ctx.log(`  board ${b.ats}:${b.token} failed: ${errorMessage(e)}`);
    return { fresh: 0, seen: 0 };
  }
}

/**
 * Reads boards that have never been read. Run right after discovery, so a match found
 * through an aggregator can be upgraded to the employer's own, fillable form in the same run.
 */
export async function sweepNewBoards(ctx: CampaignCtx): Promise<number> {
  let fresh = 0;
  for (const b of ctx.ledger.boards("active").filter((x) => !x.last_swept_at && !(x.ats === "workday" && sparesWorkday(ctx)))) fresh += (await sweepBoard(ctx, b)).fresh;
  return fresh;
}

// ---------------- exclusions ----------------

const phrase = (p: string) => new RegExp(`(^|[^a-z0-9])${escapeRegex(normalize(p))}($|[^a-z0-9])`);

export function matchesExclusion(e: Pick<ExclusionRow, "kind" | "pattern">, job: Pick<Job, "id" | "title" | "company" | "description">): boolean {
  switch (e.kind) {
    case "job":
      return job.id === e.pattern || job.id.startsWith(e.pattern);
    case "company":
      return namesEmployer(e.pattern, job.company);
    case "title":
      return phrase(e.pattern).test(normalize(job.title));
    case "keyword":
      return phrase(e.pattern).test(normalize(`${job.title} ${job.description ?? ""}`));
  }
}

/** Evidence for an agent-proposed exclusion: screened rejections it explains versus jobs worth applying to it would block. */
function exclusionEvidence(ledger: Ledger, kind: ExclusionKind, pattern: string): { rejected: number; kept: number } {
  let rejected = 0;
  let kept = 0;
  // What was turned down under limits that no longer hold is no evidence.
  const since = ledger.meta("exclusionsSince") ?? "";
  for (const r of ledger.decided()) {
    if (r.status === "rejected" && (r.screened_at ?? "") < since) continue;
    if (!matchesExclusion({ kind, pattern }, { id: "", title: r.title, company: r.company, description: "" })) continue;
    if (r.status === "rejected") rejected++;
    else kept++;
  }
  return { rejected, kept };
}

// ---------------- planner ----------------

const Plan = z.object({
  addQueries: z.array(z.object({ query: z.string(), location: z.string().optional(), why: z.string().default("") })).default([]),
  retire: z.array(z.number()).default([]),
  addCompanies: z.array(z.object({ name: z.string(), why: z.string().default("") })).default([]),
  addExclusions: z
    .array(z.object({ kind: z.enum(["title", "company"]), pattern: z.string(), reason: z.string().default("") }))
    .default([]),
  note: z.string().default(""),
});
export type Plan = z.infer<typeof Plan>;

const PLANNER_SYSTEM = `You run the search side of one person's job hunt. Each run you see their background and goal, what every search so far has produced, and why screened jobs were turned down. You decide how to search next. The software executes searches, reads results page by page, never shows the same posting twice, and retires searches that stop producing anything new. Your job is to keep it pointed at productive, unexplored ground.

- Queries are what a person would type into a job board: 1-4 words, usually a role title or a skill plus a role. Spread them across the role titles the goal names, adjacent roles their background genuinely supports, and the different vocabulary sectors use for the same work (government, nonprofit, corporate, startup).
- Lean into what is working: searches whose results pass screening deserve variations. Retire an active search (by id) only once its results have been screened and keep failing; the software declines a retirement until at least three of a search's jobs have been screened with none passing, or the search has gone dry. Results wait in a backlog and are screened a few per run, so a new search with zero passes usually just hasn't been judged yet. "searchTotals" counts every active search, including ones not listed; "screeningBacklog" says how many postings are waiting. While the backlog is at or above its hold mark the software adds no new searches, so spend those runs on retirements, companies and exclusions instead.
- Companies: name specific employers likely to hire someone with this background. The software checks whether each has a public job board and, if so, reads all of its openings.
- Exclusions remove jobs before anyone spends effort on them. Propose a title or company exclusion only for a pattern you see rejected again and again in the evidence. The software accepts one only when at least three screened jobs were rejected under it and none worth applying to would be blocked.
- A weekly strategist sets the campaign's hypotheses ("strategy tracks"). Your searches should serve those tracks: fill gaps in their coverage rather than opening unrelated directions.
- In "note", write one or two sentences on what you're seeing and why you made these changes. It is the campaign's memory for future runs.`;

const PLAN_SHAPE = `{"addQueries": [{"query": "", "location": "", "why": ""}], "retire": [<query id>], "addCompanies": [{"name": "", "why": ""}], "addExclusions": [{"kind": "title|company", "pattern": "", "reason": ""}], "note": ""}`;

export async function planCampaign(ctx: CampaignCtx): Promise<Plan> {
  const { ledger, goal, cfg } = ctx;
  const sources = searchSources(cfg, goal.remoteOk);
  const qs = ledger.queries();
  const active = qs.filter((q) => q.status === "active");
  const backlog = ledger.unscreened();
  const stats = {
    searchSources: sources.length ? sources : "none configured: propose companies instead of queries",
    // The searches with evidence come first, so a long list never hides what has been judged.
    activeSearches: [...active]
      .sort((a, b) => b.screened - a.screened || b.runs - a.runs || b.id - a.id)
      .slice(0, 60)
      .map((q) => ({ id: q.id, source: q.source, query: q.query, location: q.location, runs: q.runs, newJobs: q.fresh, screened: q.screened, passedScreening: q.matched })),
    searchTotals: {
      active: active.length,
      neverRun: active.filter((q) => q.runs === 0).length,
      ranButNoneScreenedYet: active.filter((q) => q.runs > 0 && q.screened === 0).length,
      withScreenedResults: active.filter((q) => q.screened > 0).length,
    },
    screeningBacklog: { waiting: backlog, screenedPerRun: cfg.matching.maxScreenPerRun, newSearchesHeldAt: backlogHold(cfg) },
    coveredSearches: qs.filter((q) => q.status !== "active").slice(-40).map((q) => `${q.query} (${q.source}, ${q.status}, ${q.fresh} new, ${q.matched} passed)`),
    boards: ledger.boards().slice(-60).map((b) => `${b.company} (${b.status}, ${b.seen} open, ${b.matched} passed)`),
    strategyTracks: ledger.tracks("proposed", "active", "cemented").map((t) => `${t.name}: ${t.hypothesis}`),
    exclusions: ledger.exclusions().map((e) => `${e.kind}: ${e.pattern}`),
    recentRejections: ledger.recentRejections(40).map((r) => `${r.title}: ${r.reason.replace(/^screened: /, "")}`),
    recentNotes: ledger.journal(8).map((j) => j.text),
    pipeline: ledger.counts(),
  };
  return completeJson(
    ctx.llm,
    {
      purpose: "plan",
      maxTokens: 6000,
      system: PLANNER_SYSTEM,
      stable: `GOAL (breadth: ${goal.breadth}):\n${JSON.stringify({ summary: goal.summary, targetRoles: goal.targetRoles, locations: goal.locations, remoteOk: goal.remoteOk, dealbreakers: goal.dealbreakers })}\n\nBACKGROUND:\n${docToText(ctx.pool).slice(0, 6000)}`,
      messages: [{ role: "user", content: `CAMPAIGN STATE:\n${JSON.stringify(stats)}` }],
    },
    Plan,
    PLAN_SHAPE,
  );
}

/** Unscreened postings at which the planner stops adding searches: about three runs of screening. */
const backlogHold = (cfg: Config) => cfg.matching.maxScreenPerRun * 3;

/** Applies a plan within limits. Returns what changed, for the journal. */
export function applyPlan(ctx: CampaignCtx, plan: Plan): string[] {
  const { ledger, goal, cfg } = ctx;
  const done: string[] = [];
  let added = 0;
  // New searches only add to a backlog nobody can screen yet; hold them until screening catches up.
  const waiting = ledger.unscreened();
  const hold = plan.addQueries.length > 0 && waiting >= backlogHold(cfg);
  if (hold) done.push(`held ${plan.addQueries.length} new search(es): ${waiting} postings are still waiting to be screened`);
  for (const q of hold ? [] : plan.addQueries) {
    if (added >= cfg.campaign.maxNewQueriesPerRun || !q.query.trim()) break;
    if (addSearch(ctx, q.query, q.location, "agent", q.why)) {
      added++;
      done.push(`+search "${q.query}"${q.location ? ` in ${q.location}` : ""}`);
    }
  }
  const active = new Map(ledger.queries("active").map((q) => [q.id, q]));
  for (const id of plan.retire) {
    const q = active.get(id);
    if (!q) continue;
    // Retiring needs evidence: screened results that all failed, or a search that has gone dry.
    const failing = q.screened >= 3 && q.matched === 0;
    const dry = q.runs >= 2 && q.fresh === 0;
    if (!failing && !dry) {
      done.push(`kept "${q.query}" (${q.screened} screened so far; too early to judge)`);
      continue;
    }
    if (ledger.retireQuery(id)) done.push(`-search "${q.query}"`);
  }
  probeLater(ledger, plan.addCompanies.map((c) => c.name.trim()).filter(Boolean), true);
  if (plan.addCompanies.length) done.push(`companies to look up: ${plan.addCompanies.map((c) => c.name).join(", ")}`);

  const protectedTitles = [...goal.targetRoles, ...goal.titleInclude];
  for (const x of plan.addExclusions) {
    const pattern = x.pattern.trim();
    if (pattern.length < 3) continue;
    if (x.kind === "title" && protectedTitles.some((t) => phrase(pattern).test(normalize(t)))) {
      done.push(`declined exclusion "${pattern}": it would block a target role`);
      continue;
    }
    const ev = exclusionEvidence(ledger, x.kind, pattern);
    if (ev.rejected >= 3 && ev.kept === 0) {
      if (ledger.addExclusion(x.kind, pattern, "agent", `${x.reason} (${ev.rejected} rejected, 0 kept)`)) done.push(`excluded ${x.kind} "${pattern}"`);
    } else {
      done.push(`declined exclusion "${pattern}": evidence ${ev.rejected} rejected, ${ev.kept} kept`);
    }
  }
  return done;
}

/**
 * Looks up job boards for companies that produced a match, plus ones the planner named, and the forms of the
 * matches themselves. Only matches with a fit of `searchFrom` or more are worth a web search; the rest is free.
 */
export async function discoverBoards(ctx: CampaignCtx, fromMatches: string[], fromJobs: Pick<Job, "id" | "company" | "url" | "applyUrl" | "title" | "autoApplicable">[] = [], need = Infinity, searchFrom = 0): Promise<string[]> {
  const { ledger, sources, cfg } = ctx;
  if (!cfg.campaign.discoverBoards) return [];
  const found: string[] = [];
  // An aggregator that links straight to the employer's board names the board: no guessing needed.
  for (const j of fromJobs) {
    const board = boardFromUrl(j.applyUrl) ?? boardFromUrl(j.url);
    if (board && ledger.addBoard(board.ats, board.token, j.company, "discovered")) {
      ledger.setProbe(j.company, `${board.ats}:${board.token}`);
      found.push(`${j.company} (${board.ats}:${board.token})`);
    }
  }
  const pending: string[] = JSON.parse(ledger.meta("pendingCompanies") ?? "[]");
  const known = new Set(ledger.boards().map((b) => companyKey(b.company)));
  const candidates = [...new Set([...fromMatches, ...pending])].filter((c) => !known.has(companyKey(c)) && ledger.probe(c) === undefined);
  const tried: string[] = [];
  for (const company of candidates.slice(0, cfg.campaign.maxProbesPerRun)) {
    tried.push(company);
    try {
      const board = await sources.findBoard(company);
      ledger.setProbe(company, board ? `${board.ats}:${board.token}` : null);
      if (board && ledger.addBoard(board.ats, board.token, company, "discovered")) {
        found.push(`${company} (${board.ats}:${board.token})`);
      }
    } catch {}
  }
  ledger.setMeta("pendingCompanies", JSON.stringify(pending.filter((p) => candidates.includes(p) && !tried.includes(p))));
  found.push(...(await lookUpForms(ctx, fromJobs, need, searchFrom)));
  if (found.length) ledger.note("boards", `found job boards for ${found.join(", ")}; they'll be read in full`);
  return found;
}

/** Web searches running side by side. Each takes about half a minute. */
const LOOKUPS_AT_ONCE = 3;

/**
 * Good matches an aggregator found but can't take an application for: the job index is checked
 * first, which is free. Then a web search proposes the employer's posting, and it counts only when
 * that board lists the same job. A careers page is followed one hop, since sites like Phenom front
 * a Workday or Greenhouse form. Each job is looked up once; a failed search is retried next run.
 * What each lookup found is kept as a probe (`form:`, `miss:<system>`, `none`), so `resumetron
 * boards` can show which hiring systems are worth supporting next.
 */
async function lookUpForms(ctx: CampaignCtx, fromJobs: Pick<Job, "id" | "company" | "url" | "applyUrl" | "title" | "autoApplicable">[], need: number, searchFrom: number): Promise<string[]> {
  const { ledger, sources, cfg, log } = ctx;
  const found: string[] = [];
  const tally: Record<string, number> = {};
  let left = cfg.campaign.maxLookupsPerRun;
  const spared = (url: string) => isWorkdayUrl(url) && sparesWorkday(ctx);
  /** Its employer is known to use Workday, which is left alone for now, so looking again finds nothing new. */
  const onPause = (j: Pick<Job, "company">) => spared(ledger.probe(workdayKey(j.company)) ?? "");
  const worthSearch = (j: Pick<Job, "id">) => (ledger.get(j.id)?.fit ?? 0) >= searchFrom;
  const waiting = fromJobs.filter((j) => worthSearch(j) && !employerForm(j) && ledger.probe(lookupKey(j)) === undefined && !onPause(j)).length;
  if (sources.lookup && waiting) log(`Looking for employers' own forms for ${Math.min(waiting, left)} good match(es)...`);
  /** For links Himalayas gives, which cost no search of their own: looking the employer up is one, and waits its turn. */
  const linking: CampaignCtx = {
    ...ctx,
    isReal: ctx.isReal && (async (posting) => {
      if (!checkedEmployer(ledger, posting)) {
        if (left <= 0 || (tally.linked ?? 0) >= need) throw new Error("not looked up in this run");
        left--;
      }
      return ctx.isReal!(posting);
    }),
  };
  const dropMatch = (id: string, reason: string) => {
    if (ledger.get(id)?.status === "matched") ledger.setStatus(id, "skipped", { reason });
  };
  /** The employer's own posting of a job takes the place of the listing that led to it. */
  const useOwn = (j: (typeof fromJobs)[number], own: Job) => {
    const posting = { ...own, company: j.company }; // under one name, the two are merged and what is known of the job is kept
    ledger.addJobs([posting], `b:${posting.source}`);
    found.push(`${j.company} (${posting.source} posting)`);
    const row = ledger.get(j.id);
    if (!row || employerForm(ledger.job(row))) return;
    // It was seen before under the employer's own listing. That one counts, unless it was only cleared out unread.
    const seen = ledger.atForm(posting);
    if (seen && seen.reason !== NO_ROOM) dropMatch(j.id, `the employer's own posting is on the list already (${[seen.status, seen.reason].filter(Boolean).join(": ")})`);
    else ledger.linkForm(j.id, posting.applyUrl);
  };
  let himalayas = sources.applyLink;
  /** Himalayas knows the employer's own link, so it's asked before any web search. True when that settles the job for now. */
  const askHimalayas = async (j: (typeof fromJobs)[number]): Promise<boolean> => {
    const asked = `himalayas ${j.url}`;
    if (!himalayas || !isHimalayasUrl(j.url) || ledger.probe(asked) !== undefined) return false;
    // It gives out so many links a day, so one that couldn't be followed up is kept for the next run.
    const kept = `link ${j.url}`;
    const before = ledger.probe(kept);
    const answer = before ? { kind: "link" as const, url: before } : await himalayas(j.url).catch((e) => {
      if (himalayas) log(`  Himalayas gave no more application links: ${errorMessage(e)}`);
      himalayas = undefined; // the day's limit, or a sign-in that ran out: the next run asks again
    });
    if (!answer) return false;
    const drop = (reason: string) => {
      ledger.setProbe(asked, answer.kind);
      dropMatch(j.id, reason);
      return true;
    };
    if (answer.kind === "closed") return drop("no longer open on Himalayas");
    if (answer.kind === "questions") {
      ledger.setProbe(asked, answer.kind);
      return false;
    }
    const { url } = answer;
    if (!before) ledger.setProbe(kept, url);
    if (isWorkdayUrl(url)) ledger.setProbe(workdayKey(j.company), url);
    if (spared(url)) return true;
    let posting: Job | null | undefined;
    try {
      if (!selfServicePage(url)) posting = await sources.opening?.(url, j.company, j.title); // linkForm checks whose those are
    } catch (e) {
      if (/HTTP 4(04|10)/.test(errorMessage(e))) return drop("the employer has taken the posting down");
      return true; // busy: the next run asks again
    }
    if (posting && employerForm(posting)) {
      useOwn(j, posting);
      ledger.setProbe(asked, `form:${url}`);
      return true;
    }
    const outcome = await linkForm(linking, j, [url], found).catch(() => undefined);
    if (!outcome) return true;
    const row = ledger.get(j.id);
    if (row && outcome.startsWith("miss:")) ledger.setScreen(row.id, { ...screenOf(row), employerUrl: url, siteSearched: undefined });
    ledger.setProbe(asked, outcome);
    ledger.setProbe(lookupKey(j), outcome);
    return true;
  };
  const lookUp = async (j: (typeof fromJobs)[number]): Promise<void> => {
    const key = lookupKey(j);
    if (employerForm(j)) return;
    const listed = await sources.employerPosting?.(j.company, j.title).catch(() => "later" as const);
    if (listed === "later") return;
    if (listed) {
      useOwn(j, listed);
      return;
    }
    if (onPause(j) || (await askHimalayas(j)) || ledger.probe(key) !== undefined) return;
    // An employer whose Workday site is known needs no web search for its next job.
    const site = ledger.probe(workdayKey(j.company));
    if (site) {
      const outcome = await linkForm(ctx, j, [site], found).catch(() => undefined);
      if (!outcome) return; // busy: the next run asks again
      if (outcome.startsWith("form:")) {
        ledger.setProbe(key, outcome);
        return;
      }
    }
    const system = ledger.probe(systemKey(j.company));
    if (system) return ledger.setProbe(key, system);
    if (!sources.lookup || !worthSearch(j) || left <= 0 || (tally.linked ?? 0) >= need) return;
    left--;
    let outcome: string;
    try {
      const urls = await sources.lookup(j.company, j.title);
      outcome = urls.length ? await linkForm(ctx, j, urls, found) : "none"; // the employer check belongs to the search this job has used
      const row = outcome.startsWith("miss:") ? ledger.get(j.id) : undefined;
      if (row) ledger.setScreen(row.id, { ...screenOf(row), employerUrl: urls.find((u) => ownSite(u, j.company)) ?? urls[0] });
    } catch (e) {
      log(`  lookup for ${j.company} / ${j.title} failed: ${errorMessage(e)}`);
      return;
    }
    ledger.setProbe(key, outcome);
    if (CANT_FILL.test(outcome)) ledger.setProbe(systemKey(j.company), outcome);
    const kind = outcome.startsWith("form:") ? "linked" : outcome;
    tally[kind] = (tally[kind] ?? 0) + 1;
    if (outcome === "none") {
      // Nothing online but the aggregator listing: no employer site, no careers page, no posting.
      const row = ledger.get(j.id);
      if (row?.status === "matched") ledger.setStatus(j.id, "skipped", { reason: "no employer posting or careers page found online; likely an aggregator-only listing" });
    }
  };
  const queue = [...fromJobs];
  const worker = async () => {
    for (let j = queue.shift(); j; j = queue.shift()) await lookUp(j);
  };
  await Promise.all(Array.from({ length: LOOKUPS_AT_ONCE }, worker));
  if (Object.keys(tally).length) {
    ledger.note("lookup", `employer form lookups: ${Object.entries(tally).map(([k, n]) => `${n} ${k === "none" ? "nothing found (skipped)" : k.replace(/^miss:/, "on ")}`).join(", ")}`);
  }
  return found;
}

/** Where an employer's Workday site is remembered. */
const workdayKey = (company: string) => `workday ${company}`;
/** Where an employer's hiring system is remembered when Resumetron can't fill it in. */
const systemKey = (company: string) => `system ${company}`;
const lookupKey = (j: Pick<Job, "company" | "title">) => `form ${j.company} ${j.title}`;

/** Whether the employer's own site, at the address its name suggests, links to this self-service hiring page. */
async function vouchedFor(sources: SourceSet, url: string, company: string): Promise<boolean> {
  const hiringPage = selfServicePage(url);
  const name = companyKey(company).replace(/ /g, "");
  if (!hiringPage || !sources.page || name.length < 4 || COMMON_WORD.test(name)) return false;
  for (const path of ["careers", "jobs", ""]) {
    const html = await sources.page(`https://www.${name}.com/${path}`).catch(() => "");
    if (new RegExp(`${escapeRegex(hiringPage)}(?![\\w-])`, "i").test(html)) return true;
  }
  return false;
}

/** Links a job to the first proposed URL that leads to its posting on a fillable board; otherwise names the system it's on. */
export async function linkForm(ctx: CampaignCtx, j: Pick<Job, "company" | "title">, urls: string[], found: string[]): Promise<string> {
  const { ledger, sources } = ctx;
  let unread: unknown;
  const tryUrl = async (url: string, linkedByEmployer: boolean): Promise<string | null> => {
    // Anyone can open a Manatal, Breezy or Pinpoint page under any company's name, and fake employers do.
    // One counts only when the employer's own website links to it, or the employer is looked up and found to be real.
    const vouched = !selfServicePage(url) || linkedByEmployer || (await vouchedFor(sources, url, j.company));
    if (!vouched && !ctx.isReal) return null;
    const board = boardFromUrl(url);
    const single = board?.ats === "workday" || isSinglePostingUrl(url);
    if (!single && !(board && FILLABLE.includes(board.ats))) return null;
    if (single) {
      // Workday boards are too large to sweep for one job, and Manatal and Breezy are read a posting at a time.
      const posting = sources.posting ? await sources.posting(url, j.company, j.title).catch((e) => {
        unread = e;
        if (board) ledger.setProbe(workdayKey(j.company), url); // found already, so the next run only has to read it
        return null;
      }) : null;
      if (!posting || !sameJob(posting.title, j.title)) return null;
      if (!vouched && !(await ctx.isReal!(posting).catch((e) => ((unread = e), false)))) return null;
      ledger.addJobs([posting], board ? `b:workday:${board.token}` : `b:${posting.source}`);
      if (board) ledger.setProbe(workdayKey(j.company), url);
      found.push(`${j.company} (${posting.source} posting)`);
      return `form:${url}`;
    }
    if (!board) return null;
    if (ledger.addBoard(board.ats, board.token, j.company, "discovered")) found.push(`${j.company} (${board.ats}:${board.token})`);
    return `form:${board.ats}:${board.token}`;
  };
  for (const url of urls) {
    const hit = await tryUrl(url, false);
    if (hit) return hit;
  }
  // One hop: a careers page or a front end like Phenom often links straight to the real form.
  if (sources.page) {
    for (const url of urls.filter((u) => !boardFromUrl(u)).slice(0, 2)) {
      const html = await sources.page(url).catch(() => "");
      // A careers page can link dozens of postings: try the ones whose address names this job first.
      const words = normalize(j.title).split(" ").filter((w) => w.length > 2);
      const named = (u: string) => words.filter((w) => normalize(u).includes(w)).length;
      const links = fillableUrls(`${html}\n${pageLinks(html, url)}`).sort((a, b) => named(b) - named(a));
      for (const next of links.slice(0, 5)) {
        const hit = await tryUrl(next, ownSite(url, j.company));
        if (hit) return hit;
      }
    }
  }
  // A site that wouldn't answer isn't a miss: the job is looked up again on the next run.
  if (unread) throw unread;
  return `miss:${hiringSystem(urls[0])}`;
}

/** Puts companies in line to have their job board looked for, unless that was done before. The planner's own picks go `first`; the rest fill the places left. */
export function probeLater(ledger: Ledger, companies: string[], first = false): void {
  const fresh = companies.filter((c) => ledger.probe(c) === undefined);
  if (!fresh.length) return;
  const pending: string[] = JSON.parse(ledger.meta("pendingCompanies") ?? "[]");
  ledger.setMeta("pendingCompanies", JSON.stringify([...new Set(first ? [...fresh, ...pending] : [...pending, ...fresh])].slice(0, 50)));
}

/** Keeps alerts for the next run, when this isn't one or their sites have to be left alone for now. */
export function keepAlerts(ledger: Ledger, alerts: Alert[]): void {
  if (alerts.length) ledger.setMeta("waitingAlerts", JSON.stringify([...waitingAlerts(ledger), ...alerts].slice(-100)));
}
const waitingAlerts = (ledger: Ledger): Alert[] => JSON.parse(ledger.meta("waitingAlerts") || "[]");

/**
 * Jobs that job sites emailed about, added from the employer's own board when the job index has it. Otherwise the
 * employer's board is looked for, and read in full if there is one. The sites themselves are never opened. The email is read once, so jobs whose site has to be left alone for now are kept for later runs.
 */
export async function addAlerts(ctx: CampaignCtx, alerts: Alert[]): Promise<number> {
  const { ledger, sources } = ctx;
  let added = 0;
  const later: Alert[] = [];
  const unlisted: string[] = [];
  for (const a of [...waitingAlerts(ledger), ...alerts]) {
    const job = await sources.employerPosting?.(a.company, a.title).catch(() => void later.push(a));
    if (job === null) unlisted.push(a.company);
    if (job) added += ledger.addJobs([job], "alert").fresh;
  }
  ledger.setMeta("waitingAlerts", "[]");
  keepAlerts(ledger, later);
  probeLater(ledger, unlisted);
  return added;
}
