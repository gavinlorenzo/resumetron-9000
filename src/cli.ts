#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { isPaylocityUrl } from "./forms/paylocity.ts";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { Command, Option } from "commander";
import { DESIGNS } from "./resume/template.ts";
import { BrowserHost } from "./browser.ts";
import { type ExclusionKind, Ledger, type JobRow, type Outcome, SENT, SEVERAL, screenOf, employerForm, namesEmployer } from "./ledger.ts";
import { quantities } from "./guard.ts";
import { importConnections, networkCompanies } from "./network.ts";
import { draftFollowup, draftStories, draftThanks, dueFollowups, followupsFor, prepPack } from "./aftercare.ts";
import { buildReport, formatRates } from "./report.ts";
import { SOURCES } from "./benchmarks.ts";
import { syncInbox } from "./inbox.ts";
import { liveMailbox } from "./mailbox.ts";
import { formsRead, leastFit, matchesWaiting, resting, workdayAnswered } from "./sendable.ts";
import { passOn, sendFollowup, threadsOf } from "./outreach.ts";
import { type Packet, packetIn } from "./packets.ts";
import { printApplication, printQueue, queueData } from "./views.ts";
import { answerQuestion, askAhead, changedSince, openQuestions, releaseAnswered } from "./questions.ts";
import { allocate, latestMemo, maybeReview, trackStats } from "./strategy.ts";
import { WORKER, supervise } from "./supervise.ts";
import { acquireRunLock, dirSize, formatBytes, prune } from "./retention.ts";
import { checkEmployer, employerDoubt, trustEmployer, warnOfDoubt } from "./employer.ts";
import { createLlm, meter } from "./llm/index.ts";
import { importPool, interview, readSource } from "./onboard.ts";
import { FIRST_STEP, applicant, processForm } from "./apply.ts";
import type { Config } from "./config.ts";
import type { Ctx } from "./context.ts";
import { run } from "./pipeline.ts";
import { buildStandardPlan, lookOf, preparePacket } from "./prepare.ts";
import { compose, docToText, identityPlan } from "./resume/compose.ts";
import { checkSchedule, describeSchedule, installSchedule, removeSchedule } from "./schedule.ts";
import type { Job } from "./schema.ts";
import { ATS_NAMES, type Ats, FILLABLE, boardFromUrl, checkBoard, searchSources, readPosting } from "./sources.ts";
import { addSearch, keepAlerts } from "./campaign.ts";
import { checkLiveness } from "./liveness.ts";
import { cleanPosting } from "./posting.ts";
import { errorMessage, escapeRegex, safeFileName, shortHash } from "./util.ts";
import {
  type Workspace, findProvider, initWorkspace, loadAnswers, loadConfig, loadGoal, loadPool, loadStandards, loadStories, workspaceAt, writeYaml,
} from "./workspace.ts";
import { Goal, bullets } from "./schema.ts";
import { nameParts } from "./forms/background.ts";
import { emptyPlaces } from "./directory.ts";
import { tooVague, wholeState } from "./places.ts";

const log = (s: string) => console.log(s);
const program = new Command()
  .name("resumetron")
  .version(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version)
  .description("The Resumetron 9000. If employers are screening with AI, I'm submitting with AI.")
  .option("--home <dir>", "workspace folder (default ~/.resumetron or $RESUMETRON_HOME)");

const ws = (): Workspace => workspaceAt(program.opts().home);

const BEFORE_SETUP = new Set(["init", "skill", "import", "doctor"]);
/** `setx` saves a password for new windows only. On Windows it can be read from where it was saved, so nobody has to restart anything. */
function readSavedPasswords(w: Workspace): void {
  if (process.platform !== "win32" || !existsSync(w.config)) return;
  const { email, workday } = loadConfig(w);
  for (const name of [email && !email.oauth ? email.passwordEnv : undefined, workday.createAccounts ? workday.passwordEnv : undefined]) {
    if (!name || process.env[name]) continue;
    const saved = spawnSync("reg", ["query", "HKCU\\Environment", "/v", name], { encoding: "utf8", windowsHide: true }).stdout?.match(/REG_(?:EXPAND_)?SZ\s+(.+)/)?.[1].trim();
    if (saved) process.env[name] = saved;
  }
}

program.hook("preAction", (_, command) => {
  const name = command.parent === program ? command.name() : command.parent!.name();
  if (!BEFORE_SETUP.has(name) && !existsSync(ws().config)) throw new Error(`there is no job search in ${ws().root} yet. Start with: resumetron init <your resume>`);
  try {
    readSavedPasswords(ws());
  } catch {} // a mistake in config.yaml is reported by the command itself
});

const meterFor = (cfg: Config, ledger: Ledger) => meter(cfg.quota.maxTokensPerRun, (p, u) => ledger.recordUsage(p, u));

function llmFor(w: Workspace, ledger: Ledger) {
  const cfg = loadConfig(w);
  return meterFor(cfg, ledger)(createLlm(cfg.provider));
}

/** Opens the ledger for one command and closes it afterwards. */
async function withLedger<T>(fn: (ledger: Ledger) => T | Promise<T>, w = ws()): Promise<T> {
  const ledger = new Ledger(w.ledger);
  try {
    return await fn(ledger);
  } finally {
    ledger.close();
  }
}

/** Says so when the last scheduled run didn't finish. */
function warnOfFailure(ledger: Ledger): void {
  const failure = ledger.meta("lastFailure");
  if (failure) log(`FIX  the last run didn't finish. ${failure}\n`);
}

/** Runs a command that opens forms while no scheduled run can touch the same applications. */
async function alone<T>(fn: () => Promise<T>): Promise<T> {
  const release = acquireRunLock(ws().root);
  try {
    return await fn();
  } finally {
    release();
  }
}

/** Loads everything a pipeline command needs and tears it down afterwards. */
async function withCtx<T>(fn: (ctx: Ctx) => Promise<T>, opts: { needGoal?: boolean } = {}): Promise<T> {
  const w = ws();
  const cfg = loadConfig(w);
  const ledger = new Ledger(w.ledger);
  const browser = new BrowserHost({ headless: cfg.browser.headless, channel: cfg.browser.channel, design: cfg.resume.design });
  const metered = meterFor(cfg, ledger);
  try {
    const ctx: Ctx = {
      ws: w,
      cfg,
      pool: loadPool(w),
      goal: opts.needGoal === false && !existsSync(w.goal) ? Goal.parse({}) : loadGoal(w),
      bank: loadAnswers(w),
      standards: loadStandards(w),
      ledger,
      llm: metered(createLlm(cfg.provider)),
      meter: metered,
      browser,
      log,
    };
    if (cfg.email) {
      try {
        ctx.mailbox = liveMailbox(cfg.email, w.root);
      } catch (e) {
        log(`email disabled: ${errorMessage(e)}`);
      }
    }
    return await fn(ctx);
  } finally {
    await browser.close();
    ledger.close();
  }
}

/** Turns documents into the CV pool, or adds them to the one that is there. */
async function importFiles(w: Workspace, files: string[], replace = false): Promise<void> {
  await withLedger(async (ledger) => {
    const sources = [];
    for (const f of files) if (!existsSync(f)) throw new Error(`I can't find ${f}. Check the name and the folder it's in.`);
    for (const f of files) sources.push({ name: basename(f), text: await readSource(f) });
    const existing = !replace && existsSync(w.pool) ? loadPool(w) : undefined;
    log(`Reading ${files.length} document(s)${existing ? " into your existing pool" : ""}. This takes a minute or two...`);
    const { pool, dropped, doubtful } = await importPool(llmFor(w, ledger), sources, existing);
    if (existsSync(w.pool)) copyFileSync(w.pool, `${w.pool}.bak`);
    writeYaml(w.pool, pool);
    log(`Wrote ${w.pool}: ${pool.sections.length} sections, ${[...bullets(pool)].length} bullets, ${pool.facts.length} facts.`);
    for (const d of dropped) log(`  dropped (unverifiable): ${d}`);
    for (const d of doubtful) log(`  check this, it isn't worded that way in your documents: ${d}`);
    log("Read it over: resumes are written only from what it says.");
  }, w);
}

/** The conversation that writes goal.yaml and the standing answers. */
async function runInterview(w: Workspace): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    await withLedger(async (ledger) => {
      const pool = existsSync(w.pool) ? loadPool(w) : undefined;
      const { goal, answers } = await interview(llmFor(w, ledger), pool, rl, log);
      if (existsSync(w.goal)) copyFileSync(w.goal, `${w.goal}.bak`);
      writeYaml(w.goal, goal);
      const bank = loadAnswers(w);
      const known = new Set(bank.answers.map((a) => a.match));
      const fresh = answers.filter((a) => !known.has(a.match));
      if (fresh.length) writeYaml(w.answers, { answers: [...bank.answers, ...fresh] });
      log(`\nSaved ${w.goal}${fresh.length ? ` and ${fresh.length} standing answer(s) in ${w.answers}` : ""}.`);
    }, w);
  } finally {
    rl.close();
  }
}

program
  .command("init").helpGroup("Getting started:")
  .argument("[files...]", "your resume, and anything else about your work (.pdf, .docx, .md, .txt)")
  .description("set up: finds your AI provider, reads your resume, and asks what you're looking for")
  .action(async (files: string[]) => {
    const w = ws();
    const provider = findProvider();
    initWorkspace(w, provider);
    log(`Your job search lives in ${w.root}`);
    log(provider ? `Found ${provider.name}. ${w.config} says which AI is used.` : `No AI provider found. Install Claude Code or set ANTHROPIC_API_KEY or OPENAI_API_KEY, then run this again. Any other provider goes in ${w.config}.`);
    if (!provider) {
      process.exitCode = 1;
      return;
    }
    if (files.length) await importFiles(w, files);
    if (!existsSync(w.pool)) return log("\nNext: resumetron init <your resume>");
    if (!existsSync(w.goal) && process.stdin.isTTY) await runInterview(w);
    log(existsSync(w.goal) ? "\nNext: resumetron run" : "\nNext: resumetron interview");
  });

program
  .command("skill").helpGroup("Getting started:")
  .description("add the resumetron skill to Claude Code, and to Codex if you use it, or update it")
  .action(() => {
    const from = fileURLToPath(new URL("../.claude/skills/resumetron", import.meta.url));
    for (const [app, dir] of [["Claude Code", ".claude"], ["Codex", ".codex"]]) {
      if (app !== "Claude Code" && !existsSync(join(homedir(), dir))) continue;
      const to = join(homedir(), dir, "skills", "resumetron");
      // A folder linked to this copy is up to date already.
      if (!existsSync(to) || realpathSync(to) !== realpathSync(from)) cpSync(from, to, { recursive: true });
      log(`Added to ${app}. Start it and ${app === "Codex" ? "ask it to use the resumetron skill" : "type /resumetron"}.`);
    }
  });

program
  .command("import").helpGroup("Getting started:")
  .description("add resumes, notes and brag docs (.pdf, .docx, .md, .txt) to your CV pool")
  .argument("<files...>")
  .option("--replace", "rebuild the pool from these files instead of merging into it")
  .action((files: string[], o) => importFiles(ws(), files, o.replace));

program
  .command("interview").helpGroup("Getting started:")
  .description("talk through what you're looking for; writes goal.yaml and standing answers")
  .action(() => runInterview(ws()));

program
  .command("strengthen").helpGroup("Getting started:")
  .description("add real figures to bullets that have none: asks you, never suggests a number")
  .option("-n <count>", "bullets per session", "12")
  .action(async (o) => {
    const w = ws();
    const pool = loadPool(w);
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    let asked = 0;
    let saved = 0;
    try {
      log("For each bullet: what was the scale or the result, in your own words? A count, a size, a before/after, a frequency.");
      log("Only what's true and you'd stand behind in an interview. Enter skips one, q stops.\n");
      for (const { entry: e, role: r, bullet: b } of bullets(pool)) {
        if (b.metric || quantities(b.text).length) continue;
        if (asked++ >= Number(o.n)) break;
        const a = (await rl.question(`${e.org} | ${r.title}\n  - ${b.text}\n> `)).trim();
        if (/^q(uit)?$/i.test(a)) break;
        if (!a) continue;
        b.metric = a;
        saved++;
      }
      if (saved) {
        copyFileSync(w.pool, `${w.pool}.bak`);
        writeYaml(w.pool, pool);
      }
      log(`\nSaved ${saved} figure(s) to ${w.pool}. Tailoring can now use them, and the fabrication guard accepts them as yours.`);
    } finally {
      rl.close();
    }
  });

program
  .command("render").helpGroup("Looking inside:")
  .description("render your whole pool as a PDF, to see how a design looks (no AI)")
  .option("-o, --out <file>", "output PDF", "resume.pdf")
  .addOption(new Option("--design <name>", "the design (default: resume.design in config.yaml)").choices(DESIGNS))
  .option("--pages <n>", "page limit", "2")
  .action(async (o) => {
    const w = ws();
    const pool = loadPool(w);
    const browser = new BrowserHost({ headless: true, design: o.design ?? loadConfig(w).resume.design });
    try {
      const { doc } = compose(pool, identityPlan(pool));
      const r = await browser.renderResume(doc, resolve(o.out), Number(o.pages));
      log(`Wrote ${resolve(o.out)} at ${r.fontPt}pt${r.trimmed ? `, trimmed ${r.trimmed} line(s) to fit` : ""}.`);
    } finally {
      await browser.close();
    }
  });

program
  .command("preview").helpGroup("Getting started:")
  .description("write a resume for one posting (a link or a text file), and a cover letter if it asks for one, without applying")
  .argument("<posting>", "job posting URL or a .txt/.md file with its text")
  .option("--title <title>", "job title, when the page doesn't say")
  .option("--company <company>", "company name, when the page doesn't say")
  .action(async (posting: string, o) =>
    withCtx(async (ctx) => {
      const read = /^https?:\/\//.test(posting) ? await readPosting(posting) : { description: readFileSync(posting, "utf8") };
      const clean = cleanPosting(read.description);
      if (clean.flags.length) log(`Posting flags: ${clean.flags.join("; ")}`);
      const job: Job = {
        id: `preview-${shortHash(posting)}`, source: "preview", company: o.company ?? read.company ?? "the company", title: o.title ?? read.title ?? "the role", location: "", remote: false,
        url: posting, applyUrl: posting, description: clean.text, autoApplicable: false, flags: clean.flags,
      };
      log(`${job.company} | ${job.title}`);
      const packet = await preparePacket(ctx, job, "tailored");
      if (packet.unanswered) log(`The posting tells applicants to write about this in the letter, and nothing you've said answers it, so the letter leaves it out: ${packet.unanswered}`);
      log(`Wrote ${packet.dir}`);
    }, { needGoal: false }),
  );

const standard = program.command("standard").helpGroup("Looking inside:").description("reusable resumes for efficiency mode");
standard
  .command("build")
  .description("build a standard resume for a family of roles (one model call, reused for every match)")
  .argument("<name>")
  .requiredOption("--targets <roles>", "comma-separated role titles this resume serves")
  .option("--keywords <terms>", "comma-separated terms postings for these roles mention")
  .action(async (name: string, o) =>
    withCtx(async (ctx) => {
      const targets = o.targets.split(",").map((s: string) => s.trim()).filter(Boolean);
      const keywords = (o.keywords ?? ctx.goal.keywords.join(",")).split(",").map((s: string) => s.trim()).filter(Boolean);
      const plan = await buildStandardPlan(ctx, targets, keywords);
      mkdirSync(ctx.ws.standards, { recursive: true });
      const file = join(ctx.ws.standards, `${safeFileName(name)}.yaml`);
      writeYaml(file, { name, targets, keywords, plan });
      const { doc, issues } = compose(ctx.pool, plan);
      const pdf = join(ctx.ws.standards, `${safeFileName(name)}.pdf`);
      await ctx.browser.renderResume(doc, pdf, ctx.cfg.resume.maxPages, ctx.cfg.resume.fill ? { pool: ctx.pool, reserve: plan.reserve } : undefined);
      log(`Saved ${file}\nPreview: ${pdf}${issues.length ? `\n${issues.length} reworded bullet(s) reverted by the guard.` : ""}`);
    }),
  );
standard
  .command("list")
  .action(() => {
    for (const s of loadStandards(ws())) log(`${s.name}: ${s.targets.join(", ")}`);
  });

program
  .command("boards").helpGroup("Steering the search:")
  .description("check company job-board tokens from goal.yaml, or add one to the campaign")
  .option("--add <board>", "add a board: a careers-page URL, or ats:token (e.g. greenhouse:acme, workday:nvidia/wd5/NVIDIAExternalCareerSite)")
  .option("--name <company>", "company name for the board you're adding")
  .action(async (o) => {
    if (o.add) {
      const spec = String(o.add);
      const fromUrl = /^https?:\/\//.test(spec) ? boardFromUrl(spec) : null;
      const [ats, ...rest] = spec.split(":");
      const board = fromUrl ?? (ATS_NAMES.includes(ats as Ats) && rest.length ? { ats: ats as Ats, token: rest.join(":") } : null);
      if (!board) throw new Error(`use a careers-page URL or ats:token, where ats is one of ${ATS_NAMES.join(", ")}`);
      const n = await checkBoard(board.ats, board.token);
      if (!n) throw new Error(`${board.ats}:${board.token} lists no open roles; check the token`);
      await withLedger((ledger) => ledger.addBoard(board.ats, board.token, o.name ?? board.token.split("/")[0], "user"));
      return log(`Added ${board.ats}:${board.token} (${n} open roles)${FILLABLE.includes(board.ats) ? "" : ". Its forms aren't filled automatically: packets are prepared and `apply --handoff` fills what it can for you to finish"}.`);
    }
    for (const c of loadGoal(ws()).companies) {
      try {
        log(`ok   ${c.ats}:${c.token} (${await checkBoard(c.ats, c.token)} roles)`);
      } catch (e) {
        log(`FAIL ${c.ats}:${c.token} ${errorMessage(e)}`);
      }
    }
  });

program
  .command("run").helpGroup("Every day:")
  .description("one pass: find jobs, screen, prepare packets, and submit (in auto mode) within quota")
  .option("--dry-run", "prepare and pre-fill, but never submit")
  .option("--mode <mode>", "tailored | efficiency (overrides config)")
  .action(async (o) => {
    const w = ws();
    // Each run logs to one file per day; old ones are pruned.
    mkdirSync(join(w.root, "logs"), { recursive: true });
    const logFile = join(w.root, "logs", `run-${new Date().toISOString().slice(0, 10)}.log`);
    const record = (s: string) => appendFileSync(logFile, `${new Date().toISOString().slice(11, 19)} ${s}\n`);
    const runLog = (s: string) => {
      console.log(s);
      record(s);
    };
    if (!process.env[WORKER]) {
      let last = "";
      process.exitCode = await supervise(w.root, [...process.execArgv, ...process.argv.slice(1)], (s) => runLog((last = s)));
      if (/second time/.test(last)) await withLedger((ledger) => ledger.setMeta("lastFailure", `${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC: ${last}`), w);
      return;
    }
    const release = acquireRunLock(w.root);
    // Node leaves without a word when it is waiting for something that can no longer happen.
    let ended = false;
    process.once("exit", () => {
      if (!ended) runLog("This run ended before it was finished. The next one carries on from here.");
    });
    try {
      await withCtx(async (ctx) => {
        ctx.log = runLog;
        try {
          const tally = await run(ctx, { dryRun: o.dryRun, mode: o.mode });
          runLog(`\nDone. ${Object.entries(tally).map(([k, v]) => `${k}: ${v}`).join(", ") || "nothing to do"}.`);
          if (ctx.ledger.byStatus("ready", "needs_human").length) runLog("Some applications need something from you: resumetron queue");
        } finally {
          const p = prune(ctx.ws, ctx.ledger, ctx.cfg.retention);
          const cleaned = Object.entries(p).filter(([, v]) => v > 0);
          if (cleaned.length) runLog(`Cleanup: ${cleaned.map(([k, v]) => `${k} ${v}`).join(", ")}`);
        }
      });
    } catch (e) {
      // Nobody watches a scheduled run, so the next command they use says what went wrong. A mistake in one of their files counts too.
      record(`This run stopped: ${e instanceof Error ? e.stack : e}`);
      await withLedger((ledger) => ledger.setMeta("lastFailure", `${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC: ${errorMessage(e)}`), w);
      throw e;
    } finally {
      ended = true;
      release();
      // A connection left open by a site keeps Node running, and the schedule starts nothing while the last run is still there.
      setTimeout(() => process.exit(), 10_000).unref();
    }
  });

program
  .command("searches").helpGroup("Steering the search:")
  .description("what the campaign is searching, how deep it has read, and what each search has produced")
  .option("--all", "include covered and retired searches")
  .action((o) =>
    withLedger((ledger) => {
      const rows = o.all ? ledger.queries() : ledger.queries("active");
      log(`${"id".padStart(4)}  ${"source".padEnd(9)} ${"status".padEnd(9)} runs  new  screened  passed  depth  query`);
      for (const q of rows) {
        const depth = q.next_page === 0 ? "all" : `p${q.next_page - 1}`;
        log(`${String(q.id).padStart(4)}  ${q.source.padEnd(9)} ${q.status.padEnd(9)} ${String(q.runs).padStart(4)} ${String(q.fresh).padStart(4)} ${String(q.screened).padStart(9)} ${String(q.matched).padStart(7)}  ${depth.padStart(5)}  ${q.query}${q.location ? ` (${q.location})` : ""}  [${q.origin}]`);
      }
      const boards = ledger.boards();
      if (boards.length) {
        log(`\nCompany boards:`);
        for (const b of boards) log(`  ${b.status.padEnd(6)} ${`${b.ats}:${b.token}`.padEnd(32)} ${String(b.seen).padStart(4)} open  ${String(b.matched).padStart(3)} passed  ${b.company} [${b.origin}]`);
      }
      const lookups = ledger.lookupOutcomes();
      if (lookups.length) {
        log(`\nEmployer form lookups (aggregator matches), last 90 days:`);
        for (const l of lookups) log(`  ${String(l.n).padStart(4)}  ${l.outcome}`);
      }
      log(`\nAdd your own: resumetron search "<query>" [--location <place>] | retire: resumetron search --retire <id>`);
    }),
  );

program
  .command("search").helpGroup("Steering the search:")
  .description("add a search to the campaign, or retire one")
  .argument("[query]")
  .option("--location <place>", "location filter", "")
  .option("--retire <id>", "retire a search by id")
  .action((query: string | undefined, o) => {
    const w = ws();
    const cfg = loadConfig(w);
    return withLedger((ledger) => {
      if (o.retire) return log(ledger.retireQuery(Number(o.retire)) ? "Retired." : "No active search with that id.");
      if (!query) throw new Error("give a query, or --retire <id>");
      const goal = existsSync(w.goal) ? loadGoal(w) : Goal.parse({});
      if (!searchSources(cfg, goal.remoteOk).length) throw new Error("no search sources are enabled in config.yaml");
      log(addSearch({ cfg, goal, ledger }, query, o.location, "user", "added by you") ? `Added "${query}".` : `"${query}" is already being searched.`);
    }, w);
  });

program
  .command("exclude").helpGroup("Steering the search:")
  .description("blacklist a title phrase, company, keyword, or single job so it never comes up again")
  .argument("[kind]", "title | company | keyword | job")
  .argument("[pattern]")
  .option("--remove <id>", "remove an exclusion by id")
  .option("--list", "show all exclusions")
  .action((kind: string | undefined, pattern: string | undefined, o) =>
    withLedger((ledger) => {
      if (o.remove) return log(ledger.removeExclusion(Number(o.remove)) ? "Removed." : "No exclusion with that id.");
      if (o.list || !kind) {
        for (const e of ledger.exclusions()) log(`${String(e.id).padStart(4)}  ${e.kind.padEnd(8)} ${e.pattern.padEnd(30)} ${String(e.hits).padStart(5)} hits  [${e.origin}] ${e.reason ?? ""}`);
        return;
      }
      if (!["title", "company", "keyword", "job"].includes(kind) || !pattern) throw new Error("usage: resumetron exclude <title|company|keyword|job> <pattern>");
      if (kind === "job") {
        const row = ledger.must(pattern);
        pattern = row.id;
        if (["discovered", "matched", "ready", "needs_human"].includes(row.status)) ledger.setStatus(row.id, "skipped", { reason: "excluded by you" });
      }
      ledger.addExclusion(kind as ExclusionKind, pattern, "user", "added by you");
      log(`Excluded ${kind} "${pattern}".`);
    }),
  );

program
  .command("strategy").helpGroup("Steering the search:")
  .description("the current hypotheses (tracks), how each is doing against published benchmarks, and the latest memo")
  .action(() => {
    const w = ws();
    const cfg = loadConfig(w);
    return withLedger((ledger) => {
      const stats = trackStats(ledger, cfg.mode);
      const shares = allocate(stats, cfg.strategy);
      if (!stats.length) return log("No tracks yet: the first run proposes them.");
      for (const s of stats) {
        const share = shares.get(s.track.id);
        log(`\n${String(s.track.id).padStart(3)}  ${s.track.name}  [${s.track.status}]${share != null ? `  ${Math.round(share * 100)}% of quota` : ""}`);
        log(`     ${s.track.hypothesis}`);
        if (s.track.status !== "retired") {
          log(`     ${s.sent} sent, ${s.interviews} interviews, ${s.rejections} rejections; verdict: ${s.verdict.replace("_", " ")}` +
            (s.sent ? ` (zero interviews by now would happen ${Math.round(s.pZeroAtBaseline * 100)}% of the time at the benchmark rate)` : ""));
        }
      }
      const memo = latestMemo(w.root);
      if (memo) log(`\n${"-".repeat(60)}\n${memo}`);
      log(`Benchmarks: ${SOURCES.map((s) => s.url).join(" ")}`);
    }, w);
  });

program
  .command("track").helpGroup("Steering the search:")
  .description("approve a proposed track, or retire any track")
  .argument("<action>", "approve | retire")
  .argument("<id>")
  .action((action: string, id: string) =>
    withLedger((ledger) => {
      const t = ledger.tracks().find((x) => x.id === Number(id));
      if (!t) throw new Error(`no track ${id}`);
      if (action === "approve") ledger.updateTrack(t.id, { status: "active" });
      else if (action === "retire") {
        ledger.updateTrack(t.id, { status: "retired", note: "retired by you" });
        for (const q of ledger.queries("active").filter((q) => q.track_id === t.id)) ledger.retireQuery(q.id);
      } else throw new Error("action is approve or retire");
      ledger.note("strategy", `${action}d track "${t.name}" (by you)`);
      log(`${action === "approve" ? "Approved" : "Retired"} "${t.name}".`);
    }),
  );

program
  .command("review").helpGroup("Steering the search:")
  .description("run the strategy review now instead of waiting for the weekly one")
  .action(async () =>
    withCtx(async (ctx) => {
      const memo = await maybeReview({ cfg: ctx.cfg, goal: ctx.goal, pool: ctx.pool, ledger: ctx.ledger, llm: ctx.llm, root: ctx.ws.root, log }, true);
      log(memo ? readFileSync(memo, "utf8") : "No review written.");
    }),
  );

program
  .command("outcome").helpGroup("Every day:")
  .description("record what an employer did, when it didn't come by email (submitted | acknowledged | rejected | interview | offer)")
  .argument("<id>")
  .argument("<outcome>")
  .action((id: string, outcome: string) => {
    if (!["submitted", "acknowledged", "rejected", "interview", "offer"].includes(outcome)) throw new Error("outcome is submitted, acknowledged, rejected, interview, or offer");
    return withLedger((ledger) => {
      const row = ledger.must(id);
      if (!SENT.has(row.status) && outcome !== "submitted") throw new Error(`${row.company} | ${row.title} was never sent, as far as this tool knows. If it was, record that first: resumetron outcome ${row.id.slice(0, 8)} submitted`);
      // Any word from the employer also settles that an uncertain one arrived.
      if (row.status !== "submitted") ledger.setStatus(row.id, "submitted", { reason: "submitted (recorded by you)", force: true });
      if (outcome === "submitted") trustEmployer(ledger, ledger.job(row));
      if (outcome === "submitted") return log(`Recorded: ${row.company} | ${row.title}: submitted`);
      ledger.setOutcome(row.id, outcome as Outcome, true);
      ledger.note("outcome", `${row.company} | ${row.title}: ${outcome} (recorded by you)`);
      log(`Recorded: ${row.company} | ${row.title}: ${outcome}`);
    });
  });

const mail = program.command("email").helpGroup("Getting started:").description("employer replies and email applications");
mail
  .command("test")
  .description("check the IMAP and SMTP login without sending anything")
  .action(async () => {
    const w = ws();
    const cfg = loadConfig(w);
    if (!cfg.email) throw new Error("no email section in config.yaml");
    await liveMailbox(cfg.email, w.root).verify();
    log("IMAP and SMTP login both work.");
  });
mail
  .command("authorize")
  .description("one-time Google sign-in for email.oauth: open the printed link, approve, and the token is saved in the workspace")
  .action(async () => {
    const w = ws();
    const cfg = loadConfig(w);
    if (!cfg.email?.oauth) throw new Error("add email.oauth.clientFile to config.yaml first (a Desktop OAuth client JSON from Google Cloud)");
    const { authorize, resolveIn } = await import("./oauth.ts");
    const file = await authorize(
      { clientFile: resolveIn(w.root, cfg.email.oauth.clientFile), tokenFile: resolveIn(w.root, cfg.email.oauth.tokenFile) },
      { loginHint: cfg.email.address, show: (url) => log(`Open this link, sign in as ${cfg.email!.address} and approve:
${url}`) },
    );
    log(`Authorized. Token saved to ${file}. Check it with: resumetron email test`);
  });
mail
  .command("sync")
  .description("read new replies now and update outcomes")
  .action(async () => {
    const w = ws();
    const cfg = loadConfig(w);
    const email = cfg.email;
    if (!email) throw new Error("no email section in config.yaml");
    return withLedger(async (ledger) => {
      const mailbox = liveMailbox(email, w.root);
      const r = await syncInbox(mailbox, ledger, { llm: llmFor(w, ledger), limit: email.maxPerSync, log, self: email.address });
      keepAlerts(ledger, r.alerts);
      await passOn({ cfg, ledger, mailbox }, r.replies);
      log(`Read ${r.read} new message(s); ${r.matched} about your applications.${r.outcomes.length ? `\n${r.outcomes.join("\n")}` : ""}`);
      for (const e of ledger.recentEmails(10)) log(`  ${e.at.slice(0, 10)} ${e.kind.padEnd(12)} ${e.from_domain.padEnd(24)} ${e.subject.slice(0, 60)}`);
    }, w);
  });

program
  .command("himalayas").helpGroup("Getting started:")
  .description("connect a free Himalayas account, so its jobs come with the employer's application link: open the printed link and approve")
  .action(async () => {
    const { connectHimalayas, himalayasToken } = await import("./himalayas.ts");
    await connectHimalayas(himalayasToken(ws().root), (url) => log(`Open this link, sign in to Himalayas and approve:\n${url}`));
    log("Connected. The next runs ask Himalayas where to apply for its jobs, up to 50 a day. Himalayas marks those jobs as applied in its own tracker.");
  });

program
  .command("journal").helpGroup("Looking inside:")
  .description("the campaign's memory: what each run did and why the planner changed course")
  .option("-n <count>", "entries", "30")
  .action((o) =>
    withLedger((ledger) => {
      for (const j of ledger.journal(Number(o.n))) log(`${j.at.slice(0, 16).replace("T", " ")}  ${j.kind.padEnd(6)} ${j.text}`);
    }),
  );

program
  .command("prune").helpGroup("Looking inside:")
  .description("apply the retention policy now (also runs after every run)")
  .action(() => {
    const w = ws();
    return withLedger((ledger) => {
      const before = dirSize(w.root);
      const p = prune(w, ledger, loadConfig(w).retention);
      log(`${Object.entries(p).map(([k, v]) => `${k} ${v}`).join(", ")}\nWorkspace: ${formatBytes(before)} -> ${formatBytes(dirSize(w.root))}`);
    }, w);
  });

program
  .command("queue").helpGroup("Every day:")
  .description("what needs you, what went out, and what is coming up")
  .option("--json", "every open question in full with its options, and the applications waiting, as JSON")
  .action((o: { json?: boolean }) => {
    const w = ws();
    const cfg = loadConfig(w);
    return withLedger(async (ledger) => {
      if (existsSync(w.pool)) {
        // Reads the open questions against what was said since. Without a model, only exact answers count.
        const said = { pool: loadPool(w), bank: loadAnswers(w), goal: existsSync(w.goal) ? loadGoal(w) : undefined };
        await releaseAnswered(ledger, said, llmFor(w, ledger)).catch(() => releaseAnswered(ledger, said));
      }
      if (!o.json) warnOfFailure(ledger);
      const { breadth } = existsSync(w.goal) ? loadGoal(w) : Goal.parse({});
      // Paylocity shows its later steps only once an application is being sent.
      const manySteps = [...ledger.byStatus("ready"), ...matchesWaiting(ledger, cfg, breadth).queued].filter((r) => isPaylocityUrl(ledger.job(r).applyUrl)).length;
      const ahead = manySteps && existsSync(w.pool) ? askAhead({ pool: loadPool(w), bank: loadAnswers(w) }) : [];
      if (o.json) return log(JSON.stringify({ ...queueData(ledger, cfg, breadth), askAhead: ahead }, null, 2));
      printQueue(ledger, cfg, breadth);
      if (ahead.length) log(`\n${manySteps} application(s) have steps that can't be read yet. Those usually ask for ${ahead.join("; ")}. Add what you can to ${w.answers} so they don't stop there.`);
    }, w);
  });

program
  .command("show").helpGroup("Every day:")
  .argument("<id>")
  .description("details and filled-in answers for one application")
  .action((id: string) => withLedger((ledger) => printApplication(ledger, id)));

/** One application in a visible window for the person to finish. One they don't send stays as it was. */
async function handOff(ctx: Ctx, row: JobRow, job: Job, packet: Packet, createAccount?: boolean): Promise<string> {
  acquireRunLock(ctx.ws.root)(); // a run in progress may be about to send this very one
  // While the window is open, a scheduled run must not send it too.
  const inLine = row.status === "matched" || row.status === "ready";
  if (inLine) ctx.ledger.setStatus(row.id, "needs_human", { reason: "open in a window for you to finish", stop: "human_check", packet_dir: packet.dir });
  const result = await processForm(ctx, job, packet, { submit: false, mode: ctx.cfg.mode, handoff: true, createAccount }).catch((e: unknown): Awaited<ReturnType<typeof processForm>> => ({ status: "needs_human", detail: errorMessage(e) }));
  if (result.status === "needs_human" && result.maybeSent) {
    // It may have gone out, so nothing may send it again on its own.
    ctx.ledger.setStatus(row.id, "unconfirmed", { force: true, reason: `you had this open and something was sent, but no confirmation was seen; if you didn't finish it: resumetron apply ${row.id.slice(0, 8)} --handoff --force`, packet_dir: packet.dir });
    return "unconfirmed";
  }
  if (inLine && result.status === "needs_human") ctx.ledger.setStatus(row.id, row.status, { reason: row.reason ?? undefined, stop: row.stop ?? undefined, packet_dir: packet.dir });
  if (result.status !== "needs_human" && result.status !== "ready") ctx.ledger.setStatus(row.id, result.status, { force: true, reason: result.detail, packet_dir: packet.dir }); // what they did counts, whatever the job's status was
  return result.status;
}

interface ApplyFlags {
  ready?: boolean;
  handoff?: boolean;
  force?: boolean;
  createAccount?: boolean;
}
/** Sends one application, or opens it for the person to finish. */
async function applyTo(ctx: Ctx, id: string, o: ApplyFlags): Promise<void> {
  const row = ctx.ledger.must(id);
  // An unconfirmed submission may well have arrived: sending again risks a duplicate application.
  if (SENT.has(row.status) && !o.force) {
    throw new Error(`${row.company} | ${row.title} is ${row.status} (${row.reason ?? ""}); check ${join(row.packet_dir ?? "", "after-submit.png")} before using --force`);
  }
  const job = ctx.ledger.job(row);
  const posted = ctx.ledger.job(row);
  const employers = screenOf(row).employerUrl;
  if (o.handoff && employers && !employerForm(job)) job.applyUrl = employers;
  if (!job.description) job.description = (await readPosting(job.url)).description; // dropped when it was skipped
  if (ctx.cfg.matching.checkLiveness) {
    const live = await checkLiveness(job);
    if (live.state === "closed") {
      ctx.ledger.setStatus(row.id, "rejected", { reason: `closed: ${live.detail}` });
      return log(`Not applying: ${live.detail}.`);
    }
  }
  if (!o.handoff && !SENT.has(row.status)) {
    const { held, later } = await employerDoubt(ctx, posted);
    if (later) return log("Not sent, because fake employers advertise this kind of job. Try again later.");
    if (held && row.reason === held) trustEmployer(ctx.ledger, posted); // they've seen it and named the job again
    else if (held) {
      ctx.ledger.setStatus(row.id, "needs_human", { reason: held, stop: row.stop ?? undefined, packet_dir: row.packet_dir ?? undefined });
      return log(`Not sent: ${held}`);
    }
  }
  const packet = (row.packet_dir && packetIn(row.packet_dir, ctx.pool.contact.name)) || (await preparePacket(ctx, job, ctx.cfg.mode));
  if (o.handoff) {
    await warnOfDoubt(ctx, posted);
    const result = await handOff(ctx, row, job, packet, o.createAccount);
    if (result === "submitted") trustEmployer(ctx.ledger, posted);
    return log(result === "submitted" ? "Sent, and recorded." : result === "unconfirmed" ? "It may have gone out, so it is recorded as sent but unconfirmed." : `Left in your queue. If you did send it, run: resumetron outcome ${row.id.slice(0, 8)} submitted`);
  }
  const result = await processForm(ctx, job, packet, { submit: true, mode: ctx.cfg.mode, createAccount: o.createAccount, insist: true });
  workdayAnswered(ctx.ledger, job.applyUrl, result, leastFit(ctx.cfg, ctx.goal.breadth));
  ctx.ledger.setStatus(row.id, result.status, { reason: result.detail, stop: result.stop, packet_dir: packet.dir });
  log(`${result.status}: ${result.detail}`);
}

program
  .command("apply").helpGroup("Every day:")
  .argument("[ids...]")
  .description("submit applications you've reviewed")
  .option("--ready", "submit every application that is ready")
  .option("--handoff", "open it in a visible browser, filled in as far as possible; you finish and press Submit")
  .option("--force", "submit even though it may already have gone out (status submitted or unconfirmed)")
  .option("--create-account", "on a Workday site, register an account for you if signing in fails (uses the password in RESUMETRON_WORKDAY_PASSWORD)")
  .action(async (ids: string[], o: ApplyFlags) =>
    (o.handoff ? (f: () => Promise<void>) => f() : alone)(() => withCtx(async (ctx) => {
      const chosen = o.ready ? ctx.ledger.byStatus("ready").map((r) => r.id) : ids;
      if (!chosen.length) return log(o.ready ? "No application is ready." : "Name an application by its id, or use --ready for all that are ready.");
      for (const id of chosen) {
        if (chosen.length === 1) return await applyTo(ctx, id, o);
        const row = ctx.ledger.must(id);
        log(`\n> ${row.company} | ${row.title}`);
        if (!o.handoff && resting(ctx.ledger, ctx.ledger.job(row).applyUrl)) {
          log(`  Workday is left alone for now. To send it yourself: resumetron apply ${row.id.slice(0, 8)} --handoff`);
          continue;
        }
        await applyTo(ctx, id, o).catch((e: unknown) => log(errorMessage(e))); // one that fails doesn't hold up the rest
      }
    })),
  );

program
  .command("finish").helpGroup("Every day:")
  .description("send the applications that only need a person: each opens filled in, you pass the site's check and press Submit")
  .action(() =>
    withCtx(async (ctx) => {
      const waiting = matchesWaiting(ctx.ledger, ctx.cfg, ctx.goal.breadth).person;
      if (!waiting.length) return log("Nothing is waiting on a human check.");
      acquireRunLock(ctx.ws.root)(); // no window opens while a run is in progress
      log(`${waiting.length} application(s) need a person for a moment. Each opens filled in: pass the site's check, look it over and press Submit. Close a window to skip that one; press Ctrl+C here to stop.`);
      const prepare = async (row: JobRow): Promise<{ closed: string } | { job: Job; packet: Packet }> => {
        const job = ctx.ledger.job(row);
        const live = await checkLiveness(job);
        if (live.state === "closed") {
          ctx.ledger.setStatus(row.id, "rejected", { reason: `closed: ${live.detail}` });
          return { closed: live.detail };
        }
        await checkEmployer(ctx, job).catch(() => {}); // looked up while the one before is open; said when this one opens
        const written = row.packet_dir && packetIn(row.packet_dir, ctx.pool.contact.name);
        if (written) return { job, packet: written };
        const packet = await preparePacket(ctx, job, ctx.cfg.mode);
        const now = ctx.ledger.must(row.id);
        if (now.status === row.status) ctx.ledger.setStatus(row.id, row.status, { stop: row.stop ?? undefined, packet_dir: packet.dir });
        return { job, packet };
      };
      let next: ReturnType<typeof prepare> | undefined;
      let sent = 0;
      for (const [i, row] of waiting.entries()) {
        log(`\n${i + 1} of ${waiting.length}: ${row.company} | ${row.title}`);
        const mine = next ?? prepare(row);
        const after = waiting[i + 1];
        next = after && mine.catch(() => {}).then(() => prepare(after)); // written while this one is open
        next?.catch(() => {}); // said when its turn comes
        try {
          const ready = await mine;
          const now = ctx.ledger.must(row.id);
          if ("closed" in ready || now.status !== row.status) {
            log("closed" in ready ? `  closed: ${ready.closed}` : `  It is ${now.status} now.`);
            continue;
          }
          await warnOfDoubt(ctx, ready.job);
          const result = await handOff(ctx, now, ready.job, ready.packet);
          if (result === "submitted") {
            sent++;
            trustEmployer(ctx.ledger, ready.job);
          }
          log(result === "submitted" ? "  Sent, and recorded." : result === "unconfirmed" ? "  It may have gone out, so it is recorded as sent but unconfirmed." : `  Skipped. If you did send it: resumetron outcome ${row.id.slice(0, 8)} submitted`);
        } catch (e) {
          log(`  ${errorMessage(e)}`);
        }
      }
      log(`\n${sent} sent.`);
    }),
  );

program
  .command("answer").helpGroup("Every day:")
  .argument("[question]", "a question's id from `resumetron queue`")
  .argument("[answer]")
  .option("--only <job>", "use the answer for this one application instead of every form that asks")
  .description("answer the questions forms are waiting on: one answer releases every application that needs it")
  .action((id: string | undefined, answer: string | undefined, o) => {
    const w = ws();
    return withLedger(async (ledger) => {
      await releaseAnswered(ledger, { pool: loadPool(w), bank: loadAnswers(w) });
      const questions = openQuestions(ledger);
      if (!questions.length) return log("No questions are waiting.");
      const waiting = ledger.byStatus("needs_human");
      if (id) {
        const q = questions.find((x) => x.id === id);
        if (!q) throw new Error(`no waiting question ${id}; see resumetron queue`);
        if (!answer) throw new Error("give the answer in quotes after the question's id");
        answerQuestion(w, ledger, q, answer, o.only);
      } else if (!process.stdin.isTTY) {
        log("These are the questions: `resumetron queue`. Answer one with `resumetron answer <id> \"<answer>\"`.");
        return;
      } else {
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        log("Answers are saved for every form that asks the same thing. Enter skips one, q stops.\n");
        try {
          for (const q of questions) {
            const a = (await rl.question(`${q.label}${q.note ? `\n  ${q.note}` : ""}${q.options.length ? `\n  [${q.options.join(" / ")}]` : q.format ? `\n  [${q.format}]` : q.max ? `\n  [at most ${q.max} characters]` : ""}\n  (${q.jobs.slice(0, 3).map((j) => j.company).join(", ")}${q.jobs.length > 3 ? ` and ${q.jobs.length - 3} more` : ""})\n> `)).trim();
            if (/^q(uit)?$/i.test(a)) break;
            if (!a) continue;
            try {
              answerQuestion(w, ledger, q, a);
            } catch (e) {
              log(`  Not saved: ${errorMessage(e)}`);
            }
          }
        } finally {
          rl.close();
        }
      }
      await releaseAnswered(ledger, { pool: loadPool(w), bank: loadAnswers(w) });
      const released = waiting.filter((r) => ledger.must(r.id).status === "matched");
      log(released.length ? "Saved. Every question seen so far is answered for these. They go ahead on the next run, or `resumetron repack <id>` fills one in now for you to look at:" : "Saved.");
      for (const r of released) log(`  ${r.id.slice(0, 8)}  ${r.company} | ${r.title}`);
      for (const r of waiting.filter((r) => ledger.must(r.id).stop === "ruled_out")) log(`Not applying to ${r.company} | ${r.title}: your answer says you can't do the job as posted. To apply anyway: resumetron apply ${r.id.slice(0, 8)}`);
    }, w);
  });

program
  .command("repack").helpGroup("Looking inside:")
  .argument("[ids...]", "jobs to rebuild (default: every waiting application that something you changed affects)")
  .description("rebuild the resume and cover letter for waiting applications after the pool, goal or answers change, and re-check the form (never submits)")
  .action(async (ids: string[]) =>
    alone(() => withCtx(async (ctx) => {
      const rows = ids.length
        ? ids.map((id) => ctx.ledger.must(id))
        : await changedSince(ctx.ws, lookOf(ctx.cfg), ctx.ledger, applicant(ctx), ctx.llm);
      if (!rows.length) return log("Nothing you changed affects a waiting application.");
      for (const row of rows) {
        if (!["matched", "ready", "needs_human", "failed", "skipped"].includes(row.status)) {
          log(`${row.id.slice(0, 8)} is ${row.status}; only unsent applications are rebuilt`);
          continue;
        }
        const job = ctx.ledger.job(row);
        if (!ids.length && resting(ctx.ledger, job.applyUrl)) continue; // Workday may start refusing partway through
        log(`\n> ${row.company} | ${row.title}`);
        try {
          const packet = await preparePacket(ctx, job, ctx.cfg.mode);
          const result = await processForm(ctx, job, packet, { submit: false, mode: ctx.cfg.mode });
          workdayAnswered(ctx.ledger, job.applyUrl, result, leastFit(ctx.cfg, ctx.goal.breadth));
          const { held, later }: Awaited<ReturnType<typeof employerDoubt>> = result.status === "ready" ? await employerDoubt(ctx, job) : {};
          if (later) {
            log("  left as it was, because fake employers advertise this kind of job. Try again later.");
            continue;
          }
          const { status, detail } = held ? { status: "needs_human" as const, detail: held } : result;
          ctx.ledger.setStatus(job.id, status, { reason: detail, stop: result.stop, packet_dir: packet.dir });
          log(`  ${status}: ${detail}`);
        } catch (e) {
          log(`  failed to rebuild: ${errorMessage(e)}`);
        }
      }
    })),
  );

program
  .command("restore").helpGroup("Every day:")
  .argument("<id>")
  .description("put back a job that was turned down: it goes first on the next run")
  .action((id: string) =>
    withLedger(async (ledger) => {
      const row = ledger.must(id);
      if (row.status !== "rejected" && row.status !== "skipped") throw new Error(`${row.company} | ${row.title} is ${row.status}, so there is nothing to put back`);
      const text = ledger.job(row).description || (await readPosting(row.url).catch(() => undefined))?.description;
      if (!text) throw new Error(`${row.company} | ${row.title}: its posting can't be read any more, so no resume can be written for it. If it's still open, apply at ${row.url}`);
      ledger.restore(row, text);
      log(`${row.company} | ${row.title} goes first on the next run.`);
    }),
  );

program
  .command("skip").helpGroup("Every day:")
  .argument("<id>")
  .description("pass on an application")
  .action((id: string) =>
    withLedger((ledger) => {
      const row = ledger.must(id);
      ledger.setStatus(row.id, "skipped", { reason: "skipped by you" });
      log(`Skipped ${row.company} | ${row.title}`);
    }),
  );

program
  .command("connections").helpGroup("Steering the search:")
  .description("import your LinkedIn connections export, or list companies where you know people")
  .argument("[csv]", "Connections.csv from LinkedIn's data export")
  .action((csv?: string) =>
    withLedger((ledger) => {
      if (csv) log(`Imported ${importConnections(ledger, csv)} connections. Jobs at their companies now show who you know.`);
      const top = networkCompanies(ledger, 25);
      if (!top.length) return log("No connections imported yet. LinkedIn: Settings > Data privacy > Get a copy of your data > Connections.");
      log("Where you know the most people:");
      for (const c of top) log(`  ${String(c.n).padStart(3)}  ${c.company}`);
    }),
  );

program
  .command("followups").helpGroup("Every day:")
  .description("applications that have gone quiet: drafts a polite follow-up for each now (runs send the ones with an email thread themselves)")
  .option("--send <id>", "send the drafted follow-up in the email thread(s) for this application")
  .action(async (o) =>
    withCtx(async (ctx) => {
      const { ledger, cfg } = ctx;
      if (o.send) {
        const row = ledger.must(o.send);
        if (ledger.disowned(row.company)) throw new Error(`${row.company} said a posting in its name is fake, so nothing is sent there`);
        const threads = threadsOf(ledger, row);
        const last = followupsFor(ledger, row.id).filter((f) => !f.sent_at).pop();
        if (!threads.length || !last) throw new Error("only applications with an email thread and an unsent draft can be followed up from here; send others yourself");
        if (!ctx.mailbox) throw new Error("email isn't configured");
        await sendFollowup(ctx.mailbox, ledger, row, last.path, threads);
        return log(`Sent follow-up ${last.n} to ${threads.map((t) => t.to).join(", ")}.`);
      }
      const due = dueFollowups(ledger, cfg.followup).filter((d) => !ledger.disowned(d.row.company));
      if (!due.length) return log(`Nothing due. Follow-ups come ${cfg.followup.afterDays} days after applying, then every ${cfg.followup.everyDays}, at most ${cfg.followup.max}.`);
      for (const d of due) {
        const path = await draftFollowup(ctx.llm, ledger, ctx.pool, d.row, d.n, d.days);
        log(`${d.row.id.slice(0, 8)}  ${d.row.company} | ${d.row.title}: ${d.days} days quiet. Draft ${d.n}: ${path}${threadsOf(ledger, d.row).length ? `  (send: resumetron followups --send ${d.row.id.slice(0, 8)})` : ""}`);
      }
    }, { needGoal: false }),
  );

program
  .command("thanks").helpGroup("Interviews:")
  .argument("<id>")
  .description("draft a thank-you note after an interview")
  .requiredOption("--who <name>", "who you met")
  .requiredOption("--discussed <notes>", "what you talked about, in your words")
  .action(async (id: string, o) =>
    withCtx(async (ctx) => {
      const row = ctx.ledger.must(id);
      if (!row.packet_dir) throw new Error(`nothing has been prepared for ${row.company} | ${row.title}`);
      ctx.ledger.setOutcome(row.id, "interview");
      log(`Draft: ${await draftThanks(ctx.llm, ctx.ledger, ctx.pool, row, o.who, o.discussed)}`);
    }, { needGoal: false }),
  );

program
  .command("stories").helpGroup("Interviews:")
  .description("draft your STAR interview stories from your pool into stories.yaml (then edit them: they're yours)")
  .option("--redo", "draft again even if stories.yaml exists")
  .action(async (o) =>
    withCtx(async (ctx) => {
      const existing = loadStories(ctx.ws);
      if (existing.stories.length && !o.redo) {
        for (const s of existing.stories) log(`${s.id}: ${s.title}  [${s.themes.join(", ")}]`);
        return log(`\n${existing.stories.length} stories in ${ctx.ws.stories}. --redo drafts them again.`);
      }
      const { stories, removed } = await draftStories(ctx.llm, ctx.pool, ctx.goal);
      if (existsSync(ctx.ws.stories)) copyFileSync(ctx.ws.stories, `${ctx.ws.stories}.bak`);
      writeYaml(ctx.ws.stories, { stories });
      for (const s of stories) log(`${s.id}: ${s.title}  [${s.themes.join(", ")}]`);
      if (removed.length) log(`\nRemoved ${removed.length} sentence(s) citing things your pool doesn't say.`);
      log(`\nWrote ${ctx.ws.stories}. Fill in every [ask: ...] with what really happened.`);
    }, { needGoal: false }),
  );

program
  .command("prep").helpGroup("Interviews:")
  .argument("<id>")
  .description("an interview prep pack: likely questions, your best story for each, gaps to expect, questions to ask")
  .option("--stage <stage>", "phone screen | hiring manager | panel | final", "hiring manager")
  .action(async (id: string, o) =>
    withCtx(async (ctx) => {
      const row = ctx.ledger.must(id);
      if (!row.packet_dir) throw new Error(`nothing has been prepared for ${row.company} | ${row.title}`);
      const path = await prepPack(ctx.llm, ctx.pool, row, ctx.ledger.job(row), loadStories(ctx.ws).stories, o.stage, screenOf(row).gaps ?? []);
      log(`Wrote ${path}`);
    }, { needGoal: false }),
  );

program
  .command("stats").helpGroup("Looking inside:")
  .description("what the numbers say: funnel, interview rates by fit, source and channel, why jobs were turned down, recurring gaps")
  .option("--days <n>", "look back this many days", "365")
  .action((o) =>
    withLedger((ledger) => {
      const r = buildReport(ledger, Number(o.days));
      log(`Jobs: ${Object.entries(r.funnel).map(([k, v]) => `${k} ${v}`).join(", ") || "none yet"}`);
      log(`Sent applications: ${Object.entries(r.outcomes).map(([k, v]) => `${k} ${v}`).join(", ") || "none yet"}`);
      for (const block of [formatRates("\nBy fit score (does a higher score really mean more interviews?)", r.byFit), formatRates("\nBy source", r.bySource), formatRates("\nBy channel", r.byChannel)]) {
        for (const l of block) log(l);
      }
      if (r.rejections.length) {
        log("\nWhy jobs were turned down");
        for (const x of r.rejections) log(`  ${String(x.n).padStart(5)}  ${x.category}`);
      }
      if (r.gaps.length) {
        log("\nGaps screening keeps naming (worth learning, or worth saying in your pool if you already have them)");
        for (const g of r.gaps) log(`  ${String(g.n).padStart(4)}  ${g.gap}${g.passedScreening ? `  (${g.passedScreening} of those still passed)` : ""}`);
      }
      log("\nInterview rates around 3-6% are normal; `resumetron strategy` judges each track against published benchmarks.");
    }),
  );

program
  .command("status").helpGroup("Looking inside:")
  .description("pipeline counts, today's quota, and token spend")
  .action(() => {
    const w = ws();
    const cfg = loadConfig(w);
    return withLedger((ledger) => {
      warnOfFailure(ledger);
      log(`Workspace ${w.root}\nmode: ${cfg.mode}, submit: ${cfg.submit}, provider: ${cfg.provider.type}${"model" in cfg.provider ? ` (${cfg.provider.model})` : ""}`);
      log(`Quota today: ${ledger.usedToday(cfg.submit)}/${cfg.quota.maxPerDay} applications ${cfg.submit === "auto" ? "sent" : "prepared or sent"}`);
      if (existsSync(w.goal)) {
        const { queued } = matchesWaiting(ledger, cfg, loadGoal(w).breadth);
        log(`In line for the next runs: ${queued.length}${formsRead(queued)}`);
      }
      const steps = ledger.nextSteps();
      if (steps.length) log(`Employers waiting to hear back, or that wrote something to read, in the past two weeks:\n${steps.map((s) => `  ${s.at.slice(0, 10)}  ${s.kind === "action" ? "next step" : s.kind === "unclear" ? "to read" : s.kind}: ${s.company}${s.matched_by === SEVERAL ? "" : ` | ${s.title}`} ("${s.subject}")`).join("\n")}`);
      const paused = ledger.meta("workdayPausedUntil") ?? "";
      if (paused > new Date().toISOString()) log(`Workday asked for a human check or for fewer requests, so the tool leaves it alone until ${new Date(paused).toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}. To send its applications yourself: resumetron finish`);
      const started = ledger.byStatus("ready").filter((r) => r.reason?.includes(FIRST_STEP)).length;
      log(`Jobs: ${Object.entries(ledger.counts()).map(([k, v]) => `${k === "matched" ? "waiting to be judged or applied to" : k} ${v}${k === "ready" && started ? ` (${started} with only the first step filled in)` : ""}`).join(", ") || "none yet"}`);
      log(`Campaign: ${ledger.queries("active").length} active searches, ${ledger.boards("active").length} company boards, ${ledger.exclusions().length} exclusions`);
      log(`Disk: ledger ${formatBytes(dirSize(w.ledger) + dirSize(`${w.ledger}-wal`))}, packets ${formatBytes(dirSize(w.applications))}, logs ${formatBytes(dirSize(join(w.root, "logs")))}`);
      const usage = ledger.usageSummary();
      if (usage.length) {
        log(`Tokens, last 30 days${cfg.provider.type === "command" ? " (real use where Claude Code reports it, otherwise estimated from the length of the text)" : ""}:`);
        for (const u of usage) log(`  ${u.purpose.padEnd(10)} ${String(u.calls).padStart(4)} calls  ${u.input} in / ${u.output} out / ${u.cached} cached`);
      }
    }, w);
  });

const sched = program.command("schedule").helpGroup("Getting started:").description("run automatically with cron or Windows Task Scheduler");
sched
  .command("install")
  .option("--every <hours>", "run every N hours")
  .option("--at <HH:MM>", "run daily at this time", "09:00")
  .option("--print", "show the scheduler entry without installing it")
  .action((o) => {
    const spec = { everyHours: o.every ? Number(o.every) : undefined, at: o.at, home: program.opts().home };
    if (o.print) return log(describeSchedule(spec));
    log(`Installed: ${installSchedule(spec)}`);
    const problems = checkSchedule(spec);
    if (problems) log(`\nA scheduled run can't see everything it needs yet:\n${problems}\nIf one of these works in your terminal, set it up in your shell's profile too (~/.zshrc or ~/.bashrc). Then run this again.`);
  });
sched.command("remove").action(() => {
  removeSchedule(program.opts().home);
  log("Schedule removed.");
});

program
  .command("dashboard").helpGroup("Looking inside:")
  .description("a password-protected, read-only web view of the campaign: applications, documents, screening and activity")
  .option("--port <port>", "port to listen on", "4590")
  .option("--host <host>", "address to bind (keep 127.0.0.1 and put a tunnel in front to share it)", "127.0.0.1")
  .option("--password-env <name>", "environment variable holding the password", "RESUMETRON_DASHBOARD_PASSWORD")
  .action(async (o) => {
    const w = ws();
    const password = process.env[o.passwordEnv];
    if (!password || password.length < 8) throw new Error(`set ${o.passwordEnv} to a password of 8+ characters; the dashboard shows personal data`);
    const { startDashboard } = await import("./dashboard.ts");
    const url = await startDashboard({ ws: w, cfg: loadConfig(w), password, port: Number(o.port), host: o.host });
    log(`Dashboard for ${w.root} at ${url} (any user name, the password from ${o.passwordEnv}). Ctrl+C stops it.`);
  });

program
  .command("doctor").helpGroup("Getting started:")
  .description("check the workspace, provider credentials, and browser")
  .action(async () => {
    const w = ws();
    const check = (ok: boolean, msg: string) => {
      log(`${ok ? "ok  " : "FIX "} ${msg}`);
      if (!ok) process.exitCode = 1;
    };
    check(existsSync(w.config), `config ${w.config}`);
    if (!existsSync(w.config)) return;
    const cfg = loadConfig(w);
    // One tiny request, so a missing key or a signed-out assistant shows up here and not halfway through a run.
    try {
      await createLlm(cfg.provider).complete({ purpose: "probe", system: "Reply with the word OK.", messages: [{ role: "user", content: "OK?" }], maxTokens: 2000, fast: true });
      check(true, `provider ${cfg.provider.type}`);
    } catch (e) {
      check(false, `provider ${cfg.provider.type}: ${errorMessage(e).slice(0, 600)}`);
    }
    for (const [path, what] of [[w.pool, "pool"], [w.goal, "goal"], [w.answers, "answers"]] as const) {
      try {
        if (what === "pool") {
          const { contact } = loadPool(w);
          if (!nameParts(contact).last) log(`note forms ask for a first and a last name separately. Add the last name under contact in ${path}: lastName: "..."`);
        }
        if (what === "goal") {
          const { locations, blockedCompanies, eligibility } = loadGoal(w);
          if (eligibility.degree) log(`     highest finished degree: ${eligibility.degree}`);
          await withLedger((ledger) => {
            const seen = (ledger.db.prepare("SELECT DISTINCT company FROM jobs").all() as { company: string }[]).map((r) => r.company);
            for (const b of blockedCompanies) {
              const covers = seen.filter((c) => namesEmployer(b, c));
              log(`note nothing goes to "${b}"${covers.length ? `, which covers ${covers.slice(0, 5).join("; ")}` : ". No job from them has turned up so far. If they post under another name, add that one too"}`);
            }
          }, w);
          const vague = locations.filter(tooVague);
          const states = locations.filter(wholeState);
          if (states.length && states.length < locations.length) log(`note ${states.map((s) => `"${s}"`).join(", ")} in ${path} takes in the whole state. If it belongs to a town, write the two together in quotes: "Springfield, IL"`);
          const pool = loadPool(w);
          const { country, state } = pool.contact;
          const resume = docToText(pool);
          const unlisted = loadGoal(w).eligibility.languages.map((l) => l.replace(/\s*\(.*$/, "").trim()).filter((l) => !/^english$/i.test(l) && !new RegExp(`\\b${escapeRegex(l)}\\b`, "i").test(resume));
          if (unlisted.length) log(`note the resume doesn't mention ${unlisted.join(", ")}. To have it there, add it to a skills section in ${w.pool}`);
          const empty = emptyPlaces(join(w.root, "cache"), locations.filter((l) => !vague.includes(l)), { country, state });
          if (empty.length) log(`note no opening in the job index is in ${empty.map((l) => `"${l}"`).join(", ")}. That is normal for a small town. If it is a larger place, write it as postings do: "Chicago, IL"`);
          check(!vague.length, vague.length ? `locations in ${path}: job postings name a town, so list the towns and cities for ${vague.map((v) => `"${v}"`).join(", ")}` : `${what} ${path}`);
          continue;
        }
        if (what === "answers") {
          const left = askAhead({ pool: loadPool(w), bank: loadAnswers(w) });
          if (left.length) log(`note many forms ask for ${left.join("; ")}. Adding ${left.length === 1 ? "it" : "them"} to ${path} lets more applications go out without stopping`);
        }
        check(true, `${what} ${path}`);
      } catch (e) {
        check(false, errorMessage(e));
      }
    }
    for (const [needed, name, what] of [[cfg.email && !cfg.email.oauth, cfg.email?.passwordEnv, "email"], [cfg.workday.createAccounts, cfg.workday.passwordEnv, "Workday"]] as const) {
      if (needed && name) check(Boolean(process.env[name]), process.env[name] ? `${what} password` : `${what} password: ${name} isn't set${process.platform === "win32" ? "" : " here; after setting it, open a new terminal"}`);
    }
    if (cfg.sources.lookup?.type !== "command") log(`note finding the people who are hiring needs Claude Code or another command with web search (sources.lookup, see the README)${cfg.sources.lookup ? "" : ", and so does finding employers' own forms"}`);
    if (cfg.mode === "efficiency") check(loadStandards(w).length > 0, `standard resumes for efficiency mode (${loadStandards(w).length})`);
    const browser = new BrowserHost({ headless: true, channel: cfg.browser.channel });
    try {
      await (await browser.newPage()).close();
      check(true, "browser");
    } catch (e) {
      check(false, errorMessage(e));
    } finally {
      await browser.close();
    }
    if (existsSync(w.pool) && existsSync(w.goal)) {
      const pool = loadPool(w);
      const missing = (["phone", "email", "address", "city", "state", "zip", "country"] as const).filter((k) => !pool.contact[k]);
      const linkedin = pool.contact.links.some((l) => /linkedin/i.test(l)) || loadAnswers(w).answers.some((a) => /linkedin/i.test(a.match));
      check(linkedin, linkedin ? "LinkedIn" : "LinkedIn: add the profile to the pool's links, or an answers.yaml entry with an empty answer if there is none; most forms ask");
      check(!missing.length, missing.length ? `contact details forms ask for, missing from the pool: ${missing.join(", ")}` : "contact details");
      log(`\nPool summary:\n${docToText(pool).split("\n").slice(0, 6).join("\n")}...`);
    }
  });

// Help lists the groups in this order.
const GROUPS = ["Getting started:", "Every day:", "Interviews:", "Steering the search:", "Looking inside:"];
(program.commands as Command[]).sort((a, b) => GROUPS.indexOf(a.helpGroup()) - GROUPS.indexOf(b.helpGroup()));

// A request's time limit doesn't keep Node running by itself: without this, a run waiting on a site that never answers would end without a word.
const awake = setInterval(() => {}, 1000);
program
  .parseAsync()
  .catch((e) => {
    console.error(process.env.RESUMETRON_DEBUG && e instanceof Error ? e.stack : `error: ${errorMessage(e)}`);
    process.exitCode = 1;
  })
  .finally(() => clearInterval(awake));
