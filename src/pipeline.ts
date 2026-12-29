import { availability } from "./forms/judge.ts";
import { FIRST_STEP, type FormResult, Gone, TurnedAway, applicant, checkForm, processForm } from "./apply.ts";
import { addAlerts, type CampaignCtx, FROM_INDEX, applyPlan, discoverBoards, gather, linkForm, matchesExclusion, planCampaign, sweepNewBoards, syncGoal } from "./campaign.ts";
import type { TitlePicker } from "./directory.ts";
import type { Config } from "./config.ts";
import type { Ctx } from "./context.ts";
import { syncInbox } from "./inbox.ts";
import { canSend, formsRead, leastFit, needsPerson, restIfRefused, resting, sparesWorkday, takesWorkdayTurn, workdayAnswered } from "./sendable.ts";
import { sendDigest } from "./digest.ts";
import { checkEmployer, webChecker } from "./employer.ts";
import { fullState } from "./places.ts";
import { isWorkdayUrl } from "./forms/workday.ts";
import { type GateHit, checkGates, withLevels } from "./gates.ts";
import { onlyPreferred } from "./instructions.ts";
import { judgeAgain } from "./limits.ts";
import { ASKED_FOR, companyKey, type JobRow, type Ledger, screenOf, type ScreenDetail } from "./ledger.ts";
import { CLERK_WORK, fakeListings, isClerkWork, postingSignals } from "./legitimacy.ts";
import { BudgetExceededError, type Llm } from "./llm/index.ts";
import { SCREEN_BATCH, goalKeywords, goalTargets, type TitleRank, hardFilter, isBlocked, learnTitles, pickStandard, pickTitles, relevance, screenJobs, tooOld, worthApplying } from "./match.ts";
import { findOwnForm } from "./ownform.ts";
import { followUp, passOn, reachOut, webResearcher } from "./outreach.ts";
import { type Packet, packetDir, packetIn, readFields, writeFieldsFile } from "./packets.ts";
import type { Home } from "./places.ts";
import { preparePacket } from "./prepare.ts";
import { releaseAnswered } from "./questions.ts";
import { docToText } from "./resume/compose.ts";
import { type Goal, type Job, type Pool, type Standard, bullets } from "./schema.ts";
import { type SourceSet, liveSources } from "./sources.ts";
import { allocate, maybeReview, slots, trackStats } from "./strategy.ts";
import { errorMessage, HttpError, sleep } from "./util.ts";

interface RunOptions {
  dryRun?: boolean;
  mode?: Config["mode"];
}

/** What the stages of one run share. */
interface Run {
  mode: Config["mode"];
  /** Applications and emails really go out. */
  sending: boolean;
  dryRun: boolean;
  home: Home;
  minFit: number;
  rank: TitleRank;
  /** Screened jobs to keep in stock. */
  enough: number;
  /** Screened jobs Resumetron can apply to. */
  sendable(): JobRow[];
  camp: CampaignCtx;
  tally: Record<string, number>;
  bump(key: string): void;
  /** Rejects a job whose posting has closed; returns why, or undefined while it's open. */
  rejectIfClosed(job: Job): Promise<string | undefined>;
}

/** The model provider stopped answering (an outage, a used-up subscription). Every job stays where it was. */
class Outage extends Error {
  constructor(cause: unknown) {
    super(errorMessage(cause));
  }
}


type Candidate = { row: JobRow; job: Job; standard?: Standard };

/** One scheduled pass: read mail, plan, search, filter, screen, apply (or prepare), then write to people. */
export async function run(ctx: Ctx, opts: RunOptions = {}): Promise<Record<string, number>> {
  const { cfg, goal, ledger, log } = ctx;
  const home = { country: ctx.pool.contact.country, state: ctx.pool.contact.state };
  const tally: Record<string, number> = {};
  const bump = (k: string) => void (tally[k] = (tally[k] ?? 0) + 1);
  const minFit = leastFit(cfg, goal.breadth);
  const rank = learnTitles(ledger.judgedTitles(minFit, sameGoalSince(ledger, goal)));
  const wantsPerson = needsPerson(ledger);
  const live = ctx.sources ?? liveSources(cfg, { goal, home, root: ctx.ws.root, rank, wantsPerson, log, meter: ctx.meter });
  const refused = (url: string, e: unknown) => restIfRefused(ledger, url, e);
  const searchesWorkday = takesWorkdayTurn(ledger);
  const spared = () => sparesWorkday({ ledger, cfg, goal, searchesWorkday });
  const unlessSpared = <T>(read: ((url: string, company: string, title: string) => Promise<T>) | undefined): typeof read => read && (async (url, company, title) => {
    if (resting(ledger, url)) throw new Error("its form is on Workday, which is paused for now; trying again once it lets us back in");
    if (isWorkdayUrl(url) && spared()) throw new Error("its form is on Workday, where the applications already waiting go first");
    return read(url, company, title).catch((e) => {
      refused(url, e);
      throw e;
    });
  });
  const sources: SourceSet = {
    ...live,
    posting: unlessSpared(live.posting),
    opening: unlessSpared(live.opening),
    openings: live.openings && (async (limit, pick) => {
      const skip = spared();
      return live.openings!(limit, pick, (url) => isWorkdayUrl(url) && (skip || resting(ledger, url)), refused);
    }),
    employerPosting: live.employerPosting && ((company, title) => live.employerPosting!(company, title, (url) => isWorkdayUrl(url) && spared(), refused)),
  };
  const camp: CampaignCtx = { cfg, goal, pool: ctx.pool, ledger, llm: ctx.llm, sources, log, searchesWorkday };
  const r: Run = {
    mode: opts.mode ?? cfg.mode, sending: cfg.submit === "auto" && !opts.dryRun, dryRun: Boolean(opts.dryRun), home, minFit, rank, camp, tally, bump,
    // A trial run is there to show a few finished applications soon. The runs after it fill the line.
    enough: opts.dryRun ? cfg.quota.maxPerRun * 2 : cfg.quota.maxPerDay * STOCK_DAYS,
    sendable: () => ledger.underCompanyLimit(ledger.screened(minFit).filter((row) => canSend(ledger.job(row), cfg) && !resting(ledger, ledger.job(row).applyUrl) && !wantsPerson(ledger.job(row).applyUrl)), cfg.quota.maxPerCompanyPer30Days),
    async rejectIfClosed(job) {
      if (!cfg.matching.checkLiveness || !camp.sources.alive) return undefined;
      const live = await camp.sources.alive(job);
      if (live.state !== "closed") return undefined;
      ledger.setStatus(job.id, "rejected", { reason: `closed: ${live.detail}` });
      bump("closed");
      return live.detail;
    },
  };
  const runNo = Number(ledger.meta("runs") ?? 0) + 1;
  ledger.setMeta("runs", String(runNo));

  const mailRead = await readMail(ctx, camp, r.dryRun);
  try {
    const memo = await maybeReview({ cfg, goal, pool: ctx.pool, ledger, llm: ctx.llm, root: ctx.ws.root, log });
    if (memo) log(`Strategy memo: ${memo}`);
  } catch (e) {
    log(`  strategy review skipped: ${errorMessage(e)}`);
  }
  await requeue(ctx);
  await widenSearch(ctx, r);
  try {
    const again = await judgeAgain(camp, r.home, minFit).catch((e) => void log(`  jobs ruled out by your old limits not looked at again yet: ${errorMessage(e)}`));
    if (again) log(`Your limits changed, so ${again} job(s) they had ruled out are judged again.`);
    await search(ctx, r);
    await lookAgain(ctx, r);
    await filterNew(ctx, r);
    await apply(ctx, r, await choose(ctx, r));
    await readAhead(ctx, r);
  } catch (e) {
    if (!(e instanceof Outage)) throw e;
    log(`The model provider isn't answering (${e.message}). Stopping this run; no job was changed.`);
    ledger.note("run", `run ${runNo}: stopped, the model provider isn't answering`);
    ledger.setMeta("lastFailure", `${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC: the model provider isn't answering (${e.message.slice(0, 300)})`);
    return tally;
  }
  if (r.sending && ctx.mailbox) await writeToPeople(ctx, r, mailRead);
  if (!r.dryRun) {
    const yours = [...ledger.byStatus("needs_human").filter((row) => row.stop === "human_check"), ...ledger.screened(minFit).filter((row) => !canSend(ledger.job(row), cfg))];
    await sendDigest({ ...ctx, name: ctx.pool.contact.name, prepare: (job) => preparePacket(ctx, job, r.mode), rejectIfClosed: r.rejectIfClosed }, ledger.underCompanyLimit(yours, cfg.quota.maxPerCompanyPer30Days, false)).catch((e) => log(`  daily email not sent: ${errorMessage(e)}`));
  }
  ledger.setMeta("lastFailure", "");
  const paused = ledger.screened(minFit).filter((row) => resting(ledger, ledger.job(row).applyUrl)).length;
  const line = r.sendable();
  log(`${line.length} more job(s) in line for the next runs${formsRead(line)}.${paused ? ` ${paused} on Workday wait until it lets us back in.` : ""}`);
  // Said while the search is new: these are choices made once.
  const left = runNo <= 3 ? await camp.sources.leftOut?.().catch(() => undefined) : undefined;
  if (left?.onWorkday) log(`${left.onWorkday.toLocaleString("en-US")} more openings for you are on Workday, which needs an account at each employer. To include them, see Workday in the README.`);
  if (left?.elsewhere && goal.locations.length) log(`${left.elsewhere.toLocaleString("en-US")} on-site openings are elsewhere in ${fullState(home.state)}. If you'd commute to more towns, add them to locations in goal.yaml.`);
  ledger.note("run", `run ${runNo}: ${Object.entries(tally).map(([k, v]) => `${k} ${v}`).join(", ") || "nothing new"}`);
  return tally;
}

/** When the roles they want last changed. Verdicts from before say little about what suits them now. */
function sameGoalSince(ledger: Ledger, goal: Goal): string {
  const roles = JSON.stringify([...goal.targetRoles].sort());
  const before = ledger.meta("rolesJudgedFor");
  if (before !== roles) {
    ledger.setMeta("rolesJudgedFor", roles);
    if (before) ledger.setMeta("rolesChangedAt", new Date().toISOString());
  }
  return ledger.meta("rolesChangedAt") ?? "";
}

/** Reads employers' replies, so the strategy works from real results. Returns whether the inbox was read. */
async function readMail(ctx: Ctx, camp: CampaignCtx, dryRun: boolean): Promise<boolean> {
  const { cfg, ledger, log } = ctx;
  if (!ctx.mailbox || dryRun) return false; // news of an interview is emailed on
  try {
    const inbox = await syncInbox(ctx.mailbox, ledger, { llm: ctx.llm, limit: cfg.email?.maxPerSync ?? 200, log, self: cfg.email?.address });
    const added = await addAlerts(camp, inbox.alerts);
    if (inbox.alerts.length || added) log(`LinkedIn alerts: ${inbox.alerts.length} job(s) named, ${added} new one(s) found on the employer's own board.`);
    if (inbox.outcomes.length) log(`Inbox: ${inbox.outcomes.join("; ")}`);
    for (const o of inbox.outcomes) ledger.note("outcome", o);
    await passOn(ctx, inbox.replies);
    return true;
  } catch (e) {
    log(`  inbox check skipped: ${errorMessage(e)}`);
    return false;
  }
}

/** Puts back applications that can move again: their questions are answered now, or their form was never sent. */
async function requeue(ctx: Ctx): Promise<void> {
  const { ledger, log } = ctx;
  const released = await releaseAnswered(ledger, applicant(ctx), ctx.llm);
  if (released) log(`${released} application(s) released: their questions are answered now.`);
  for (const row of ledger.byStatus("failed")) {
    const known = screenOf(row);
    if (known.retried || row.stop !== "never_sent") continue;
    ledger.setScreen(row.id, { ...known, retried: true });
    ledger.setStatus(row.id, "matched", { reason: "trying again: the form was never sent" });
  }
}

/** Adds searches when the supply of jobs to send runs low. */
async function widenSearch(ctx: Ctx, { camp, mode, enough, sendable }: Run): Promise<void> {
  const { cfg, ledger, log } = ctx;
  syncGoal(camp);
  const untried = ledger.queries("active").filter((q) => q.runs === 0).length;
  const plannedLately = Date.now() - Date.parse(ledger.meta("plannedAt") ?? "1970-01-01") < 20 * 3_600_000;
  if (cfg.campaign.planner && mode === "tailored" && !plannedLately && untried < 10 && sendable().length < enough) {
    try {
      const plan = await planCampaign(camp);
      ledger.setMeta("plannedAt", new Date().toISOString());
      const changes = applyPlan(camp, plan);
      ledger.note("plan", [plan.note, ...changes].filter(Boolean).join(" | "));
      if (changes.length) log(`Planner: ${changes.join("; ")}`);
    } catch (e) {
      log(`  planner skipped: ${errorMessage(e)}`);
    }
  }
}

/** The least a job from the index scores for having been picked: it goes to the judge before keyword matches, most promising titles first. */
const PICKED = 0.8;

async function search({ ledger, log, llm, goal, pool }: Ctx, { camp, mode, tally }: Run): Promise<void> {
  const boards = ledger.boards("active").length;
  const queries = ledger.queries("active").length;
  log(`Searching ${boards} company board(s) and ${queries} active search(es)...`);
  const candidate = docToText(pool);
  const pick: TitlePicker = async (openings) => {
    const unseen = openings.filter(([, , , url]) => !ledger.has(url));
    if (mode === "efficiency") return unseen.filter(([, title]) => relevance({ title, description: "" }, goalTargets(goal), []) >= 0.6);
    return unseen.length ? pickTitles(llm, unseen, goal, candidate) : [];
  };
  const got = await gather(camp, pick);
  tally.new = got.fresh;
  log(`  ${got.requests} request(s), ${got.seen} postings, ${got.fresh} new.`);
}

/** Postings read again in one run. */
const SECOND_LOOKS = 20;
/** Tries at a posting that won't load, so the same few can't take every place. */
const READ_TRIES = 3;

/** When the line is short, brings back the most promising jobs that were once dropped unread for want of room. */
async function lookAgain({ cfg, goal, ledger, log }: Ctx, { camp, home, rank, enough, sendable }: Run): Promise<void> {
  if (!camp.sources.opening || sendable().length >= enough || ledger.unscreened() >= cfg.matching.maxScreenPerRun) return;
  const wantsPerson = needsPerson(ledger);
  const best = ledger.droppedUnread()
    .map((row) => ({ row, job: ledger.job(row) }))
    .filter(({ row, job }) => (screenOf(row).unreadable ?? 0) < READ_TRIES && canSend(job, cfg) && !wantsPerson(job.applyUrl) && !isWorkdayUrl(job.applyUrl) && !hardFilter(job, goal, cfg, home))
    .map((x) => ({ ...x, promise: rank(x.job.title, relevance({ title: x.job.title, description: "" }, goalTargets(goal), [])) }))
    .filter((x) => x.promise > 0)
    .sort((a, b) => b.promise - a.promise)
    .slice(0, SECOND_LOOKS);
  let back = 0;
  for (const { row, job } of best) {
    const posting = await camp.sources.opening(job.applyUrl, job.company, job.title).catch((e: unknown) => (e instanceof HttpError && [404, 410].includes(e.status) ? null : undefined));
    if (posting?.description) {
      ledger.judgeAgain(row, posting.description);
      back++;
    } else if (posting !== null) {
      // It didn't load, which says nothing about whether the job is still open.
      const known = screenOf(row);
      ledger.setScreen(row.id, { ...known, unreadable: (known.unreadable ?? 0) + 1 });
    } else ledger.setStatus(row.id, "rejected", { reason: "its posting can't be read any more" });
  }
  if (back) log(`Brought back ${back} job(s) that an earlier, fuller backlog had no room for.`);
}

/** Free filters on everything not yet judged. Broad campaigns rank instead of rejecting on keywords. */
async function filterNew(ctx: Ctx, { home, rank, bump }: Run): Promise<void> {
  const { cfg, goal, ledger } = ctx;
  const broad = goal.breadth === "broad";
  const exclusions = ledger.exclusions();
  // A broad campaign also scores a title against the search that found it. Scoring against every
  // search at once let any shared word reach the top score, so the screening order meant nothing.
  const queryText = new Map(ledger.queries().map((q) => [`q:${q.id}`, q.query]));
  const targetsFor = (origin: string | null) => {
    const own = broad && origin ? queryText.get(origin) : undefined;
    return own ? [...goalTargets(goal), own] : goalTargets(goal);
  };
  const nearness = (row: JobRow, job: Job) => relevance(job, targetsFor(row.origin), keywords);
  // Only so many postings are judged in a run, so those Resumetron can apply to itself go first.
  const placeInLine = (row: JobRow, job: Job, near = nearness(row, job)) => {
    const promise = rank(job.title, near);
    return Math.round((row.origin === FROM_INDEX ? PICKED + (1 - PICKED) * promise : promise) * (canSend(job, cfg) ? 100 : 75));
  };
  const keywords = broad ? [...new Set([...goalKeywords(goal), ...poolTags(ctx.pool)])] : goalKeywords(goal);
  const hits = new Map<number, number>();
  const unmet: { row: JobRow; job: Job; hit: GateHit; screen: ScreenDetail }[] = [];
  // Turned-down listings count too: together they show what an employer is.
  const clerkWork = Map.groupBy(ledger.titled(CLERK_WORK), (j) => j.company);
  const scamSign = (row: JobRow, job: Job) => postingSignals(job, row.reposts ?? 0).severe[0] ?? fakeListings(job, clerkWork.get(job.company) ?? []);
  ledger.batch(() => {
    // What they've blocked or changed since a job was found counts for every application not sent yet.
    const unwanted = (job: Job) => (isBlocked(job, goal) ? "blocked company" : exclusions.filter((e) => matchesExclusion(e, job)).map((e) => `excluded (${e.kind}: ${e.pattern})`)[0]);
    for (const row of [...ledger.byStatus("ready"), ...ledger.byStatus("needs_human")]) {
      const job = ledger.job(row);
      // Nobody asks Workday whether a job is still open, so its age decides, unless the person asked for it (fit 100).
      const scam = row.fit === 100 ? undefined : scamSign(row, job);
      const why = unwanted(job) ?? (scam && `scam signal: ${scam}`) ?? (isWorkdayUrl(job.applyUrl) && row.fit !== 100 ? tooOld({ ...job, postedAt: job.postedAt ?? row.discovered_at }, cfg) : null);
      if (!why) continue;
      ledger.setStatus(row.id, "rejected", { reason: why });
      bump("rejected");
    }
    // Rescore what is still waiting for screening, so the order follows the current scoring.
    for (const row of ledger.byStatus("matched")) {
      // A match can wait until its posting is out of date. One you asked for stays, unless you've blocked it since.
      const job = ledger.job(row);
      const no = unwanted(job) ?? (row.reason === ASKED_FOR || tooOld(job, cfg) ? null : hardFilter(job, goal, cfg, home));
      if (no) {
        ledger.setStatus(row.id, "rejected", { reason: no });
        bump("rejected");
        continue;
      }
      const old = row.reason === ASKED_FOR ? null : tooOld(job, cfg);
      const scam = row.reason === ASKED_FOR ? undefined : scamSign(row, job);
      if (old || scam) {
        ledger.setStatus(row.id, "rejected", { reason: old ?? `scam signal: ${scam}` });
        bump(old ? "expired" : "rejected");
        continue;
      }
      if (row.screened_at) continue;
      ledger.setStatus(row.id, "matched", { fit: placeInLine(row, job) });
    }
    const languages = withLevels(goal.eligibility.languages, docToText(ctx.pool));
    for (const row of ledger.byStatus("discovered")) {
      const job = ledger.job(row);
      const ex = exclusions.find((e) => matchesExclusion(e, job));
      if (ex) hits.set(ex.id, (hits.get(ex.id) ?? 0) + 1);
      let why = ex ? `excluded (${ex.kind}: ${ex.pattern})` : hardFilter(job, goal, cfg, home);
      if (!why) {
        // Requirements and warning signs that code can read for itself, each with the sentence it came from.
        const gates = checkGates(job, { ...goal.eligibility, languages });
        const signals = postingSignals(job, row.reposts ?? 0);
        const scam = scamSign(row, job);
        if (scam) why = `scam signal: ${scam}`;
        else if (gates.reject && ["years", "degree", "language", "citizenship"].includes(gates.reject.gate)) {
          const screen = { gates: [...gates.unknown, gates.reject].map(said), warnings: [...signals.warn, ...(job.flags ?? [])] };
          unmet.push({ row, job, hit: gates.reject, screen });
          continue;
        } else if (gates.reject) why = unmetReason(gates.reject);
        else if (gates.unknown.length || signals.warn.length || job.flags?.length) {
          ledger.setScreen(row.id, { gates: gates.unknown.map(said), warnings: [...signals.warn, ...(job.flags ?? [])] });
        }
      }
      const near = nearness(row, job);
      if (why) ledger.setStatus(row.id, "rejected", { reason: why });
      else if (!broad && row.origin !== FROM_INDEX && near < cfg.matching.minKeywordScore) ledger.setStatus(row.id, "rejected", { reason: `low keyword match (${near.toFixed(2)})` });
      else {
        ledger.setStatus(row.id, "matched", { fit: placeInLine(row, job, near), reason: "keyword match" });
        continue;
      }
      bump("rejected");
    }
    for (const [id, n] of hits) ledger.hitExclusion(id, n);
  });
  if (!unmet.length) return;
  const e = goal.eligibility;
  const has = [
    e.degree && (e.degree === "none" ? "no finished college degree" : `${e.degree} degree`),
    e.yearsExperience !== null && `${e.yearsExperience} years of experience`,
    e.languages.length && `languages: ${e.languages.join(", ")}`,
    e.usCitizen !== null && (e.usCitizen ? "US citizen" : `not a US citizen${e.needsSponsorship === false ? ", and needs no sponsorship" : e.needsSponsorship ? ", and needs sponsorship" : ""}`),
  ].filter(Boolean).join("; ");
  // Employers head their lists of wishes in endless ways, so a model reads those lines before a job is dropped over one.
  const wishes = await onlyPreferred(ctx.llm, unmet.map(({ row, job, hit }) => ({ id: row.id, quote: hit.quote, has, job }))).catch(() => undefined);
  if (!wishes) return; // the next run asks again
  ledger.batch(() => {
    for (const { row, job, hit, screen } of unmet) {
      if (wishes.has(row.id)) {
        ledger.setScreen(row.id, screen);
        ledger.setStatus(row.id, "matched", { fit: placeInLine(row, job), reason: "keyword match" });
      } else {
        ledger.setStatus(row.id, "rejected", { reason: unmetReason(hit) });
        bump("rejected");
      }
    }
  });
}
const said = (h: GateHit) => `${h.detail}: "${h.quote}"`;
const unmetReason = (h: GateHit) => `gate: ${h.detail} ("${h.quote}")`;

/** The jobs worth applying to now. Tailored mode asks the model; efficiency mode matches standards. */
async function choose(ctx: Ctx, run: Run): Promise<Candidate[]> {
  const { cfg, ledger, log } = ctx;
  const picks: Candidate[] = [];
  if (run.mode === "efficiency") {
    if (!ctx.standards.length) throw new Error("efficiency mode needs at least one standard resume: run `resumetron standard build`");
    for (const row of ledger.byStatus("matched")) {
      const job = ledger.job(row);
      const best = pickStandard(job, ctx.standards, cfg.efficiency.minStandardScore);
      if (!best) continue;
      if (row.track_id == null) {
        row.track_id = originTrack(ledger, row.origin);
        ledger.setTrack(row.id, row.track_id);
      }
      picks.push({ row, job, standard: best.standard });
    }
  } else {
    const down = await screen(ctx, run.minFit, () => run.enough - run.sendable().length, run.rejectIfClosed, run.bump);
    if (down) throw new Outage(down);
    // A good match from an aggregator can go out once the employer's own form is found.
    // Asking the job index and Himalayas is free. A web search is the dearest step there is: only for the better
    // matches, best first, and only until this run has enough to send.
    const short = cfg.quota.maxPerDay - run.sendable().length;
    // With enough to send already, only the very best still get a search.
    const searchFrom = short <= 0 ? 75 : Math.min(70, run.minFit + 10);
    const formless = ledger.screened(run.minFit).sort((a, b) => (b.fit ?? 0) - (a.fit ?? 0)).map((r) => ledger.job(r)).filter((j) => !canSend(j, cfg));
    const found = await discoverBoards(run.camp, formless.map((j) => j.company), formless, Math.max(short, 3), searchFrom);
    if (found.length) {
      log(`Found employers' own postings: ${found.join(", ")}`);
      const more = await sweepNewBoards(run.camp);
      if (more) log(`  read their boards: ${more} more new postings, screened on the next run`);
    }
    await searchEmployerSites(ctx, run.camp, run.minFit, cfg.quota.maxPerRun - run.sendable().length);
    for (const row of ledger.screened(run.minFit)) picks.push({ row, job: ledger.job(row) });
  }
  // Forms prepared while every application needed your approval go out once submitting is automatic.
  if (run.sending) for (const row of ledger.byStatus("ready")) picks.unshift({ row, job: ledger.job(row) });
  return picks;
}

/** Employers' own websites opened per run, at about 20 seconds each. */
const SITES_PER_RUN = 10;

/** Good matches whose employer takes applications on its own website: each site is searched once for the job's form. */
async function searchEmployerSites(ctx: Ctx, camp: CampaignCtx, minFit: number, need: number): Promise<void> {
  const { cfg, ledger, log } = ctx;
  let found = 0;
  let left = SITES_PER_RUN;
  for (const row of ledger.screened(minFit)) {
    if (found >= need || left <= 0) break;
    const known = screenOf(row);
    const job = ledger.job(row);
    if (!known.employerUrl || known.siteSearched || canSend(job, cfg)) continue;
    left--;
    try {
      const form = await findOwnForm(ctx.browser, job, known.employerUrl, cfg.browser.navigationTimeoutMs);
      ledger.setScreen(row.id, { ...known, siteSearched: true });
      if (!form) continue;
      if ("form" in form) {
        ledger.linkForm(row.id, form.form);
        log(`  found the application form on ${job.company}'s own site`);
      } else {
        const linked: string[] = [];
        await linkForm(camp, job, [form.elsewhere], linked);
        if (!linked.length) continue;
        log(`  ${job.company}'s own site leads to its posting: ${linked.join(", ")}`);
      }
      found++;
    } catch {} // a site that didn't answer is tried again on the next run
  }
}

/** Applications worked on at once, each on a different site. Only one is ever being sent. */
const AT_ONCE = 3;

type Prepared = { closed: string } | { blocked: FormResult } | { packet: Packet };

/**
 * Gets applications ready a few ahead of their turn: is the posting still open, can its form be answered, and
 * then its documents. What it has to say is kept until the job's turn, so the log reads in order.
 */
function workAhead(ctx: Ctx, { mode, rejectIfClosed }: Pick<Run, "mode" | "rejectIfClosed">, queue: Candidate[]) {
  const started = new Map<string, { host: string; lines: string[]; result: Promise<Prepared> }>();
  const start = (p: Candidate) => {
    const lines: string[] = [];
    const quiet = { ...ctx, log: (s: string) => void lines.push(s) };
    const result = (async (): Promise<Prepared> => {
      const closed = await rejectIfClosed(p.job);
      if (closed) return { closed };
      const ready = p.row.packet_dir ? packetIn(p.row.packet_dir, ctx.pool.contact.name) : undefined;
      if (ready) return { packet: ready };
      // Read the form before writing anything for it: one only you can answer costs no tokens.
      const blocked = await checkForm(quiet, p.job, packetDir(ctx.ws.applications, p.job), mode);
      return typeof blocked !== "string" ? { blocked } : { packet: await preparePacket(quiet, p.job, mode, p.standard) };
    })();
    result.catch(() => {}); // reported when its turn comes
    started.set(p.job.id, { host: new URL(p.job.applyUrl).host, lines, result });
  };
  return {
    async take(p: Candidate, room: number, skip: (p: Candidate) => boolean): Promise<Prepared> {
      if (!started.has(p.job.id)) start(p);
      const later = queue.slice(queue.indexOf(p) + 1);
      for (const next of later) {
        // Never more than today's free places, so nothing is written that can't go out.
        if (started.size >= Math.min(AT_ONCE, room)) break;
        const { host } = new URL(next.job.applyUrl);
        const busy = [...started.entries()].some(([id, s]) => s.host === host || companyKey(ctx.ledger.must(id).company) === companyKey(next.job.company));
        if (!started.has(next.job.id) && !busy && !isWorkdayUrl(next.job.applyUrl) && !skip(next)) start(next);
      }
      const mine = started.get(p.job.id)!;
      try {
        return await mine.result;
      } finally {
        started.delete(p.job.id);
        for (const line of mine.lines) ctx.log(line);
      }
    },
    /** Lets what was started finish, so nothing is still running when the browser closes. */
    settled: () => Promise.allSettled([...started.values()].map((s) => s.result)),
  };
}

/**
 * Prepares and applies within quota: each strategy track gets its share of today's slots,
 * best fit first within a track; slots a track can't use go to the best remaining jobs.
 */
async function apply(ctx: Ctx, { mode, sending, dryRun, minFit, bump, rejectIfClosed }: Run, picks: Candidate[]): Promise<void> {
  const { cfg, ledger, log } = ctx;
  let room = Math.min(cfg.quota.maxPerRun, cfg.quota.maxPerDay - ledger.usedToday(cfg.submit));
  if (room <= 0) log("Today's quota is used; the rest wait for the next run.");
  let finished = false;
  let unwritten: Candidate | undefined; // the best match that stopped before its resume was written
  const refusing = new Map<string, number>(); // site -> its other jobs left for the next run
  const wantsPerson = needsPerson(ledger);
  const queue = orderByStrategy(ctx, picks.filter((x) => canSend(x.job, cfg)), room, mode).sort((a, b) => Number(wantsPerson(a.job.applyUrl)) - Number(wantsPerson(b.job.applyUrl)));
  const ahead = workAhead(ctx, { mode, rejectIfClosed }, queue);
  const pastLimit = (p: Candidate) => p.row.status !== "ready" && ledger.companyCount30d(p.job.company, true) >= cfg.quota.maxPerCompanyPer30Days;
  for (const p of queue) {
    if (room <= 0) break;
    if (resting(ledger, p.job.applyUrl)) continue;
    const { host } = new URL(p.job.applyUrl);
    if (refusing.has(host)) {
      refusing.set(host, refusing.get(host)! + 1);
      continue;
    }
    if (pastLimit(p)) continue;
    log(`\n> ${p.job.company} | ${p.job.title}  (fit ${p.row.fit ?? "?"})`);
    try {
      const prepared = await ahead.take(p, room, (next) => pastLimit(next) || resting(ledger, next.job.applyUrl) || refusing.has(new URL(next.job.applyUrl).host));
      if ("closed" in prepared) {
        log(`  closed: ${prepared.closed}`);
        continue;
      }
      const blocked = "blocked" in prepared ? prepared.blocked : undefined;
      if ("packet" in prepared && !dryRun && !wantsPerson(p.job.applyUrl) && p.row.reason !== ASKED_FOR) {
        const { report, later } = await employerDoubt(ctx, p.job);
        if (later) {
          log("  left for the next run, because fake employers advertise this kind of job");
          continue;
        }
        if (report) {
          const reason = `this employer may be a fake: ${report} If you know it's real: resumetron apply ${p.job.id.slice(0, 8)}`;
          ledger.setStatus(p.job.id, "needs_human", { reason, packet_dir: prepared.packet.dir });
          bump("needs_human");
          log(`  needs_human: ${reason}`);
          continue;
        }
      }
      const result = "packet" in prepared ? await processForm(ctx, p.job, prepared.packet, { submit: sending, mode, signIn: !dryRun }) : prepared.blocked;
      const handed = workdayAnswered(ledger, p.job.applyUrl, result, minFit);
      if (handed) log(`  The ${handed} application(s) waiting on Workday are yours to send now. Each opens filled in: resumetron finish`);
      ledger.setStatus(p.job.id, result.status, { reason: result.detail, stop: result.stop, packet_dir: "packet" in prepared ? prepared.packet.dir : packetDir(ctx.ws.applications, p.job) });
      const started = result.status === "ready" && result.detail.includes(FIRST_STEP);
      bump(started ? "started" : result.status);
      log(`  ${started ? "started" : result.status}: ${result.detail}`);
      if (blocked?.status === "needs_human") unwritten ??= p;
      if (result.status === "ready") finished = true;
      if (["ready", "submitted", "unconfirmed"].includes(result.status)) room--;
      if (sending && result.status === "submitted") await sleep(cfg.quota.minDelaySeconds * 1000);
    } catch (e) {
      if (e instanceof BudgetExceededError) {
        log(`Token budget reached: ${e.message}. Stopping this run.`);
        break;
      }
      if (e instanceof Gone) {
        log(`  ${e.message}`);
        ledger.setStatus(p.job.id, "rejected", { reason: e.message });
        bump("rejected");
        continue;
      }
      if (e instanceof TurnedAway) {
        // Asking a site that refuses only makes it worse: its other jobs wait for the next run too.
        if (e.kind === "refused") refusing.set(e.host, 0);
        const known = screenOf(ledger.must(p.job.id));
        const times = (known.turnedAway ?? 0) + 1;
        ledger.setScreen(p.job.id, { ...known, turnedAway: times });
        if (times >= 3) ledger.setStatus(p.job.id, "needs_human", { reason: `${e.message} on ${times} runs; open it yourself` });
        log(`  ${e.message}; ${times >= 3 ? "it's in your queue" : "trying again next run"}`);
        unwritten ??= p;
        continue;
      }
      if (ledger.must(p.job.id).status === "unconfirmed") {
        log(`  unconfirmed: something went wrong while it was being sent (${errorMessage(e)})`);
        bump("unconfirmed");
        room--;
        continue;
      }
      if (await providerDown(ctx.llm)) {
        await ahead.settled();
        throw new Outage(e);
      }
      if (/^provider (command|returned)/.test(errorMessage(e))) {
        log(`  the AI stopped answering for a moment (${errorMessage(e)}); this one waits for the next run`);
        continue;
      }
      log(`  failed to prepare: ${errorMessage(e)}`);
      ledger.setStatus(p.job.id, "needs_human", { reason: `preparation error: ${errorMessage(e)}` });
      bump("needs_human");
    }
  }
  await ahead.settled();
  // A trial run should still have something to show for its best match.
  const first = ledger.screened(minFit).find((r) => !r.packet_dir);
  const example = unwritten ?? (first && { row: first, job: ledger.job(first), standard: undefined });
  if (dryRun && !finished && example) {
    const { job, standard } = example;
    log(`\n> ${job.company} | ${job.title}: writing its resume, so you have one to look at`);
    try {
      const { dir, resumePath, resumeText, coverText } = await preparePacket(ctx, job, mode, standard);
      writeFieldsFile(dir, { fields: [], ...readFields(dir), resumeText, coverText });
      ledger.setStatus(job.id, ledger.must(job.id).status, { packet_dir: dir, stop: ledger.must(job.id).stop ?? undefined });
      log(`  ${resumePath}`);
    } catch (e) {
      log(`  not written: ${errorMessage(e)}`);
    }
  }
  for (const [host, n] of refusing) if (n) log(`\n${n} more job(s) on ${host} wait for the next run, because it isn't opening.`);
}

/** Forms read ahead per run, at about 15 seconds each. */
const FORMS_AHEAD = 12;

/**
 * Reads the forms of jobs that wait for a free slot. One that needs the person reaches them now instead of
 * taking its turn first, and the next run finds another job to stand in line.
 */
async function readAhead(ctx: Ctx, { mode, sendable, bump }: Run): Promise<void> {
  const { ledger, log } = ctx;
  const unread = sendable().filter((row) => !screenOf(row).formRead && !isWorkdayUrl(ledger.job(row).applyUrl));
  for (const row of unread.slice(0, FORMS_AHEAD)) {
    const job = ledger.job(row);
    const dir = packetDir(ctx.ws.applications, job);
    try {
      const blocked = await checkForm(ctx, job, dir, mode);
      if (typeof blocked === "string") {
        ledger.setScreen(row.id, { ...screenOf(row), formRead: blocked });
        continue;
      }
      ledger.setStatus(row.id, blocked.status, { reason: blocked.detail, stop: blocked.stop, packet_dir: dir });
      bump(blocked.status);
      log(`  read ahead: ${job.company} | ${job.title}: ${blocked.detail}`);
    } catch (e) {
      if (e instanceof BudgetExceededError) return;
      if (await providerDown(ctx.llm)) throw new Outage(e);
      log(`  read ahead: ${job.company} | ${job.title}: ${errorMessage(e)}; its turn comes on a later run`);
    }
  }
}

/** Looks the employer of a remote job up before it gets anything about the person. Fake employers only offer remote work. "later" when an easy remote job's employer couldn't be looked up. */
async function employerDoubt(ctx: Ctx, job: Job): Promise<{ report?: string; later?: true }> {
  const { cfg, ledger, log } = ctx;
  const lookup = cfg.sources.lookup;
  const checker = ctx.checker ?? (lookup?.type === "command" ? webChecker(lookup, ctx.meter) : undefined);
  if (!checker || !job.remote) return {};
  try {
    return { report: (await checkEmployer(ledger, checker, job)).report };
  } catch (e) {
    if (e instanceof BudgetExceededError) throw e;
    log(`  the employer couldn't be looked up: ${errorMessage(e)}`);
    return isClerkWork(job) ? { later: true } : {};
  }
}

/** Around each application: people to write to, and follow-ups that are due. */
async function writeToPeople(ctx: Ctx, { camp, mode, minFit, tally, rejectIfClosed }: Run, mailRead: boolean): Promise<void> {
  const { cfg, ledger } = ctx;
  const lookup = cfg.sources.lookup;
  const researcher = ctx.researcher ?? (lookup?.type === "command" ? webResearcher(lookup, ctx.meter) : undefined);
  const formless: JobRow[] = [];
  const employers = new Set<string>(); // one job each per run, so an employer with a posting in every state leaves room for the others
  const stopped = ledger.byStatus("needs_human").filter((r) => r.stop === "human_check");
  for (const row of [...stopped, ...ledger.screened(minFit).filter((r) => !canSend(ledger.job(r), cfg))]) {
    if (formless.length >= cfg.quota.maxPerRun) break;
    if (row.outreach_at || (row.fit ?? 0) < cfg.outreach.minFit || employers.has(companyKey(row.company))) continue;
    if (await rejectIfClosed(ledger.job(row))) continue;
    formless.push(row);
    employers.add(companyKey(row.company));
  }
  const sent = await reachOut(
    {
      ...ctx,
      researcher,
      applications: ctx.ws.applications,
      prepare: (job) => preparePacket(ctx, job, mode),
      linkForm: async (job, urls) => {
        await linkForm(camp, job, urls, []);
        await sweepNewBoards(camp);
        return canSend(ledger.job(ledger.must(job.id)), cfg);
      },
    },
    formless,
  );
  // An employer may have answered in mail that couldn't be read, so a follow-up waits until it can.
  const followups = mailRead ? await followUp(ctx) : 0;
  if (sent.applied) tally.submitted = (tally.submitted ?? 0) + sent.applied;
  if (sent.notes) tally.emails = sent.notes;
  if (followups) tally.followups = followups;
}

/** Days of applications to keep screened and waiting. Screening stops there, so no tokens go to jobs that would expire unsent. */
const STOCK_DAYS = 3;
/** Postings of one employer judged side by side. When none of them fits, its others wait for a later run: some employers post one job under 200 titles. */
const PER_EMPLOYER = 5;
/** Misses in a row after which a run stops judging. The best guesses come first, so the rest would do no better. */
const GIVE_UP = 60;
/** Model calls screening makes at once. */
const SCREENERS = 6;
/** The same posting can score this many points higher or lower on another reading, so a score this close to the bar is the average of two. */
const CLOSE_CALL = 5;

/**
 * Screens waiting postings until `short()` says the stock is full or the run's limit is reached.
 * Jobs that can go out without a person go first, then others with a form Resumetron can fill, each the most promising first. Returns the error when
 * the model provider has stopped answering.
 */
async function screen(ctx: Ctx, minFit: number, short: () => number, rejectIfClosed: (j: Job) => Promise<string | undefined>, bump: (k: string) => void): Promise<unknown> {
  const { cfg, goal, ledger, log } = ctx;
  const perEmployer = new Map<string, number>();
  // Everyone's best few come before anyone's sixth.
  const waiting = ledger.byStatus("matched").filter((r) => !r.screened_at && !resting(ledger, ledger.job(r).applyUrl))
    .map((row) => {
      const nth = perEmployer.get(companyKey(row.company)) ?? 0;
      perEmployer.set(companyKey(row.company), nth + 1);
      return { row, job: ledger.job(row), turn: Math.floor(nth / PER_EMPLOYER) };
    })
    .sort((a, b) => a.turn - b.turn);
  const back = ledger.reconsider(minFit);
  if (back) log(`${back} job(s) turned down earlier meet your bar now, so they are back in line.`);
  let judged = 0;
  let closest: { row: JobRow; fit: number } | undefined;
  const fits = new Set<string>();
  const misses = new Map<string, number>();
  // Every local opening is considered, whatever its title, so the ones that share nothing with the goal go last.
  const related = (w: { row: JobRow }) => (w.row.fit ?? 0) >= cfg.matching.minKeywordScore * 100;
  // Jobs that can go out without a person come first, in the order they already have.
  const wantsPerson = needsPerson(ledger);
  const fillable = waiting.filter((w) => canSend(w.job, cfg) && related(w)).sort((a, b) => Number(wantsPerson(a.job.applyUrl)) - Number(wantsPerson(b.job.applyUrl)));
  const others = waiting.filter((w) => !canSend(w.job, cfg) && related(w));
  // Without a form, most matches only ever become a suggestion, so they get a small share.
  const reserved = Math.min(others.length, Math.ceil(cfg.matching.maxScreenPerRun / 6));
  const first = [...fillable.slice(0, cfg.matching.maxScreenPerRun - reserved), ...others.slice(0, reserved)];
  const queue = [...first, ...[...others.slice(reserved), ...waiting.filter((w) => !related(w))].slice(0, cfg.matching.maxScreenPerRun - first.length)];
  const candidate = docToText(ctx.pool);
  const tracks = ledger.tracks("proposed", "active", "cemented");
  if (queue.length && short() > 0) log(`Judging up to ${queue.length} posting(s) against your background, ${SCREEN_BATCH * SCREENERS} at a time...`);
  const judge = (jobs: typeof waiting) => {
    const items = jobs.map(({ row, job }) => {
      const known = screenOf(row);
      return { job, notes: [...(known.gates ?? []).map((g) => `hard requirement the seeker hasn't said whether they meet: ${g}`), ...(known.warnings ?? []).map((w) => `warning sign: ${w}`)] };
    });
    return screenJobs(ctx.llm, items, goal, candidate, tracks, cfg.matching.weights, availability(ctx.bank));
  };
  while (queue.length && short() > 0 && (fits.size > 0 || judged < GIVE_UP)) {
    const round: typeof queue = [];
    while (queue.length && round.length < SCREEN_BATCH * SCREENERS) {
      const next = queue.shift()!;
      const employer = companyKey(next.row.company);
      if (fits.has(employer) || (misses.get(employer) ?? 0) < PER_EMPLOYER) round.push(next);
    }
    if (!round.length) break;
    const open = (await Promise.all(round.map(async (w) => ((await rejectIfClosed(w.job)) ? null : w)))).filter((w) => w !== null);
    const batches = Array.from({ length: Math.ceil(open.length / SCREEN_BATCH) }, (_, i) => open.slice(i * SCREEN_BATCH, (i + 1) * SCREEN_BATCH));
    const results = await Promise.allSettled(batches.map(judge));
    const close = results.flatMap((r, i) => (r.status === "fulfilled" ? r.value.flatMap((s, k) => (s && !s.dealbreaker && Math.abs(s.fit - minFit) <= CLOSE_CALL ? [{ verdicts: r.value, k, first: s, posting: batches[i][k] }] : [])) : []));
    for (let i = 0; i < close.length; i += SCREEN_BATCH) {
      const some = close.slice(i, i + SCREEN_BATCH);
      const again = await judge(some.map((c) => c.posting)).catch(() => []); // the first reading stands
      for (const [n, { verdicts, k, first }] of some.entries()) {
        const second = again[n];
        if (second) verdicts[k] = { ...second, fit: Math.round((first.fit + second.fit) / 2) };
      }
    }
    for (const [i, r] of results.entries()) {
      if (r.status === "rejected") continue;
      for (const [k, s] of r.value.entries()) {
        if (!s) continue;
        const { row } = batches[i][k];
        const passed = worthApplying(s, minFit);
        judged++;
        const byScore = !passed && worthApplying(s, 0);
        if (byScore && s.fit > (closest?.fit ?? 0)) closest = { row, fit: s.fit };
        ledger.setScreen(row.id, { ...screenOf(row), factors: s.factors, gaps: s.gaps, strengths: s.strengths, under: byScore ? minFit : undefined });
        ledger.setTrack(row.id, tracks.some((t) => t.id === s.track) ? s.track! : originTrack(ledger, row.origin));
        ledger.setStatus(row.id, passed ? "matched" : "rejected", { fit: s.fit, reason: `screened: ${s.reason}`, screened: true });
        ledger.credit(row.origin, passed);
        const employer = companyKey(row.company);
        if (passed) fits.add(employer);
        else misses.set(employer, (misses.get(employer) ?? 0) + 1);
        if (!passed) bump("rejected");
      }
    }
    const good = results.flatMap((r) => (r.status === "fulfilled" ? r.value : [])).filter((x) => x && worthApplying(x, minFit)).length;
    const read = results.flatMap((r) => (r.status === "fulfilled" ? r.value : [])).filter((s) => s).length;
    if (read) log(`  judged ${read}: ${good} good match${good === 1 ? "" : "es"}`);
    const failure = results.find((r) => r.status === "rejected")?.reason;
    if (failure instanceof BudgetExceededError) {
      log(`  ${failure.message}; the postings left are judged on the next run`);
      break;
    }
    if (failure) {
      if (await providerDown(ctx.llm)) return failure;
      log(`  screening a batch failed: ${errorMessage(failure)}`);
    }
  }
  if (judged && !fits.size && closest) {
    log(`None of them reached your bar of ${minFit}. The closest: ${closest.row.company} | ${closest.row.title} (fit ${closest.fit}). To apply to it anyway: resumetron restore ${closest.row.id.slice(0, 8)}`);
    if (goal.breadth === "focused") log("To take jobs you're about half qualified for, set breadth: broad in goal.yaml.");
  }
  return undefined;
}

/**
 * After a model call fails, tells an outage from a problem with one job: a trivial request that
 * also fails means the provider is down, so no job should be judged by that failure.
 */
async function providerDown(llm: Llm): Promise<boolean> {
  for (const wait of [2000, 8000, 0]) {
    try {
      await llm.complete({ purpose: "probe", system: "Reply with the word OK.", messages: [{ role: "user", content: "OK?" }], maxTokens: 2000 });
      return false;
    } catch (e) {
      if (e instanceof BudgetExceededError) return false;
      await sleep(wait); // it may only be out for a moment
    }
  }
  return true;
}

/** The track of the search that surfaced a job, if it has one. */
function originTrack(ledger: Ledger, origin: string | null): number | null {
  if (!origin?.startsWith("q:")) return null;
  const row = ledger.db.prepare("SELECT track_id FROM queries WHERE id = ?").get(Number(origin.slice(2))) as any;
  return row?.track_id ?? null;
}

/** Orders candidates so today's slots follow the strategy's quota shares. */
function orderByStrategy<P extends { row: JobRow }>(ctx: Ctx, picks: P[], room: number, mode: Config["mode"]): P[] {
  const stats = trackStats(ctx.ledger, mode);
  const live = new Set(stats.filter((s) => s.track.status !== "retired").map((s) => s.track.id));
  if (!live.size) return picks;
  const quota = slots(allocate(stats, ctx.cfg.strategy), room);
  const first: P[] = [];
  const rest: P[] = [];
  const used = new Map<number, number>();
  for (const p of picks) {
    const t = p.row.track_id;
    if (t != null && live.has(t) && (used.get(t) ?? 0) < (quota.get(t) ?? 0)) {
      used.set(t, (used.get(t) ?? 0) + 1);
      first.push(p);
    } else rest.push(p);
  }
  return [...first, ...rest];
}

/** Bullet tags from the pool: the vocabulary a broad search scores postings against. */
function poolTags(pool: Pool): string[] {
  return [...new Set([...bullets(pool)].flatMap((b) => b.bullet.tags))].slice(0, 40);
}
