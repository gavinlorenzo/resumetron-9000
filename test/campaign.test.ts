import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { type CampaignCtx, addAlerts, applyPlan, discoverBoards, gather, matchesExclusion } from "../src/campaign.ts";
import { Config } from "../src/config.ts";
import { readApplyLink } from "../src/himalayas.ts";
import { Ledger, NO_ROOM, screenOf } from "../src/ledger.ts";
import { employerUrls, fillableUrls, hiringSystem } from "../src/lookup.ts";
import { prune } from "../src/retention.ts";
import { checkLiveness } from "../src/liveness.ts";
import { Goal, type Job } from "../src/schema.ts";
import { matchesWaiting, needsPerson, takesWorkdayTurn, workdayAnswered } from "../src/sendable.ts";
import type { SourceSet } from "../src/sources.ts";
import { workspaceAt } from "../src/workspace.ts";
import { HttpError } from "../src/util.ts";
import { examplePool } from "./helpers.ts";

const dirs: string[] = [];
const ledgers: Ledger[] = [];
after(() => {
  for (const l of ledgers) l.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const mk = (n: number, extra: Partial<Job> = {}): Job => ({
  id: `j${n}`, source: "himalayas", company: `Org ${n}`, title: `Policy Analyst ${n}`, location: "Remote", remote: true,
  url: `https://example.test/${n}`, applyUrl: `https://example.test/${n}`, description: "x".repeat(2000), autoApplicable: false, ...extra,
});

/** A fake search: 25 results over 3 pages of 10, plus one new posting on page 1 each call after the first. */
function fakeSources(): SourceSet & { requests: string[] } {
  const requests: string[] = [];
  let calls = 0;
  return {
    requests,
    sweep: async () => [],
    async search(_s, query, _l, page) {
      requests.push(`${query}#${page}`);
      if (page === 1) calls++;
      const base = Array.from({ length: 25 }, (_, i) => mk(i));
      const fresh = page === 1 && calls > 1 ? [mk(100 + calls)] : [];
      return { jobs: [...fresh, ...base.slice((page - 1) * 10, page * 10)], more: page * 10 < 25 };
    },
    findBoard: async (company) => (company === "Org 3" ? { ats: "lever", token: "org3" } : null),
  };
}

const formless = (ledger: Ledger) => ledger.byStatus("matched").map((r) => ledger.job(r)).filter((j) => !j.autoApplicable);

function setup(over: Partial<Config["campaign"]> = {}) {
  const root = mkdtempSync(join(tmpdir(), "rt-camp-"));
  dirs.push(root);
  const ledger = new Ledger(join(root, "ledger.db"));
  ledgers.push(ledger);
  const cfg = Config.parse({ provider: { type: "openai", model: "x" }, campaign: { maxPagesPerQuery: 2, searchHours: 0, ...over } });
  const sources = fakeSources();
  const ctx: CampaignCtx = {
    cfg, ledger, sources, pool: examplePool(), llm: { complete: async () => { throw new Error("no model in this test"); } }, log: () => {},
    goal: Goal.parse({ targetRoles: ["Policy Analyst"], remoteOk: true }),
  };
  return { root, ledger, sources, ctx };
}

test("searches dig deeper each run, surface only unseen postings, and retire when covered", async () => {
  const { ledger, sources, ctx } = setup({ exhaustAfterEmptyRuns: 1 });
  ledger.addQuery("himalayas", "policy analyst", "", "user", "");

  const r1 = await gather(ctx, async (o) => o);
  assert.deepEqual(sources.requests, ["policy analyst#1", "policy analyst#2"]);
  assert.equal(r1.fresh, 20);

  const r2 = await gather(ctx, async (o) => o); // page 1 again for new postings, then page 3 (the end)
  assert.deepEqual(sources.requests.slice(2), ["policy analyst#1", "policy analyst#3"]);
  assert.equal(r2.fresh, 6, "one new posting plus the 5 on the last page; nothing seen twice");
  assert.equal(ledger.queries()[0].next_page, 0, "the list has been read to its end");

  const r3 = await gather(ctx, async (o) => o); // only page 1 is re-checked now
  assert.deepEqual(sources.requests.slice(4), ["policy analyst#1"]);
  assert.equal(r3.fresh, 1);
  assert.equal(ledger.queries()[0].status, "active");
});

test("the same posting from two sources is one job, upgraded to the fillable board form", () => {
  const { ledger } = setup();
  assert.equal(ledger.addJobs([mk(1, { company: "Acme, Inc." })], "q:1").fresh, 1);
  const fromBoard = mk(1, { id: "gh1", source: "lever", company: "Acme", autoApplicable: true, applyUrl: "https://jobs.lever.co/acme/1/apply" });
  assert.equal(ledger.addJobs([fromBoard], "b:lever:acme").fresh, 0);
  const row = ledger.get("j1")!;
  assert.equal(row.apply_url, "https://jobs.lever.co/acme/1/apply");
  assert.equal(ledger.job(row).autoApplicable, true);
});

test("exclusions: agent rules need evidence and can't block target roles", () => {
  const { ledger, ctx } = setup();
  ledger.addJobs([1, 2, 3].map((n) => mk(n, { title: `Registered Nurse ${n}` })), "q:1");
  ledger.addJobs([mk(4, { title: "Senior Policy Analyst" })], "q:1");
  for (const id of ["j1", "j2", "j3"]) ledger.setStatus(id, "rejected", { reason: "screened: clinical license required", screened: true });
  ledger.setStatus("j4", "matched", { reason: "screened: strong fit", screened: true });

  const changes = applyPlan(ctx, {
    addQueries: [], retire: [], addCompanies: [], note: "",
    addExclusions: [
      { kind: "title", pattern: "nurse", reason: "needs a license" },
      { kind: "title", pattern: "senior", reason: "too senior" },
      { kind: "title", pattern: "analyst", reason: "nope" },
    ],
  });
  assert.deepEqual(ledger.exclusions().map((e) => e.pattern), ["nurse"]);
  assert.ok(changes.some((c) => c.includes('declined exclusion "senior"')), "a pattern that would block a kept job is declined");
  assert.ok(changes.some((c) => c.includes('declined exclusion "analyst": it would block a target role')));
  assert.ok(matchesExclusion(ledger.exclusions()[0], mk(9, { title: "Travel Nurse" })));
});

test("planner additions are deduped and capped; board discovery is cached", async () => {
  const { ledger, ctx } = setup({ maxNewQueriesPerRun: 2 });
  ledger.addQuery("himalayas", "policy analyst", "", "goal", "");
  applyPlan(ctx, {
    addQueries: [{ query: "Policy  Analyst", why: "" }, { query: "program coordinator", why: "" }, { query: "legislative aide", why: "" }, { query: "grants associate", why: "" }],
    retire: [], addExclusions: [], note: "", addCompanies: [{ name: "Org 3", why: "" }, { name: "Org 7", why: "" }],
  });
  const active = ledger.queries("active").map((q) => q.query);
  assert.ok(active.includes("program coordinator") && active.includes("legislative aide"));
  assert.ok(!active.includes("grants associate"), "capped at 2 per run");

  // Retiring needs evidence: an unjudged search stays; one with 3 screened failures goes.
  const [young, judged] = ledger.queries("active").filter((q) => q.source === "himalayas");
  ledger.db.prepare("UPDATE queries SET runs = 1, fresh = 40, screened = 3, matched = 0 WHERE id = ?").run(judged.id);
  const retired = applyPlan(ctx, { addQueries: [], addExclusions: [], addCompanies: [], note: "", retire: [young.id, judged.id] });
  assert.ok(retired.some((c) => c.startsWith(`kept "${young.query}"`)));
  assert.ok(retired.includes(`-search "${judged.query}"`));

  const found = await discoverBoards(ctx, []);
  assert.deepEqual(found, ["Org 3 (lever:org3)"]);
  assert.equal(ledger.probe("Org 7"), null, "a miss is remembered");
  assert.deepEqual(await discoverBoards(ctx, ["Org 7"]), [], "and not looked up again");
});

test("new searches wait while the screening backlog is full", () => {
  const { ledger, ctx } = setup();
  const plan = { addQueries: [{ query: "program coordinator", why: "" }], retire: [], addExclusions: [], addCompanies: [], note: "" };
  // Postings the free filters haven't judged yet cost nothing to clear, so they never hold a search.
  ledger.addJobs(Array.from({ length: ctx.cfg.matching.maxScreenPerRun * 3 }, (_, i) => mk(i + 1)), "q:1");
  assert.equal(ledger.unscreened(), 0);
  for (const row of ledger.byStatus("discovered")) ledger.setStatus(row.id, "matched", { fit: 10, reason: "keyword match" });
  const held = applyPlan(ctx, plan);
  assert.ok(held[0].startsWith("held 1 new search"));
  assert.equal(ledger.queries("active").length, 0);

  for (const row of ledger.byStatus("matched").slice(0, 5)) ledger.setStatus(row.id, "rejected", { reason: "screened: not a fit", screened: true });
  applyPlan(ctx, plan);
  assert.ok(ledger.queries("active").some((q) => q.query === "program coordinator"));
});

test("a board's own listing claims an aggregator job under a looser title", () => {
  const { ledger } = setup();
  ledger.addJobs([mk(1, { company: "Acme Inc", title: "Data Entry Specialist" })], "q:1");
  ledger.setStatus("j1", "matched", { fit: 80, reason: "screened: good fit", screened: true });
  const board = mk(2, { source: "lever", company: "Acme", title: "Data Entry Specialist (Remote)", url: "https://jobs.lever.co/acme/2", applyUrl: "https://jobs.lever.co/acme/2/apply", autoApplicable: true });
  const other = mk(3, { source: "lever", company: "Acme", title: "Senior Data Entry Specialist", url: "https://jobs.lever.co/acme/3", applyUrl: "https://jobs.lever.co/acme/3/apply", autoApplicable: true });
  assert.equal(ledger.addJobs([board, other], "b:lever:acme").fresh, 1, "only the different job is new");
  const row = ledger.get("j1")!;
  assert.equal(row.apply_url, board.applyUrl);
  assert.equal(ledger.job(row).autoApplicable, true);
});

test("a web lookup moves an aggregator match onto the employer's Workday form", async () => {
  const { ledger, ctx, sources } = setup();
  const wd = "https://acme.wd5.myworkdayjobs.com/en-US/careers/job/Cyber-Intern_R1";
  ledger.addJobs([mk(1, { company: "Acme", title: "Cyber Intern" }), mk(2, { company: "Beta", title: "Fraud Associate" })], "q:1");
  for (const id of ["j1", "j2"]) {
    ledger.setStatus(id, "matched", { fit: 80, reason: "screened: good fit", screened: true });
  }
  const asked: string[] = [];
  sources.lookup = async (company) => (asked.push(company), company === "Acme" ? ["https://example.test/elsewhere", wd] : [wd]);
  sources.posting = async (url, company) => mk(9, { source: "workday", company, title: company === "Acme" ? "Cyber Intern" : "Payroll Clerk", url, applyUrl: `${url}/apply` });

  const found = await discoverBoards(ctx, [], formless(ledger));
  assert.deepEqual(found, ["Acme (workday posting)"]);
  const acme = ledger.get("j1")!;
  assert.equal(acme.status, "matched");
  assert.equal(acme.apply_url, `${wd}/apply`);
  assert.equal(ledger.get("j2")!.status, "matched");
  assert.equal(ledger.job(ledger.get("j2")!).autoApplicable, false, "a posting with a different title is not linked");
  assert.equal(ledger.get("j9"), undefined);

  await discoverBoards(ctx, [], formless(ledger));
  assert.deepEqual(asked.sort(), ["Acme", "Beta"], "each job is looked up once");
});

test("a hiring site that won't answer is tried again, and an employer's Workday site is searched only once on the web", async () => {
  const { ledger, ctx, sources } = setup();
  const site = "https://acme.wd5.myworkdayjobs.com/careers";
  ledger.addJobs([mk(1, { company: "Acme", title: "Cyber Intern" })], "q:1");
  ledger.setStatus("j1", "matched", { fit: 80, reason: "screened: good fit", screened: true });
  let asked = 0;
  sources.lookup = async () => (asked++, [site]);
  sources.posting = async () => { throw new Error("HTTP 429"); };
  assert.deepEqual(await discoverBoards(ctx, [], formless(ledger)), []);
  sources.posting = async (url, company, title) => mk(9, { source: "workday", company, title, url: `${url}/job/${title.replace(/ /g, "-")}`, applyUrl: `${url}/job/${title.replace(/ /g, "-")}/apply` });
  assert.deepEqual(await discoverBoards(ctx, [], formless(ledger)), ["Acme (workday posting)"], "the busy site wasn't recorded as a miss");
  ledger.addJobs([mk(2, { company: "Acme", title: "Fraud Associate" })], "q:1");
  ledger.setStatus("j2", "matched", { fit: 80, reason: "screened: good fit", screened: true });
  await discoverBoards(ctx, [], formless(ledger));
  assert.equal(ledger.get("j2")!.apply_url, `${site}/job/Fraud-Associate/apply`);
  assert.equal(asked, 1, "neither the retry nor the second job at Acme cost another search");
});

test("lookups follow a careers page to its form, name the system they miss, and skip what has no employer at all", async () => {
  const { ledger, ctx, sources } = setup();
  ctx.cfg.campaign.maxLookupsPerRun = 6;
  const titles = ["Cyber Intern", "Records Clerk", "Data Entry Clerk"];
  ledger.addJobs(["Acme", "Beta", "Gamma"].map((company, i) => mk(i + 1, { company, title: titles[i] })), "q:1");
  for (const id of ["j1", "j2", "j3"]) {
    ledger.setStatus(id, "matched", { fit: 80, reason: "screened: good fit", screened: true });
  }
  const wd = "https://acme.wd5.myworkdayjobs.com/en-US/careers/job/Cyber-Intern_R1";
  sources.lookup = async (company) =>
    company === "Acme" ? ["https://careers.acme.example/jobs/123"] : company === "Beta" ? ["https://beta.icims.com/jobs/77/records-clerk/job"] : [];
  sources.page = async (url) => (url.includes("acme.example") ? `<a href="${wd}">Apply now</a>` : "");
  sources.posting = async (url, company) => mk(9, { source: "workday", company, title: "Cyber Intern", url, applyUrl: `${url}/apply` });

  assert.deepEqual(await discoverBoards(ctx, [], formless(ledger)), ["Acme (workday posting)"]);
  assert.equal(ledger.get("j1")!.status, "matched", "followed the careers page to Workday");
  assert.equal(ledger.get("j2")!.status, "matched", "an iCIMS form is kept as a match you can use yourself");
  assert.equal(ledger.get("j3")!.status, "skipped", "nothing online but the aggregator listing");
  assert.match(ledger.get("j3")!.reason!, /no employer posting or careers page/);
  assert.deepEqual(ledger.lookupOutcomes().map((o) => o.outcome).sort(), ["linked to a fillable form", "nothing found online (skipped)", "on icims"]);
});

test("lookups keep only boards Resumetron can fill", () => {
  const text = "See https://boards.greenhouse.io/acme/jobs/1. Also https://www.indeed.com/viewjob?jk=1 and https://jobs.smartrecruiters.com/Acme/2 or https://jobs.ashbyhq.com/acme/3";
  assert.deepEqual(fillableUrls(text), ["https://boards.greenhouse.io/acme/jobs/1", "https://jobs.ashbyhq.com/acme/3"]);
  assert.ok(!employerUrls(text).some((u) => u.includes("indeed.com")), "aggregators are never the employer's posting");
  assert.equal(hiringSystem("https://jobs.smartrecruiters.com/Acme/2"), "smartrecruiters");
  assert.equal(hiringSystem("https://careers-acme.icims.com/jobs/1/job"), "icims");
  assert.equal(hiringSystem("https://acme.zohorecruit.com/jobs/Careers/1"), "zoho");
  assert.equal(hiringSystem("https://www.acme.com/careers"), "employer site");
  assert.deepEqual(fillableUrls("Apply at https://www.careers-page.com/acme/job/L9W8663Y"), ["https://www.careers-page.com/acme/job/L9W8663Y"], "Manatal posts one fillable form per job");
  assert.deepEqual(fillableUrls("https://acme.breezy.hr/p/ab12cd-data-entry and https://acme.breezy.hr/"), ["https://acme.breezy.hr/p/ab12cd-data-entry"], "so does Breezy, per posting");
});

test("a self-service page counts only when the employer's own site links to it, the link naming the job first", async () => {
  const { ledger, ctx, sources } = setup();
  ledger.addJobs([mk(1, { company: "Acme", title: "Data Entry Clerk" })], "q:1");
  ledger.setStatus("j1", "matched", { fit: 80, reason: "screened: good fit", screened: true });
  const others = ["sales-lead", "account-exec", "field-tech", "engineer", "designer"].map((s, i) => `<a href="https://acme.breezy.hr/p/${i}0-${s}">x</a>`).join("");
  const listing = `${others}<a href="https://acme.breezy.hr/p/99-data-entry-clerk">Data Entry Clerk</a>`;
  sources.page = async (url) => (url.includes("breezy") ? listing : "");
  const read: string[] = [];
  sources.posting = async (url, company) => (read.push(url), mk(9, { source: "breezy", company, title: url.includes("data-entry") ? "Data Entry Clerk" : "Other", url, applyUrl: `${url}/apply`, autoApplicable: true }));
  // Found by search alone, or linked from the self-service site itself: anyone could have made it.
  sources.lookup = async () => ["https://acme.breezy.hr/p/99-data-entry-clerk", "https://acme.breezy.hr/"];
  assert.deepEqual(await discoverBoards(ctx, [], formless(ledger)), []);
  assert.deepEqual(read, []);
  ledger.db.exec("DELETE FROM probes");
  sources.lookup = async () => ["https://www.acme.com/careers"];
  sources.page = async () => listing;
  assert.deepEqual(await discoverBoards(ctx, [], formless(ledger)), ["Acme (breezy posting)"]);
  assert.deepEqual(read, ["https://acme.breezy.hr/p/99-data-entry-clerk"]);
  assert.equal(ledger.get("j1")!.status, "matched");
});

test("a self-service page an aggregator points to counts when the site under the employer's name links to it", async () => {
  const { ledger, ctx, sources } = setup();
  const url = "https://acmerobotics.breezy.hr/p/99-data-entry-clerk";
  const asked: string[] = [];
  let html = `<a href="https://acmerobotics.breezy.hr/">Open jobs</a>`;
  sources.page = async (u) => (asked.push(u), html);
  sources.posting = async (u, company) => mk(9, { source: "breezy", company, title: "Data Entry Clerk", url: u, applyUrl: `${u}/apply`, autoApplicable: true });
  const { linkForm } = await import("../src/campaign.ts");
  assert.equal(await linkForm(ctx, { company: "Acme Robotics", title: "Data Entry Clerk" }, [url], []), `form:${url}`);
  assert.deepEqual(asked, ["https://www.acmerobotics.com/careers"]);
  html = `<a href="https://acmerobotics2.breezy.hr/">Open jobs</a>`;
  assert.equal(await linkForm(ctx, { company: "Acme Robotics", title: "Data Entry Clerk" }, [url], []), "miss:breezy");
  // Looked up instead: a real business counts, a doubtful one doesn't, and a search that fails is tried again later.
  const looked = (isReal: () => Promise<boolean>) => linkForm({ ...ctx, isReal }, { company: "Acme Robotics", title: "Data Entry Clerk" }, [url], []);
  assert.equal(await looked(async () => true), `form:${url}`);
  assert.equal(await looked(async () => false), "miss:breezy");
  await assert.rejects(looked(async () => { throw new Error("no answer"); }), /no answer/);
  const pinpoint = "https://acmerobotics.pinpointhq.com/en/postings/1ead82af-3d23-4b57-85f1-faa6ebbd8394";
  assert.equal(await linkForm(ctx, { company: "Acme Robotics", title: "Data Entry Clerk" }, [pinpoint], []), "miss:pinpoint");
  ledger.close();
});

test("each page anyone can open is looked up on its own, within the run's searches, and a doubt stays with the job", async () => {
  const { checkEmployer, checkedEmployer } = await import("../src/employer.ts");
  const { ledger, sources, ctx } = setup({ maxLookupsPerRun: 2 });
  const listing = (n: number) => `https://himalayas.app/companies/org-${n}/jobs/clerk-${n}`;
  const form = (n: number) => `https://org${n}.breezy.hr/p/${n}-clerk`;
  ledger.addJobs([1, 2, 3].map((n) => mk(n, { company: `Org Number ${n}`, title: "Clerk", url: listing(n), applyUrl: listing(n) })), "q:1");
  for (const n of [1, 2, 3]) ledger.setStatus(`j${n}`, "matched", { screened: true, fit: 90 - n });
  let given = 0;
  sources.applyLink = async (url) => (given++, { kind: "link", url: form(Number(url.at(-1))) });
  sources.page = async () => "";
  sources.posting = async (url, company) => mk(80 + Number(url.match(/org(\d)/)![1]), { source: "breezy", company, title: "Clerk", url, applyUrl: `${url}/apply`, autoApplicable: true });
  const looked: string[] = [];
  const checking = { cfg: ctx.cfg, ledger, log: () => {}, meter: (l: any) => l, checker: async (j: Job) => (looked.push(j.applyUrl), j.applyUrl.includes("org2") ? { kind: "unknown" as const, report: "Nothing shows what it does." } : undefined) };
  ctx.isReal = async (j) => { const c = await checkEmployer(checking, j); return Boolean(c && !c.doubt); };
  await discoverBoards(ctx, [], formless(ledger));
  assert.equal(looked.length, 2, "no more searches than the run allows");
  assert.equal(checkedEmployer(ledger, ledger.job(ledger.must("j2")))?.doubt?.report, "Nothing shows what it does.");
  await discoverBoards(ctx, [], formless(ledger));
  assert.deepEqual([looked.length, given], [3, 3], "the third is looked up next time, with the link it was given before");
  // A posting found with the run's last search gets its employer looked up in the same run, or it would start over every time.
  sources.applyLink = undefined;
  ctx.cfg.campaign.maxLookupsPerRun = 1;
  ledger.addJobs([mk(4, { company: "Org Number 4", title: "Clerk" })], "q:1");
  ledger.setStatus("j4", "matched", { screened: true, fit: 80 });
  sources.lookup = async () => [form(4)];
  assert.deepEqual(await discoverBoards(ctx, [], [ledger.job(ledger.must("j4"))]), ["Org Number 4 (breezy posting)"]);
  // The same name on another page is another employer until it's looked up.
  assert.equal(checkedEmployer(ledger, mk(70, { company: "Org Number 1", applyUrl: "https://org1-jobs.breezy.hr/p/1-clerk", autoApplicable: true })), undefined);
});

test("a job already listed on the employer's own board is settled once, whatever the listing calls the employer", async () => {
  const { ledger, sources, ctx } = setup();
  const own = mk(60, { source: "ashby", company: "Harbor.ai", title: "Support Agent", url: "https://jobs.ashbyhq.com/Harbor.ai/60", applyUrl: "https://jobs.ashbyhq.com/Harbor.ai/60/application", autoApplicable: true });
  const listing = "https://himalayas.app/companies/harbor/jobs/support-agent-61";
  ledger.addJobs([own, mk(61, { company: "Harbor", title: "Support Agent", url: listing, applyUrl: listing })], "q:1");
  for (const id of ["j60", "j61"]) ledger.setStatus(id, "matched", { screened: true, fit: 80 });
  sources.employerPosting = async () => own;
  assert.deepEqual(await discoverBoards(ctx, [], [ledger.job(ledger.must("j61"))]), ["Harbor (ashby posting)"]);
  assert.deepEqual([ledger.must("j60").status, ledger.must("j61").status], ["matched", "skipped"]);
  // Not on the list yet: the listing takes the employer's form and keeps its fit.
  const page = "https://himalayas.app/companies/harbor/jobs/billing-clerk-62";
  ledger.addJobs([mk(62, { company: "Harbor", title: "Billing Clerk", url: page, applyUrl: page })], "q:1");
  ledger.setStatus("j62", "matched", { screened: true, fit: 85 });
  const form = "https://jobs.ashbyhq.com/Harbor.ai/63/application";
  sources.employerPosting = async () => mk(63, { source: "ashby", company: "Harbor.ai", title: "Billing Clerk", url: "https://jobs.ashbyhq.com/Harbor.ai/63", applyUrl: form, autoApplicable: true });
  await discoverBoards(ctx, [], [ledger.job(ledger.must("j62"))]);
  assert.deepEqual([ledger.must("j62").status, ledger.must("j62").fit, ledger.job(ledger.must("j62")).applyUrl, ledger.get("j63")], ["matched", 85, form, undefined]);
});

test("retention keeps the workspace bounded", () => {
  const { root, ledger } = setup();
  const ws = workspaceAt(root);
  const cfg = Config.parse({ provider: { type: "openai", model: "x" }, retention: { backlogMax: 5, journalMax: 3, tombstoneDays: 30, packetDays: 7, screenshotsDays: 7, logDays: 7 } });

  ledger.addJobs(Array.from({ length: 12 }, (_, i) => mk(i)), "q:1");
  for (let i = 0; i < 12; i++) ledger.setStatus(`j${i}`, "matched", { fit: i, reason: "keyword match" });
  // Neither a posting the free filters haven't judged nor a job the model screened in ever drops for queue size.
  ledger.addJobs([mk(20), mk(21)], "q:1");
  ledger.setStatus("j21", "matched", { fit: 1, reason: "screened: a credible stretch", screened: true });
  ledger.setStatus("j0", "rejected", { reason: "screened: no", screened: true });
  ledger.db.prepare("UPDATE jobs SET updated_at = '2020-01-01' WHERE id = 'j0'").run();
  ledger.setStatus("j1", "submitted", { reason: "ok" });
  ledger.addJobs([mk(30)], "q:1");
  ledger.setStatus("j30", "rejected", { fit: 70, reason: "screened: breaks a limit", screened: true });
  for (let i = 0; i < 10; i++) ledger.note("run", `entry ${i}`);

  const old = (p: string) => utimesSync(p, new Date("2020-01-01"), new Date("2020-01-01"));
  mkdirSync(join(ws.applications, "preview-old"), { recursive: true });
  old(join(ws.applications, "preview-old"));
  mkdirSync(join(root, "logs"), { recursive: true });
  writeFileSync(join(root, "logs", "run-2020-01-01.log"), "x");
  old(join(root, "logs", "run-2020-01-01.log"));

  const r = prune(ws, ledger, cfg.retention);
  assert.equal(r.deletedJobs, 1, "old rejection deleted");
  assert.equal(r.backlogDropped, 5, "10 waiting, capped at 5");
  assert.deepEqual(ledger.byStatus("matched").filter((x) => !x.screened_at).map((x) => x.fit), [11, 10, 9, 8, 7], "the best are kept");
  assert.equal(ledger.get("j20")!.status, "discovered", "an unjudged posting waits for the free filters");
  assert.equal(ledger.get("j21")!.status, "matched", "a screened match stays");
  assert.equal(ledger.job(ledger.get("j1")!).description, "", "finished jobs drop the posting text");
  assert.notEqual(ledger.job(ledger.get("j30")!).description, "", "a job turned down this week can still be put back");
  assert.ok(ledger.get("j1"), "sent applications stay as history");
  assert.equal(ledger.journal(100).length, 3);
  assert.ok(!existsSync(join(ws.applications, "preview-old")));
  assert.ok(!existsSync(join(root, "logs", "run-2020-01-01.log")));
});

test("an employer found on a system Resumetron can't fill in is searched only once", async () => {
  const { ledger, ctx, sources } = setup();
  let asked = 0;
  sources.lookup = async () => (asked++, ["https://careers-acme.icims.com/jobs/1/clerk/job"]);
  for (const n of [1, 2]) {
    ledger.addJobs([mk(n, { company: "Acme", title: n === 1 ? "Records Clerk" : "Intake Agent" })], "q:1");
    ledger.setStatus(`j${n}`, "matched", { fit: 80, reason: "screened: good fit", screened: true });
    await discoverBoards(ctx, [], formless(ledger));
  }
  assert.equal(asked, 1);
  assert.equal(ledger.lookupOutcomes()[0].n, 2, "both count toward the systems worth supporting");
});

test("Himalayas is asked for the employer's link before any web search, once per job", async () => {
  const { ledger, sources, ctx } = setup();
  const page = (n: number) => `https://himalayas.app/companies/org-${n}/jobs/analyst-${n}`;
  const jobs = [1, 2, 3, 4, 5].map((n) => mk(n, { url: page(n), applyUrl: page(n) }));
  ledger.addJobs(jobs, "q:1");
  for (const [i, j] of jobs.entries()) ledger.setStatus(j.id, "matched", { screened: true, fit: 80 - i });
  const asked: string[] = [];
  const searched: string[] = [];
  let limit = false;
  sources.applyLink = async (url) => {
    asked.push(url);
    if (url === page(1)) return { kind: "link", url: "https://jobs.lever.co/org1/abc/apply" };
    if (url === page(2)) return { kind: "closed" };
    if (url === page(3)) return { kind: "link", url: "https://org3.example.test/apply/7" };
    if (url === page(4)) return { kind: "link", url: "https://jobs.lever.co/org4/gone" };
    if (limit) return { kind: "questions" };
    throw new Error("Daily limit of 50 links reached");
  };
  sources.opening = async (url, _company, title) => {
    if (url.endsWith("gone")) throw new Error("HTTP 404 from api.lever.co");
    return url.includes("org1") ? mk(90, { source: "lever", company: "org1", title, url, applyUrl: url, autoApplicable: true }) : null;
  };
  sources.lookup = async (company) => (searched.push(company), []);

  await discoverBoards(ctx, [], formless(ledger));
  assert.equal(ledger.job(ledger.must("j1")).applyUrl, "https://jobs.lever.co/org1/abc/apply", "the job goes out on the employer's own form");
  assert.equal(ledger.must("j1").status, "matched");
  const own = "https://jobs.lever.co/org1/abc/apply";
  assert.equal(ledger.addJobs([mk(91, { source: "lever", company: "org-one-llc", title: "Analyst One", url: `${own}?src=index`, applyUrl: own, autoApplicable: true })], "index").fresh, 0, "the same form under another company name is the same job");
  assert.equal(ledger.must("j2").status, "skipped");
  assert.equal(screenOf(ledger.must("j3")).employerUrl, "https://org3.example.test/apply/7", "a form it can't fill in is one click away for the person");
  assert.equal(ledger.must("j4").status, "skipped", "the employer took it down");
  assert.deepEqual(searched, ["Org 5"], "only a job Himalayas gave no answer for is searched for");

  // The employer's own listing was once cleared out unread: that's no reason to drop the job.
  ledger.addJobs([mk(6, { url: page(6), applyUrl: page(6) }), mk(91, { source: "lever", company: "Six Holdings", title: "Other words", url: "https://jobs.lever.co/six/1", applyUrl: "https://jobs.lever.co/six/1/apply", autoApplicable: true })], "q:1");
  ledger.setStatus("j6", "matched", { screened: true, fit: 80 });
  ledger.setStatus("j91", "rejected", { reason: NO_ROOM });
  const { applyLink, opening } = sources;
  sources.applyLink = async () => ({ kind: "link", url: "https://jobs.lever.co/six/1/apply" });
  sources.opening = async () => ledger.job(ledger.must("j91"));
  await discoverBoards(ctx, [], [ledger.job(ledger.must("j6"))]);
  assert.deepEqual([ledger.must("j6").status, ledger.job(ledger.must("j6")).applyUrl], ["matched", "https://jobs.lever.co/six/1/apply"]);
  Object.assign(sources, { applyLink, opening });

  limit = true;
  ledger.setStatus("j5", "matched", { screened: true, fit: 80, force: true });
  await discoverBoards(ctx, [], formless(ledger));
  assert.deepEqual(asked.filter((u) => u !== page(5)).length, 4, "nobody is asked about twice");
  assert.equal(asked.filter((u) => u === page(5)).length, 2, "except where the limit got in the way");

  // A web search costs a lot, so a weaker match gets only the free question.
  ledger.addJobs([mk(7, { url: page(7), applyUrl: page(7) })], "q:1");
  ledger.setStatus("j7", "matched", { screened: true, fit: 55 });
  searched.length = 0;
  await discoverBoards(ctx, [], [ledger.job(ledger.must("j7"))], 3, 60);
  assert.equal(asked.at(-1), page(7));
  assert.deepEqual(searched, []);
});

test("Himalayas's reply is read for its link, and anything unknown stops the asking", () => {
  assert.deepEqual(readApplyLink("\u{1F517} **Apply:** https://jobs.lever.co/acme/1/apply\n\nThe job is in the tracker"), { kind: "link", url: "https://jobs.lever.co/acme/1/apply" });
  assert.deepEqual(readApplyLink("No application link found for 'acme/clerk'. The job may have closed."), { kind: "closed" });
  assert.deepEqual(readApplyLink("This job has screening questions. Answer them first."), { kind: "questions" });
  assert.throws(() => readApplyLink("You have used today's 50 apply links."), /50 apply links/);
});

test("a board that asks for fewer requests is kept, and Workday's other boards aren't asked", async () => {
  const { ledger, sources, ctx } = setup({ boardSweepHours: 0 });
  for (const t of ["a", "b"]) ledger.addBoard("workday", `${t}/wd1/jobs`, `Employer ${t}`, "user");
  ledger.addBoard("lever", "acme", "Acme", "user");
  const asked: string[] = [];
  sources.sweep = async (ats: string, token: string) => {
    asked.push(`${ats}:${token}`);
    throw new HttpError(429, "x.example");
  };
  for (let run = 1; run <= 4; run++) await gather(ctx, async (o) => o);
  assert.equal(asked.filter((b) => b.startsWith("workday")).length, 1);
  assert.equal(asked.filter((b) => b.startsWith("lever")).length, 4);
  assert.equal(ledger.boards("active").length, 3);
});

test("an employer in a job alert that the index doesn't list has its own board looked for", async () => {
  const { addAlerts, probeLater } = await import("../src/campaign.ts");
  const { ledger, sources, ctx } = setup();
  sources.employerPosting = async (company) => { if (company === "Later Co") throw new Error("its site is left alone for now"); return null; };
  assert.equal(await addAlerts(ctx, [{ title: "Clerk", company: "Civic Trust" }, { title: "Clerk", company: "Later Co" }]), 0);
  assert.deepEqual(JSON.parse(ledger.meta("pendingCompanies")!), ["Civic Trust"]);
  assert.deepEqual(JSON.parse(ledger.meta("waitingAlerts")!), [{ title: "Clerk", company: "Later Co" }]);
  // Many alerts never push out what the planner asked for, and a company looked up before isn't put in line again.
  probeLater(ledger, ["Planned Co"], true);
  ledger.setProbe("Done Co", null);
  probeLater(ledger, ["Done Co", ...Array.from({ length: 60 }, (_, i) => `Alert ${i}`)]);
  const line = JSON.parse(ledger.meta("pendingCompanies")!);
  assert.deepEqual([line.length, line[0], line.includes("Done Co")], [50, "Planned Co", false]);
});

test("an employer's posting that has to wait isn't searched for on the web meanwhile", async () => {
  const { ledger, sources, ctx } = setup();
  const listing = { id: "w1", source: "himalayas", company: "Civic Trust", title: "Policy Analyst", location: "Remote", remote: true, url: "https://x.example/1", applyUrl: "https://x.example/1", description: "Policy.", autoApplicable: false };
  ledger.addJobs([listing], "q:1");
  ledger.setStatus("w1", "matched", { fit: 90, screened: true });
  let searched = 0;
  sources.lookup = async () => (searched++, []);
  sources.employerPosting = async () => { throw new Error("its site is left alone for now"); };
  await discoverBoards(ctx, [], [ledger.job(ledger.get("w1")!)]);
  assert.equal(searched, 0);
  sources.employerPosting = async () => null;
  await discoverBoards(ctx, [], [ledger.job(ledger.get("w1")!)]);
  assert.equal(searched, 1);
});

test("a refusal partway through a Workday board rests the others too", async () => {
  const { ledger, sources, ctx } = setup({ boardSweepHours: 0 });
  for (const t of ["a", "b"]) ledger.addBoard("workday", `${t}/wd1/jobs`, `Employer ${t}`, "user");
  let asked = 0;
  sources.sweep = async (_ats, _token, _company, _keep, refused) => {
    asked++;
    refused!(new HttpError(429, "x.example"));
    return [];
  };
  await gather(ctx, async (o) => o);
  assert.equal(asked, 1);
});

test("a LinkedIn alert whose site has to wait is kept for a later run", async () => {
  const { sources, ctx } = setup();
  sources.employerPosting = async () => { throw new Error("its site is left alone for now"); };
  assert.equal(await addAlerts(ctx, [{ title: "Policy Analyst", company: "Civic Trust" }]), 0);
  sources.employerPosting = async (company, title) => ({ id: "w1", source: "workday", company, title, location: "Remote", remote: true, url: "https://x.example/1", applyUrl: "https://x.example/1", description: "Policy.", autoApplicable: false });
  assert.equal(await addAlerts(ctx, []), 1);
  assert.equal(ctx.ledger.meta("waitingAlerts"), "[]");
});

test("checking whether a Workday job is still open asks Workday nothing", async () => {
  const real = globalThis.fetch;
  let asked = 0;
  globalThis.fetch = async () => (asked++, new Response("ok"));
  try {
    const live = await checkLiveness({ url: "https://x.example/1", applyUrl: "https://acme.wd1.myworkdayjobs.com/jobs/job/Policy-Aide_R1" } as Job);
    assert.equal(live.state, "unknown");
    assert.equal(asked, 0);
  } finally {
    globalThis.fetch = real;
  }
});

test("Workday gets one search every two days however long applications wait there, and never during a pause", () => {
  const { ledger } = setup();
  const past = new Date(Date.now() - 1000).toISOString();
  assert.equal(takesWorkdayTurn(ledger), false, "waiting applications go first");
  ledger.setMeta("workdaySearchAt", past);
  ledger.setMeta("workdayPausedUntil", new Date(Date.now() + 60_000).toISOString());
  assert.equal(takesWorkdayTurn(ledger), false);
  ledger.setMeta("workdayPausedUntil", past);
  assert.equal(takesWorkdayTurn(ledger), true);
  assert.equal(takesWorkdayTurn(ledger), false);
});

test("a human check on Workday hands over what waits there, whatever stage it is at, within the limit per employer", () => {
  const { ledger, ctx } = setup();
  const form = "https://acme.wd1.myworkdayjobs.com/jobs/job/Policy-Aide_R1";
  const ask = () => workdayAnswered(ledger, form, { status: "needs_human", stop: "human_check" }, 50);
  const daysPaused = () => Math.round((Date.parse(ledger.meta("workdayPausedUntil")!) - Date.now()) / 86_400_000);
  ledger.addJobs([mk(1, { applyUrl: form }), mk(2, { applyUrl: `${form}2`, company: "Org 1" }), mk(3, { applyUrl: `${form}3`, company: "Org 1" }), mk(4)], "b:1");
  for (const id of ["j1", "j2", "j3", "j4"]) ledger.setStatus(id, "matched", { fit: 90, screened: true });
  ledger.setStatus("j1", "ready", {});
  assert.equal(ask(), 3);
  assert.equal(daysPaused(), 1);
  assert.deepEqual(["j1", "j2", "j4"].map((id) => ledger.get(id)!.status), ["needs_human", "needs_human", "matched"]);
  assert.equal(matchesWaiting(ledger, ctx.cfg, "broad").person.length, ctx.cfg.quota.maxPerCompanyPer30Days);
  assert.equal(ask(), 0);
  assert.equal(daysPaused(), 2);
  workdayAnswered(ledger, form, { status: "submitted" }, 50);
  ledger.setMeta("workdayPausedUntil", "");
  ask();
  assert.equal(daysPaused(), 1, "an application that went through starts the count again");
});

test("a hiring system that keeps asking for a person goes last, by what happened to earlier applications", () => {
  const { ledger, ctx } = setup();
  const strict = (n: number) => `https://jobs.ashbyhq.com/org${n}/${n}/application`;
  const open = (n: number) => `https://job-boards.greenhouse.io/org${n}/jobs/${n}`;
  ledger.addJobs(Array.from({ length: 20 }, (_, i) => mk(i, { applyUrl: i < 10 ? strict(i) : open(i), autoApplicable: true })), "b:1");
  const stop = (i: number) => ledger.setStatus(`j${i}`, "needs_human", { reason: "the site asked for a human check with a CAPTCHA", stop: "human_check", force: true });
  for (let i = 0; i < 7; i++) stop(i);
  assert.equal(needsPerson(ledger)(strict(99)), false, "too few to tell");
  stop(7);
  ledger.setStatus("j10", "submitted", { force: true });
  assert.equal(needsPerson(ledger)(strict(99)), true);
  assert.equal(needsPerson(ledger)(open(99)), false);
  for (const id of ["j8", "j11"]) ledger.setStatus(id, "matched", { fit: 90, screened: true });
  assert.deepEqual(matchesWaiting(ledger, ctx.cfg, "broad").queued.map((r) => r.id), ["j11"]);
  for (const id of ["j0", "j1", "j2", "j3"]) ledger.setStatus(id, "submitted");
  assert.equal(needsPerson(ledger)(strict(99)), true, "the ones a person finished still asked for one");
  ledger.addJobs([20, 21, 22, 23].map((i) => mk(i, { applyUrl: strict(i) })), "b:1");
  for (const id of ["j8", "j9", "j20", "j21"]) ledger.setStatus(id, "submitted", { force: true });
  assert.equal(needsPerson(ledger)(strict(99)), false, "once enough go through, they count again");
});
