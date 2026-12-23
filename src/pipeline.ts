import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BrowserHost } from "./browser.ts";
import type { Config } from "./config.ts";
import { extractFields } from "./forms/extract.ts";
import type { Page } from "playwright";
import { HUMAN_CHECK, TRY_AGAIN, fillForm, readOutcome, submitForm } from "./forms/fill.ts";
import { SEL, advance, attachResume, enterWorkday, isWorkdayUrl, pressSubmit, recover, redact, requiredErrors, reviewOmissions, stepName, verificationLinkIn } from "./forms/workday.ts";
import { type Resolution, type ResolveInputs, isCoverField, resolveFields } from "./forms/resolve.ts";
import { type Packet, packetDir, packetIn, readFields, resumePathIn, writeFieldsFile } from "./packets.ts";
import { coverRequested } from "./posting.ts";
import { type Applicant, applicantKey } from "./forms/judge.ts";
import { releaseAnswered } from "./questions.ts";
import { type Researcher, followUp, passOn, reachOut, webResearcher } from "./outreach.ts";
import { type Ledger, type JobRow, screenOf } from "./ledger.ts";
import { checkGates } from "./gates.ts";
import { unfinished } from "./guard.ts";
import { notAJob, postingSignals } from "./legitimacy.ts";
import { BudgetExceededError, type Llm } from "./llm/index.ts";
import { goalKeywords, goalTargets, hardFilter, pickStandard, relevance, SCREEN_BATCH, screenJobs } from "./match.ts";
import { compose, docToText } from "./resume/compose.ts";
import { type CampaignCtx, applyPlan, discoverBoards, gather, linkForm, matchesExclusion, planCampaign, sweepNewBoards, syncGoal } from "./campaign.ts";
import { type AnswerBank, type Goal, type Job, type Pool, type ResumeDoc, type Standard, TailorPlan, bullets } from "./schema.ts";
import { checkReadability, keywordCoverage, pdfText } from "./resume/verify.ts";
import { type SourceSet, isBreezyUrl, liveSources } from "./sources.ts";
import { clearBreezyParse } from "./forms/breezy.ts";
import { sendToEmployer, type Mailbox, applicationEmail, applyByEmailAddress, canSend, hasSendInstructions, syncInbox } from "./email.ts";
import { allocate, maybeReview, slots, trackStats } from "./strategy.ts";
import { tailorPlan, templateCoverLetter, writeCoverLetter } from "./tailor.ts";
import { errorMessage, safeFileName, sleep } from "./util.ts";
import type { Home } from "./places.ts";
import type { Workspace } from "./workspace.ts";

export interface Ctx {
  ws: Workspace;
  cfg: Config;
  pool: Pool;
  goal: Goal;
  bank: AnswerBank;
  standards: Standard[];
  ledger: Ledger;
  llm: Llm;
  browser: BrowserHost;
  log: (s: string) => void;
  sources?: SourceSet;
  mailbox?: Mailbox;
  researcher?: Researcher;
}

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
  const camp: CampaignCtx = { cfg, goal, pool: ctx.pool, ledger, llm: ctx.llm, sources: ctx.sources ?? liveSources(cfg, { goal, home, cacheDir: join(ctx.ws.root, "cache"), log, record: (p, u) => ledger.recordUsage(p, u) }), log };
  const minFit = goal.breadth === "broad" ? cfg.matching.minFitBroad : cfg.matching.minFit;
  const r: Run = {
    mode: opts.mode ?? cfg.mode, sending: cfg.submit === "auto" && !opts.dryRun, dryRun: Boolean(opts.dryRun), home, minFit, camp, tally, bump,
    enough: cfg.quota.maxPerDay * STOCK_DAYS,
    sendable: () => ledger.screened(minFit).filter((row) => canSend(ledger.job(row), cfg)),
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

  await readMail(ctx, r.dryRun);
  try {
    const memo = await maybeReview({ cfg, goal, pool: ctx.pool, ledger, llm: ctx.llm, root: ctx.ws.root, log });
    if (memo) log(`Strategy memo: ${memo}`);
  } catch (e) {
    log(`  strategy review skipped: ${errorMessage(e)}`);
  }
  await requeue(ctx);
  await widenSearch(ctx, r);
  try {
    await search(ctx, r);
    filterNew(ctx, r);
    await apply(ctx, r, await choose(ctx, r));
  } catch (e) {
    if (!(e instanceof Outage)) throw e;
    log(`The model provider isn't answering (${e.message}). Stopping this run; no job was changed.`);
    ledger.note("run", `run ${runNo}: stopped, the model provider isn't answering`);
    return tally;
  }
  if (r.sending && ctx.mailbox) await writeToPeople(ctx, r);
  log(`${r.sendable().length} more job(s) ready to apply to on the next runs.`);
  ledger.note("run", `run ${runNo}: ${Object.entries(tally).map(([k, v]) => `${k} ${v}`).join(", ") || "nothing new"}`);
  return tally;
}

/** Reads employers' replies, so the strategy works from real results. */
async function readMail(ctx: Ctx, dryRun: boolean): Promise<void> {
  const { cfg, ledger, log } = ctx;
  if (!ctx.mailbox || dryRun) return; // news of an interview is emailed on
  try {
    const inbox = await syncInbox(ctx.mailbox, ledger, { llm: ctx.llm, limit: cfg.email?.maxPerSync ?? 200, log });
    if (inbox.outcomes.length) log(`Inbox: ${inbox.outcomes.join("; ")}`);
    for (const o of inbox.outcomes) ledger.note("outcome", o);
    await passOn(ctx, inbox.replies);
  } catch (e) {
    log(`  inbox check skipped: ${errorMessage(e)}`);
  }
}

/** Puts back applications that can move again: their questions are answered now, or their form was never sent. */
async function requeue(ctx: Ctx): Promise<void> {
  const { ledger, log } = ctx;
  const released = await releaseAnswered(ledger, applicant(ctx), ctx.llm);
  if (released) log(`${released} application(s) released: their questions are answered now.`);
  for (const row of ledger.byStatus("failed")) {
    const known = screenOf(row);
    if (known.retried || !row.reason?.endsWith(TRY_AGAIN)) continue;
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

async function search({ ledger, log }: Ctx, { camp, tally }: Run): Promise<void> {
  const boards = ledger.boards("active").length;
  const queries = ledger.queries("active").length;
  log(`Searching ${boards} company board(s) and ${queries} active search(es)...`);
  const got = await gather(camp);
  tally.new = got.fresh;
  log(`  ${got.requests} request(s), ${got.seen} postings, ${got.fresh} new.`);
}

/** Free filters on everything not yet judged. Broad campaigns rank instead of rejecting on keywords. */
function filterNew(ctx: Ctx, { home, bump }: Run): void {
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
  const keywords = broad ? [...new Set([...goalKeywords(goal), ...poolTags(ctx.pool)])] : goalKeywords(goal);
  const hits = new Map<number, number>();
  ledger.batch(() => {
  // Rescore what is still waiting for screening, so the order follows the current scoring.
  for (const row of ledger.byStatus("matched")) {
    if (row.screened_at) continue;
    ledger.setStatus(row.id, "matched", { fit: Math.round(relevance(ledger.job(row), targetsFor(row.origin), keywords) * 100) });
  }
  for (const row of ledger.byStatus("discovered")) {
    const job = ledger.job(row);
    const ex = exclusions.find((e) => matchesExclusion(e, job));
    if (ex) hits.set(ex.id, (hits.get(ex.id) ?? 0) + 1);
    let why = ex ? `excluded (${ex.kind}: ${ex.pattern})` : hardFilter(job, goal, cfg, home);
    if (!why) {
      // Requirements and warning signs that code can read for itself, each with the sentence it came from.
      const gates = checkGates(job, goal.eligibility);
      const signals = postingSignals(job, row.reposts ?? 0);
      if (gates.reject) why = `gate: ${gates.reject.detail} ("${gates.reject.quote}")`;
      else if (signals.severe.length) why = `scam signal: ${signals.severe[0]}`;
      else if (gates.unknown.length || signals.warn.length || job.flags?.length) {
        ledger.setScreen(row.id, { gates: gates.unknown.map((h) => `${h.detail}: "${h.quote}"`), warnings: [...signals.warn, ...(job.flags ?? [])] });
      }
    }
    const score = relevance(job, targetsFor(row.origin), keywords);
    if (why) ledger.setStatus(row.id, "rejected", { reason: why });
    else if (!broad && score < cfg.matching.minKeywordScore) ledger.setStatus(row.id, "rejected", { reason: `low keyword match (${score.toFixed(2)})` });
    else {
      ledger.setStatus(row.id, "matched", { fit: Math.round(score * 100), reason: "keyword match" });
      continue;
    }
    bump("rejected");
  }
  for (const [id, n] of hits) ledger.hitExclusion(id, n);
  });
}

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
    const formless = ledger.screened(run.minFit).map((r) => ledger.job(r)).filter((j) => !canSend(j, cfg));
    const found = await discoverBoards(run.camp, formless.map((j) => j.company), formless);
    if (found.length) {
      log(`Found employers' own postings: ${found.join(", ")}`);
      const more = await sweepNewBoards(run.camp);
      if (more) log(`  read their boards: ${more} more new postings, screened on the next run`);
    }
    for (const row of ledger.screened(run.minFit)) picks.push({ row, job: ledger.job(row) });
  }
  // Forms prepared while every application needed your approval go out once submitting is automatic.
  if (run.sending) for (const row of ledger.byStatus("ready")) picks.unshift({ row, job: ledger.job(row) });
  return picks;
}

/**
 * Prepares and applies within quota: each strategy track gets its share of today's slots,
 * best fit first within a track; slots a track can't use go to the best remaining jobs.
 */
async function apply(ctx: Ctx, { mode, sending, dryRun, bump, rejectIfClosed }: Run, picks: Candidate[]): Promise<void> {
  const { cfg, ledger, log } = ctx;
  let room = Math.min(cfg.quota.maxPerRun, cfg.quota.maxPerDay - ledger.usedToday());
  if (room <= 0) log("Today's quota is used; the rest wait for the next run.");
  for (const p of orderByStrategy(ctx, picks.filter((x) => canSend(x.job, cfg)), room, mode)) {
    if (room <= 0) break;
    if (p.row.status !== "ready" && ledger.companyCount30d(p.job.company, true) >= cfg.quota.maxPerCompanyPer30Days) continue;
    log(`\n> ${p.job.company} | ${p.job.title}  (fit ${p.row.fit ?? "?"})`);
    const closed = await rejectIfClosed(p.job);
    if (closed) {
      log(`  closed: ${closed}`);
      continue;
    }
    try {
      const dir = packetDir(ctx.ws.applications, p.job);
      const ready = p.row.packet_dir ? packetIn(p.row.packet_dir, ctx.pool.contact.name) : undefined;
      // Read the form before writing anything for it: one only you can answer costs no tokens.
      const blocked = ready ? undefined : await checkForm(ctx, p.job, dir, mode);
      const result = blocked ?? (await processForm(ctx, p.job, ready ?? (await preparePacket(ctx, p.job, mode, p.standard)), { submit: sending, mode, signIn: !dryRun }));
      ledger.setStatus(p.job.id, result.status, { reason: result.detail, packet_dir: ready?.dir ?? dir });
      bump(result.status);
      log(`  ${result.status}: ${result.detail}`);
      if (["ready", "submitted", "unconfirmed"].includes(result.status)) room--;
      if (sending && result.status === "submitted") await sleep(cfg.quota.minDelaySeconds * 1000);
    } catch (e) {
      if (e instanceof BudgetExceededError) {
        log(`Token budget reached: ${e.message}. Stopping this run.`);
        break;
      }
      if (ledger.must(p.job.id).status === "unconfirmed") {
        log(`  unconfirmed: something went wrong while it was being sent (${errorMessage(e)})`);
        bump("unconfirmed");
        room--;
        continue;
      }
      if (await providerDown(ctx.llm)) throw new Outage(e);
      log(`  failed to prepare: ${errorMessage(e)}`);
      ledger.setStatus(p.job.id, "needs_human", { reason: `preparation error: ${errorMessage(e)}` });
      bump("needs_human");
    }
  }
}

/** Around each application: people to write to, follow-ups that are due, and a summary for you. */
async function writeToPeople(ctx: Ctx, { camp, mode, minFit, tally, rejectIfClosed }: Run): Promise<void> {
  const { cfg, ledger } = ctx;
  const lookup = cfg.sources.lookup;
  const researcher = ctx.researcher ?? (lookup?.type === "command" ? webResearcher(lookup, (p, u) => ledger.recordUsage(p, u)) : undefined);
  const formless: JobRow[] = [];
  const stopped = ledger.byStatus("needs_human").filter((r) => r.reason?.startsWith(HUMAN_CHECK));
  for (const row of [...stopped, ...ledger.screened(minFit).filter((r) => !canSend(ledger.job(r), cfg))]) {
    if (formless.length >= cfg.quota.maxPerRun) break;
    if (row.outreach_at || (row.fit ?? 0) < cfg.outreach.minFit) continue;
    if (!(await rejectIfClosed(ledger.job(row)))) formless.push(row);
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
  const followups = await followUp(ctx);
  if (sent.applied) tally.submitted = (tally.submitted ?? 0) + sent.applied;
  if (sent.notes) tally.emails = sent.notes;
  if (followups) tally.followups = followups;
}

/** Days of applications to keep screened and waiting. Screening stops there, so no tokens go to jobs that would expire unsent. */
const STOCK_DAYS = 3;
/** Model calls screening makes at once. */
const SCREENERS = 3;

/**
 * Screens waiting postings until `short()` says the stock is full or the run's limit is reached.
 * Jobs with a form Resumetron can fill go first, then best keyword match. Returns the error when
 * the model provider has stopped answering.
 */
async function screen(ctx: Ctx, minFit: number, short: () => number, rejectIfClosed: (j: Job) => Promise<string | undefined>, bump: (k: string) => void): Promise<unknown> {
  const { cfg, goal, ledger, log } = ctx;
  const waiting = ledger.byStatus("matched").filter((r) => !r.screened_at).map((row) => ({ row, job: ledger.job(row) }));
  const fillable = waiting.filter((w) => canSend(w.job, cfg));
  const others = waiting.filter((w) => !canSend(w.job, cfg));
  // Without a form, most matches only ever become a suggestion, so they get a small share.
  const reserved = Math.min(others.length, Math.ceil(cfg.matching.maxScreenPerRun / 6));
  const queue = [...fillable.slice(0, cfg.matching.maxScreenPerRun - reserved), ...others.slice(0, reserved)];
  const candidate = docToText(ctx.pool);
  const tracks = ledger.tracks("proposed", "active", "cemented");
  while (queue.length && short() > 0) {
    const round = queue.splice(0, SCREEN_BATCH * SCREENERS);
    const open = (await Promise.all(round.map(async (w) => ((await rejectIfClosed(w.job)) ? null : w)))).filter((w) => w !== null);
    const batches = Array.from({ length: Math.ceil(open.length / SCREEN_BATCH) }, (_, i) => open.slice(i * SCREEN_BATCH, (i + 1) * SCREEN_BATCH));
    const results = await Promise.allSettled(
      batches.map((b) => {
        const items = b.map(({ row, job }) => {
          const known = screenOf(row);
          return { job, notes: [...(known.gates ?? []).map((g) => `hard requirement the seeker hasn't said whether they meet: ${g}`), ...(known.warnings ?? []).map((w) => `warning sign: ${w}`)] };
        });
        return screenJobs(ctx.llm, items, goal, candidate, tracks, cfg.matching.weights);
      }),
    );
    for (const [i, r] of results.entries()) {
      if (r.status === "rejected") continue;
      for (const [k, s] of r.value.entries()) {
        if (!s) continue;
        const { row } = batches[i][k];
        const passed = !s.dealbreaker && s.fit >= minFit;
        ledger.setScreen(row.id, { ...screenOf(row), factors: s.factors, gaps: s.gaps, strengths: s.strengths });
        ledger.setTrack(row.id, tracks.some((t) => t.id === s.track) ? s.track! : originTrack(ledger, row.origin));
        ledger.setStatus(row.id, passed ? "matched" : "rejected", { fit: s.fit, reason: `screened: ${s.reason}`, screened: true });
        ledger.credit(row.origin, passed);
        if (!passed) bump("rejected");
      }
    }
    const failure = results.find((r) => r.status === "rejected")?.reason;
    if (failure instanceof BudgetExceededError) return undefined;
    if (failure) {
      if (await providerDown(ctx.llm)) return failure;
      log(`  screening a batch failed: ${errorMessage(failure)}`);
    }
  }
  return undefined;
}

/**
 * After a model call fails, tells an outage from a problem with one job: a trivial request that
 * also fails means the provider is down, so no job should be judged by that failure.
 */
async function providerDown(llm: Llm): Promise<boolean> {
  try {
    await llm.complete({ purpose: "probe", system: "Reply with the word OK.", messages: [{ role: "user", content: "OK?" }], maxTokens: 16 });
    return false;
  } catch (e) {
    return !(e instanceof BudgetExceededError);
  }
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

/** Builds the resume, cover letter, and notes for one job in its own folder. */
export async function preparePacket(ctx: Ctx, job: Job, mode: Config["mode"], standard?: Standard): Promise<Packet> {
  const { pool, cfg } = ctx;
  const dir = packetDir(ctx.ws.applications, job);
  mkdirSync(dir, { recursive: true });

  const plan = standard ? standard.plan : await tailorPlan(ctx.llm, pool, ctx.goal, job);
  const { doc, issues } = compose(pool, plan);
  const resumePath = resumePathIn(dir, pool.contact.name);
  const rendered = await ctx.browser.renderResume(
    doc,
    resumePath,
    cfg.resume.maxPages,
    cfg.resume.fill ? { pool, reserve: plan.reserve } : undefined,
  );
  const resumeText = docToText(rendered.doc);
  if (rendered.fillRatio < 0.75) {
    ctx.log(`  note: the page is only ${Math.round(rendered.fillRatio * 100)}% full; your pool may be thin for this kind of role`);
  }
  // Read the PDF back the way an ATS does, and see which of the posting's terms made it in.
  const readability = checkReadability(await pdfText(resumePath).catch(() => ""), pool.contact);
  if (!readability.ok) ctx.log(`  resume parsing: ${readability.problems.join("; ")}`);
  const coverage = keywordCoverage(resumeText, docToText(pool), job, ctx.goal.keywords);
  const provenance = bulletProvenance(rendered.doc, pool, issues.map((i) => i.where));

  writeFileSync(join(dir, "job.md"), `# ${job.title}\n\n${job.company} | ${job.location}\n\n${job.url}\n\nApply: ${job.applyUrl}\n\n${job.description}\n`);
  writeFileSync(
    join(dir, "packet.json"),
    JSON.stringify(
      {
        job: { id: job.id, company: job.company, title: job.title, url: job.url, applyUrl: job.applyUrl },
        mode,
        standard: standard?.name,
        plan,
        guard: { revertedBullets: issues, removedCoverSentences: [] },
        provenance,
        readability,
        keywords: coverage,
        postingFlags: job.flags,
        render: {
          fontPt: rendered.fontPt,
          fillRatio: Math.round(rendered.fillRatio * 100) / 100,
          reserveAdded: rendered.added,
          trimmedUnits: rendered.trimmed,
        },
      },
      null,
      2,
    ),
  );
  if (issues.length) ctx.log(`  guard: reverted ${issues.length} bullet rewrite(s)`);
  const packet: Packet = { dir, resumePath, resumeText };
  // Letters are written only for employers who ask; a form that requires one gets it when the form is read.
  return coverRequested(job) ? addCoverLetter(ctx, job, packet, mode) : packet;
}

/** Writes the cover letter into a packet and records its checks in packet.json. */
async function addCoverLetter(ctx: Ctx, job: Job, packet: Packet, mode: Config["mode"]): Promise<Packet> {
  const { pool, cfg } = ctx;
  let removed: string[] = [];
  let coverCheck: { hooks: string[]; problems: string[] } | undefined;
  const coverMode = mode === "efficiency" ? cfg.coverLetter.efficiency : cfg.coverLetter.tailored;
  let paragraphs: string[] | undefined;
  if (coverMode === "generated") {
    const letter = await writeCoverLetter(ctx.llm, pool, ctx.goal, job, packet.resumeText, { review: cfg.coverLetter.review });
    paragraphs = letter.paragraphs;
    removed = letter.removed;
    coverCheck = { hooks: letter.hooks, problems: letter.problems };
    if (letter.problems.length) ctx.log(`  cover letter still generic after revision: ${letter.problems.join("; ")}`);
  } else if (coverMode === "template" && existsSync(ctx.ws.coverTemplate)) {
    paragraphs = templateCoverLetter(readFileSync(ctx.ws.coverTemplate, "utf8"), job, pool);
  }
  if (!paragraphs) return packet;
  const coverPath = join(packet.dir, `${safeFileName(pool.contact.name)}_Cover_Letter.pdf`);
  await ctx.browser.renderCover(pool.contact, paragraphs, coverPath);
  const meta = join(packet.dir, "packet.json");
  if (existsSync(meta)) {
    const data = JSON.parse(readFileSync(meta, "utf8"));
    data.guard = { ...data.guard, removedCoverSentences: removed };
    data.cover = coverCheck;
    writeFileSync(meta, JSON.stringify(data, null, 2));
  }
  if (removed.length) ctx.log(`  guard: removed ${removed.length} cover sentence(s)`);
  return { ...packet, coverPath, coverText: `${paragraphs.join("\n\n")}\n\nSincerely,\n${pool.contact.name}` };
}

/**
 * Where each bullet's wording came from: "yours" (your pool's exact text), "reworded" (changed by
 * the tailor and passed every guard check), or "reverted" (the tailor's change failed a check,
 * so your wording was used).
 */
function bulletProvenance(doc: ResumeDoc, pool: Pool, reverted: string[]): { id: string; label: "yours" | "reworded" | "reverted"; text: string }[] {
  const original = new Map([...bullets(pool)].map(({ bullet: b }) => [b.id, b.text]));
  return [...bullets(doc)].map(({ bullet: b }) => ({
    id: b.id,
    label: reverted.includes(b.id) ? "reverted" : b.text === original.get(b.id) ? "yours" : "reworded",
    text: b.text,
  }));
}

const applicant = (ctx: Pick<Ctx, "pool" | "bank" | "goal">): Applicant => ({ pool: ctx.pool, bank: ctx.bank, goal: ctx.goal });

/** What an earlier pass decided. It still counts while nothing you've said has changed; your answers to this one form always do. */
function knownAnswers(ctx: Ctx, dir: string) {
  const file = readFields(dir);
  const current = file?.key === applicantKey(applicant(ctx));
  return (file?.fields ?? []).filter((f) => (f.status === "fill" && f.source === "saved") || (current && f.status !== "needs_human"));
}

/** What resolving a form's fields needs. Written answers are drafted in tailored mode, or when efficiency mode allows them. */
function resolveInputs(ctx: Ctx, job: Job, packet: Packet, mode: Config["mode"]): ResolveInputs {
  return {
    applicant: applicant(ctx), job, resumePath: packet.resumePath, coverPath: packet.coverPath, coverText: packet.coverText,
    resumeText: packet.resumeText, known: knownAnswers(ctx, packet.dir), llm: ctx.llm,
    write: mode === "tailored" || ctx.cfg.efficiency.answerQuestionsWithLlm ? "now" : "never",
  };
}

const needsHuman = (r: Resolution): r is Resolution & { status: "needs_human" } => r.status === "needs_human";

const needYou = (unresolved: { field: { label: string }; reason: string }[], failed: string[]) => {
  const list = [...unresolved.map((r) => `${r.field.label} (${r.reason})`), ...failed.map((l) => `${l} (could not be filled)`)];
  return `${list.length} field(s) need you: ${list.join("; ")}`;
};

const screenshotForm = (page: Page, packet: Packet) => page.screenshot({ path: join(packet.dir, "form-filled.png"), fullPage: true }).catch(() => {});

interface FormResult {
  status: "ready" | "needs_human" | "submitted" | "unconfirmed" | "failed" | "rejected";
  detail: string;
}

/**
 * Applies by email when the posting asks for it: the address must come from the posting itself.
 * Drafted first (email.txt in the packet); sent only when submitting is allowed.
 */
async function emailApplication(ctx: Ctx, job: Job, packet: Packet, submit: boolean): Promise<FormResult> {
  const msg = applicationEmail(job, ctx.pool.contact.name, packet.coverText, packet.resumePath, packet.coverPath);
  writeFileSync(join(packet.dir, "email.txt"), `To: ${msg.to}\nSubject: ${msg.subject}\nAttachments: ${msg.attachments.map((a) => a.split(/[\\/]/).pop()).join(", ")}\n\n${msg.text}\n`);
  ctx.ledger.setChannel(job.id, "email");
  if (hasSendInstructions(job)) {
    return { status: "needs_human", detail: `the posting has its own instructions for email applications; check the draft in ${join(packet.dir, "email.txt")}` };
  }
  if (!submit) return { status: "ready", detail: `email application drafted to ${msg.to}` };
  if (!ctx.mailbox) return { status: "needs_human", detail: "email is not configured; the draft is in email.txt" };
  if (unfinished(msg.text, [job.title, job.company])) return { status: "needs_human", detail: `the email has unfinished text; check the draft in ${join(packet.dir, "email.txt")}` };
  ctx.ledger.sending(job.id, packet.dir);
  const id = await sendToEmployer(ctx.mailbox, msg, job);
  ctx.ledger.setChannel(job.id, "email", id);
  return { status: "submitted", detail: `emailed to ${msg.to}` };
}

/** Opens a hosted form and reads its fields; null when the page has no application form. */
async function openForm(ctx: Ctx, page: Page, job: Job) {
  await page.goto(job.applyUrl, { waitUntil: "domcontentloaded", timeout: ctx.cfg.browser.navigationTimeoutMs });
  await page.waitForSelector("input, textarea, select", { timeout: 20_000 }).catch(() => {});
  await page.waitForTimeout(1000);
  const fields = await extractFields(page);
  return fields.length >= 2 && fields.some((f) => /e-?mail|name/i.test(f.label)) ? fields : null;
}

/** Reads a form with nothing prepared yet. Returns what stops it, or undefined when it can be completed. */
async function checkForm(ctx: Ctx, job: Job, dir: string, mode: Config["mode"]): Promise<FormResult | undefined> {
  if (isWorkdayUrl(job.applyUrl) || !job.autoApplicable) return undefined;
  const page = await ctx.browser.newPage();
  try {
    const fields = await openForm(ctx, page, job);
    if (!fields) return { status: "needs_human", detail: `no application form recognized at ${job.applyUrl}` };
    const pitch = notAJob(`${await page.locator("body").innerText().catch(() => "")}\n${fields.map((f) => f.label).join("\n")}`);
    if (pitch) return { status: "rejected", detail: `the form shows this isn't a job: ${pitch}` };
    mkdirSync(dir, { recursive: true });
    const later = resumePathIn(dir, ctx.pool.contact.name);
    const packet: Packet = { dir, resumePath: later, resumeText: "", coverPath: later, coverText: "-" };
    const resolutions = await resolveFields(fields, { ...resolveInputs(ctx, job, packet, mode), write: mode === "tailored" || ctx.cfg.efficiency.answerQuestionsWithLlm ? "later" : "never" });
    const unresolved = resolutions.filter(needsHuman);
    writeFields(ctx, { ...packet, coverText: undefined }, resolutions);
    if (!unresolved.length) return undefined;
    return { status: "needs_human", detail: needYou(unresolved, []) };
  } finally {
    await page.close().catch(() => {});
  }
}

/** Opens the application form, fills it, and submits only when told to. */
export async function processForm(
  ctx: Ctx,
  job: Job,
  packet: Packet,
  opts: { submit: boolean; mode: Config["mode"]; headless?: boolean; keepOpen?: boolean; createAccount?: boolean; signIn?: boolean },
): Promise<FormResult> {
  // A handoff fills what it can on any site, since you finish and submit it yourself.
  const assisted = opts.keepOpen && opts.headless === false && !opts.submit;
  if (isWorkdayUrl(job.applyUrl)) {
    const page = await ctx.browser.newPage(opts.headless);
    try {
      await page.goto(job.applyUrl.replace(/\/apply\/?$/, ""), { waitUntil: "domcontentloaded", timeout: ctx.cfg.browser.navigationTimeoutMs });
      return await processWorkday(ctx, page, job, packet, opts.submit ? "submit" : assisted ? "walk" : "check", opts.mode, { create: Boolean(opts.createAccount), signIn: opts.signIn !== false });
    } finally {
      if (!opts.keepOpen) await page.close().catch(() => {});
    }
  }
  if (!job.autoApplicable && !assisted) {
    if (ctx.cfg.email?.send && applyByEmailAddress(job)) return emailApplication(ctx, job, packet, opts.submit);
    return { status: "needs_human", detail: `finish on ${new URL(job.applyUrl).host} (resumetron apply ${job.id.slice(0, 8)} --handoff fills what it can); your documents are in ${packet.dir}` };
  }
  const page = await ctx.browser.newPage(opts.headless);
  try {
    const fields = await openForm(ctx, page, job);
    if (!fields) {
      return { status: "needs_human", detail: `no application form recognized at ${job.applyUrl}; documents in ${packet.dir}` };
    }
    if (!packet.coverPath && fields.some((f) => f.required && isCoverField(f))) packet = await addCoverLetter(ctx, job, packet, opts.mode);
    const resolutions = await resolveFields(fields, resolveInputs(ctx, job, packet, opts.mode));
    writeFields(ctx, packet, resolutions);
    const unresolved = resolutions.filter(needsHuman);
    const failed = await fillForm(page, resolutions);
    if (isBreezyUrl(job.applyUrl)) {
      // Breezy turns the uploaded resume into guessed history entries: wait for it, delete them,
      // and put back anything its parser wrote over.
      const parse = await clearBreezyParse(page);
      if (!parse.uploaded) {
        await screenshotForm(page, packet);
        return { status: "needs_human", detail: `the resume upload didn't finish on Breezy; documents in ${packet.dir}` };
      }
      failed.push(...(await fillForm(page, resolutions.filter((r) => r.field.kind !== "file"))));
    }
    await screenshotForm(page, packet);

    if (unresolved.length || failed.length) return { status: "needs_human", detail: needYou(unresolved, failed) };
    if (!opts.submit) return { status: "ready", detail: `form pre-filled; ${resolutions.filter((r) => r.status === "fill" && r.source === "llm").length} model-written answer(s) to review` };

    ctx.ledger.sending(job.id, packet.dir);
    const sent = await submitForm(page);
    await keepProof(page, packet, sent);
    if (sent.outcome === "blocked") return { status: "needs_human", detail: sent.detail };
    return { status: sent.outcome, detail: sent.detail };
  } finally {
    if (!opts.keepOpen) await page.close().catch(() => {});
  }
}

/**
 * A Workday application. "check" (a review-mode run) gets to the first page and resolves its
 * fields without saving anything; "walk" (a handoff) fills and saves each page up to Review and
 * leaves it to you; "submit" walks, checks the Review page says back what you answered, and
 * submits. Any question it can't answer stops it on that page.
 */
async function processWorkday(ctx: Ctx, page: Page, job: Job, packet: Packet, how: "check" | "walk" | "submit", mode: Config["mode"], access: { create: boolean; signIn: boolean }): Promise<FormResult> {
  const w = ctx.cfg.workday;
  const password = process.env[w.passwordEnv];
  const email = w.email ?? ctx.pool.contact.email;
  const account = access.signIn && password && email ? { email, password } : undefined;
  const handoff = ` (\`resumetron apply ${job.id.slice(0, 8)} --handoff\` to do it in a browser)`;
  const entry = await enterWorkday(page, {
    account,
    allowCreate: access.create || w.createAccounts,
    awaitLink: ctx.mailbox ? workdayLinkReader(ctx.mailbox, w.verifyWaitSeconds) : undefined,
    onCreated: (tenant) => ctx.ledger.note("workday", `created a Workday account on ${tenant} for ${account?.email}`),
  });
  const say = (s: string) => (password ? redact(s, password) : s);
  if (entry.reached === "closed") return { status: "failed", detail: `closed: ${entry.detail}` };
  if (entry.reached === "gate" && !access.signIn && password) return { status: "ready", detail: "the resume is ready; a dry run doesn't sign in to Workday, so the form is read when you apply" };
  if (entry.reached !== "form") {
    await page.screenshot({ path: join(packet.dir, "workday-entry.png") }).catch(() => {});
    return { status: "needs_human", detail: say(entry.detail) + handoff };
  }
  ctx.log(`  workday: ${say(entry.detail)}`);

  const all: Resolution[] = [];
  const answered: { label: string; value: string }[] = [];
  let resumeAttached = false;
  let last = "";
  let stalls = 0;
  let pages = 0;
  for (let i = 0; i < 12; i++) {
    await recover(page);
    await page.waitForTimeout(1500);
    const name = await stepName(page);
    if (name && name === last) {
      if (++stalls >= 3) {
        const missing = requiredErrors(await page.locator("body").innerText().catch(() => ""));
        writeFields(ctx, packet, all);
        return { status: "needs_human", detail: `Workday's "${name}" page won't save${missing.length ? `: it still wants ${missing.join("; ")}` : ""}${handoff}` };
      }
    } else {
      last = name;
      stalls = 0;
      pages++;
    }
    if (/\breview\b/i.test(name)) break;
    if (how !== "check" && !resumeAttached && (await page.locator(SEL.resumeInput).count())) resumeAttached = await attachResume(page, packet.resumePath);
    const fields = (await extractFields(page)).filter((f) => f.kind !== "file");
    const resolutions = await resolveFields(fields, resolveInputs(ctx, job, packet, mode));
    all.push(...resolutions.filter((r) => !all.some((a) => a.field.label === r.field.label)));
    const unresolved = resolutions.filter(needsHuman);
    if (how === "check") {
      writeFields(ctx, packet, all);
      if (unresolved.length) return { status: "needs_human", detail: `Workday page "${name}": ${unresolved.map((r) => `${r.field.label} (${r.reason})`).join("; ")}` };
      return { status: "ready", detail: `Workday: ${say(entry.detail)}; page 1 ("${name}") is answerable. \`apply\` fills every page and stops at Review if anything's missing` };
    }
    const failed = await fillForm(page, resolutions);
    for (const r of resolutions) if (r.status === "fill") answered.push({ label: r.field.label, value: Array.isArray(r.value) ? r.value.join(", ") : String(r.value) });
    if (unresolved.length || failed.length) {
      writeFields(ctx, packet, all);
      await screenshotForm(page, packet);
      return { status: "needs_human", detail: `Workday page "${name}": ${needYou(unresolved, failed)}` };
    }
    if (!(await advance(page))) {
      if (await page.locator(SEL.next.join(",")).filter({ hasText: /submit/i }).count()) break; // on Review
      writeFields(ctx, packet, all);
      return { status: "needs_human", detail: `couldn't move past Workday's "${name}" page${handoff}` };
    }
  }
  writeFields(ctx, packet, all);
  await screenshotForm(page, packet);
  if (!resumeAttached) return { status: "needs_human", detail: `walked ${pages} Workday pages, but the resume upload didn't take${handoff}` };
  const review = await page.locator("body").innerText().catch(() => "");
  const omitted = reviewOmissions(review, answered);
  if (omitted.length) {
    return { status: "needs_human", detail: `Workday's Review page doesn't show what was answered for: ${omitted.map((o) => `${o.label} ("${o.value}")`).join("; ")}; check it before submitting${handoff}` };
  }
  if (how === "walk") return { status: "ready", detail: `filled ${pages} Workday pages; it's at Review for you to submit` };

  const before = page.url();
  ctx.ledger.sending(job.id, packet.dir);
  if (!(await pressSubmit(page))) return { status: "needs_human", detail: `reached Review but found no Submit button${handoff}` };
  const sent = await readOutcome(page, before);
  await keepProof(page, packet, sent);
  if (sent.outcome === "blocked") return { status: "needs_human", detail: `${sent.detail}${handoff}` };
  return { status: sent.outcome, detail: sent.detail };
}

/** Polls the inbox for Workday's verification email; returns its link, or null when time's up. */
function workdayLinkReader(mailbox: Mailbox, waitSeconds: number) {
  return async (since: Date): Promise<string | null> => {
    const until = Date.now() + waitSeconds * 1000;
    let after = 0;
    while (Date.now() < until) {
      await sleep(10_000);
      const heads = await mailbox.fetchHeaders(after, new Date(since.getTime() - 86_400_000), 5000).catch(() => []);
      if (heads.length) after = Math.max(after, ...heads.map((h) => h.uid));
      const fresh = heads.filter((h) => new Date(h.date).getTime() >= since.getTime() - 120_000 && (/workday/i.test(h.from) || /verif|activat|confirm/i.test(h.subject)));
      if (!fresh.length) continue;
      const bodies = await mailbox.fetchText(fresh.map((h) => h.uid)).catch(() => new Map<number, string>());
      for (const h of fresh.reverse()) {
        const link = verificationLinkIn(bodies.get(h.uid) ?? "");
        if (link) return link;
      }
    }
    return null;
  };
}

/** What the site said after submit, kept with the packet as proof. */
async function keepProof(page: Page, packet: Packet, sent: { outcome: string; detail: string }) {
  await page.screenshot({ path: join(packet.dir, "after-submit.png"), fullPage: true }).catch(() => {});
  const proof = await page.locator("body").innerText().catch(() => "");
  writeFileSync(join(packet.dir, "after-submit.txt"), `${new Date().toISOString()}\n${page.url()}\n${sent.outcome}: ${sent.detail}\n\n${proof.slice(0, 20_000)}`);
}

function writeFields(ctx: Ctx, packet: Packet, resolutions: Resolution[]): void {
  writeFieldsFile(packet.dir, {
    resumeText: packet.resumeText,
    coverText: packet.coverText,
    key: applicantKey(applicant(ctx)),
    fields: resolutions.map((r) => {
      const base = { label: r.field.label, kind: r.field.kind, required: r.field.required, options: r.field.options.length ? r.field.options : undefined };
      return r.status === "fill" ? { ...base, status: r.status, source: r.source, value: r.value, because: r.because } : { ...base, status: r.status, reason: r.reason };
    }),
  });
}

/** Tailors a plan for a role family instead of a single posting, for efficiency mode. */
export async function buildStandardPlan(ctx: Ctx, targets: string[], keywords: string[]): Promise<TailorPlan> {
  const description = `A representative posting for: ${targets.join("; ")}.\nKey requirements: ${keywords.join(", ") || "as typical for these roles"}.\n${ctx.goal.summary}`;
  return TailorPlan.parse(await tailorPlan(ctx.llm, ctx.pool, ctx.goal, { title: targets[0], description }));
}
