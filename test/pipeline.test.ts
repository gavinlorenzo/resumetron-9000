import { checkEmployer, checkedEmployer, trustEmployer } from "../src/employer.ts";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { BrowserHost } from "../src/browser.ts";
import { Config } from "../src/config.ts";
import { Ledger, NO_ROOM, screenOf } from "../src/ledger.ts";
import { meter } from "../src/llm/index.ts";
import type { Ctx } from "../src/context.ts";
import { run } from "../src/pipeline.ts";
import type { InboundMessage, OutboundMessage } from "../src/mailbox.ts";
import { matchesWaiting } from "../src/sendable.ts";
import { verified } from "../src/outreach.ts";
import { answerQuestion, openQuestions } from "../src/questions.ts";
import { Contact, Goal, type Job } from "../src/schema.ts";
import { safeFileName } from "../src/util.ts";
import { loadAnswers, workspaceAt, writeYaml } from "../src/workspace.ts";
import type { Llm } from "../src/llm/index.ts";
import { type FakeBoard, examplePool, fakeBoard, mockLlm } from "./helpers.ts";

let board: FakeBoard;
let browser: BrowserHost;
const dirs: string[] = [];
const ledgers: Ledger[] = [];

before(async () => {
  board = await fakeBoard();
  browser = new BrowserHost({ headless: true });
});
after(async () => {
  await browser.close();
  await board.close();
  for (const l of ledgers) l.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const job = (n: number, title: string, extra: Partial<Job> = {}): Job => ({
  id: `job${n}`,
  source: "test",
  company: `Civic Org ${n}`,
  title,
  location: "Springfield, IL",
  remote: false,
  url: `${board.url}/jobs/${n}`,
  applyUrl: `${board.url}/apply/${n}`,
  description: "Research local government policy, write briefing memos, and support community engagement programs.",
  postedAt: new Date().toISOString(),
  autoApplicable: true,
  ...extra,
});

function makeCtx(over: { submit: "review" | "auto"; maxPerRun?: number; answers?: { match: string; answer: string }[] }) {
  const root = mkdtempSync(join(tmpdir(), "rt-"));
  dirs.push(root);
  const ws = workspaceAt(root);
  const pool = examplePool();
  const llm = mockLlm(pool);
  const ledger = new Ledger(join(root, "ledger.db"));
  ledgers.push(ledger);
  const cfg = Config.parse({
    provider: { type: "openai", model: "test" },
    submit: over.submit,
    quota: { maxPerRun: over.maxPerRun ?? 5, minDelaySeconds: 0 },
  });
  const jobs = [
    job(1, "Policy Analyst", { description: "Research local government policy, write briefing memos, and support community engagement programs. Please include a cover letter." }),
    job(2, "Program Coordinator, Community Engagement"),
    job(3, "Senior Director of Policy"), // excluded by title
    job(4, "Software Engineer"), // excluded by title
    job(5, "Policy Analyst", { company: "Faraway Agency", location: "Juneau, AK" }), // location
  ];
  const ctx: Ctx = {
    ws,
    cfg,
    pool,
    goal: Goal.parse({
      summary: "Entry-level policy analyst",
      targetRoles: ["Policy Analyst", "Program Coordinator"],
      titleExclude: ["Senior", "Director", "Engineer"],
      keywords: ["policy", "research", "government", "community", "briefing"],
      locations: ["Springfield"],
    }),
    bank: {
      answers: over.answers ?? [
        { match: "authorized to work", answer: "Yes" },
        { match: "sponsorship", answer: "No" },
        { match: "privacy policy", answer: "Yes" },
      ],
    },
    standards: [],
    ledger,
    llm: meter(1_000_000, (p, u) => ledger.recordUsage(p, u))(llm),
      meter: (m) => m,
    browser,
    log: () => {},
    sources: {
      sweep: async () => jobs,
      search: async () => ({ jobs: [], more: false }),
      findBoard: async () => null,
    },
  };
  ctx.goal.companies = [{ ats: "greenhouse", token: "civic" }];
  ctx.cfg.campaign.planner = false;
  ctx.cfg.campaign.boardSweepHours = 0;
  return { ctx, llm, ledger };
}

test("a score close to the bar is the average of two readings", async () => {
  const { ctx, llm, ledger } = makeCtx({ submit: "auto" });
  ctx.goal.breadth = "focused"; // a bar of 70
  const answer = llm.complete;
  let reading = 0;
  llm.complete = async (req) => {
    if (req.purpose !== "screen") return answer(req);
    reading++;
    const postings = [...req.messages[0].content.matchAll(/<posting n="(\d+)">\nCompany: (.+)/g)].map(([, n, company]) => {
      const rate = reading === 1 ? 0.67 : company === "Civic Org 1" ? 0.75 : 0.69;
      return { n: Number(n), factors: { requirements: rate, experience: rate, education: rate, domain: rate, goals: rate }, reason: "a stretch", gaps: [], strengths: [] };
    });
    return { text: JSON.stringify({ postings }), usage: { input: 1, output: 1, cached: 0 } };
  };
  await run(ctx, { dryRun: true });
  assert.equal(reading, 2, "both close calls share one more call");
  assert.deepEqual([ledger.must("job1").fit, ledger.must("job1").status], [71, "ready"]);
  assert.deepEqual([ledger.must("job2").fit, ledger.must("job2").status], [68, "rejected"]);
});

test("auto mode: filters, tailors, fills, submits, and records the result", async () => {
  const before = board.submissions.length;
  const { ctx, llm, ledger } = makeCtx({ submit: "auto" });
  const tally = await run(ctx);
  assert.equal(tally.submitted, 2);
  assert.equal(board.submissions.length - before, 2);

  // Only the posting that asked for a cover letter gets one; the other form's optional upload stays empty.
  const both = board.submissions.slice(before);
  assert.equal(both.filter((b) => /filename="Jordan_Rivera_Cover_Letter\.pdf"/.test(b)).length, 1);
  const posted = both.find((b) => /filename="Jordan_Rivera_Cover_Letter\.pdf"/.test(b))!;
  assert.match(posted, /name="first_name"\r\n\r\nJordan/);
  assert.match(posted, /name="email"\r\n\r\njordan\.rivera@example\.com/);
  assert.match(posted, /name="auth"\r\n\r\nYes/);
  assert.match(posted, /name="sponsor"\r\n\r\nno/);
  assert.match(posted, /filename="Jordan_Rivera_Resume\.pdf"/);
  assert.match(posted, /name="website_hp"\r\n\r\n\r\n/, "honeypot stays empty");
  assert.doesNotMatch(posted, /name="gender"\r\n\r\n\w/, "optional demographic question left blank");

  const rows = ledger.byStatus("rejected").map((r) => r.reason);
  assert.equal(rows.length, 3);

  // The model never saw the sensitive questions.
  const formPrompts = llm.calls.filter((c) => c.purpose === "form").map((c) => c.messages[0].content).join();
  assert.doesNotMatch(formPrompts, /authorized|sponsorship|Gender|privacy/i);

  // The fabricated cover letter sentence was removed before rendering.
  const sub = ledger.byStatus("submitted").find((r) => r.id === "job1")!;
  const packet = JSON.parse(readFileSync(join(sub.packet_dir!, "packet.json"), "utf8"));
  assert.equal(packet.guard.removedCoverSentences.length, 1);
  assert.match(packet.guard.removedCoverSentences[0], /Pulitzer/);
  assert.ok(packet.cover, "cover check recorded");

  // A second run finds nothing new and applies to nothing twice.
  const again = await run(ctx);
  assert.equal(again.new, 0);
  assert.equal(again.submitted ?? 0, 0);
  ledger.close();
});

test("review mode prepares and pre-fills but never submits", async () => {
  const before = board.submissions.length;
  const { ctx, ledger } = makeCtx({ submit: "review", maxPerRun: 1 });
  const tally = await run(ctx);
  assert.equal(tally.ready, 1, "maxPerRun caps preparation");
  assert.equal(board.submissions.length, before);
  const ready = ledger.byStatus("ready")[0];
  assert.ok(existsSync(join(ready.packet_dir!, "form-filled.png")));
  ledger.close();
});

test("email-only postings are applied to by email, and replies come back as outcomes on the right track", async () => {
  const { ctx, ledger } = makeCtx({ submit: "auto", maxPerRun: 5 });
  const sent: OutboundMessage[] = [];
  const inbox: InboundMessage[] = [];
  ctx.cfg.email = { provider: "custom", address: "jordan@example.com", passwordEnv: "X", send: true, enterCodes: false, maxPerSync: 50 };
  ctx.mailbox = {
    fetchHeaders: async (after) => inbox.filter((m) => m.uid > after).map((m) => ({ ...m, text: "" })),
    fetchText: async (uids) => new Map(inbox.filter((m) => uids.includes(m.uid)).map((m) => [m.uid, m.text])),
    send: async (m) => (sent.push(m), "<app-1@example.com>"),
    verify: async () => {},
  };
  const emailJob = job(9, "Policy Analyst", {
    company: "Town of Example",
    autoApplicable: false,
    description: "Research local government policy and write briefing memos. To apply, send your resume and cover letter to hiring@townofexample.gov.",
  });
  ctx.sources!.sweep = async () => [emailJob];

  await run(ctx);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, "hiring@townofexample.gov");
  assert.deepEqual(sent[0].attachments.map((a) => a.split(/[\\/]/).pop()), ["Jordan_Rivera_Resume.pdf", "Jordan_Rivera_Cover_Letter.pdf"]);
  assert.match(sent[0].text, /Town of Example/);
  const row = ledger.get("job9")!;
  assert.equal(row.status, "submitted");
  assert.equal(row.channel, "email");
  assert.equal(row.track_id, 1, "screening placed it on a strategy track");
  assert.equal(ledger.tracks().length, 2, "the opening hypotheses were created on the first run");

  inbox.push({ uid: 1, messageId: "<r1>", inReplyTo: ["<app-1@example.com>"], from: "clerk@townofexample.gov", subject: "Re: Application", date: "", text: "Thanks Jordan, can we schedule an interview next week? Please send your availability." });
  await run(ctx);
  assert.equal(ledger.get("job9")!.outcome, "interview");
  ledger.close();
});

test("missing standing answers park the application for a human", async () => {
  const before = board.submissions.length;
  const { ctx, ledger } = makeCtx({ submit: "auto", maxPerRun: 1, answers: [] });
  const tally = await run(ctx);
  assert.equal(tally.needs_human, 2, "a form that can't be finished doesn't use up the run's one application");
  assert.equal(board.submissions.length, before);
  const row = ledger.byStatus("needs_human")[0];
  assert.match(row.reason!, /authorized to work/);
  assert.match(row.reason!, /sponsorship/);
  ledger.close();
});

test("with today's applications used up, waiting forms are read so their questions come early", async () => {
  const full = async (answers?: []) => {
    const { ctx, ledger } = makeCtx({ submit: "auto", ...(answers && { answers }) });
    ctx.cfg.quota.maxPerDay = 0;
    const before = board.submissions.length;
    ledger.addJobs([job(1, "Policy Analyst")], "board:test");
    ledger.setStatus("job1", "matched", { fit: 80 });
    ledger.db.prepare("UPDATE jobs SET screened_at = ? WHERE id = 'job1'").run(new Date().toISOString());
    await run(ctx);
    assert.equal(board.submissions.length, before, "nothing is sent");
    return ledger.must("job1");
  };
  const unanswered = await full([]);
  assert.equal(unanswered.status, "needs_human");
  assert.match(unanswered.reason!, /authorized to work/);
  const answered = await full();
  assert.equal(answered.status, "matched");
  assert.equal(screenOf(answered).formRead, "essays", "its essay is written with the resume, so the form isn't finished yet");
});

test("a finished application waiting to go out doesn't hold up its own sending", async () => {
  const { ctx, ledger } = makeCtx({ submit: "auto" });
  ctx.cfg.quota.maxPerDay = 1;
  ctx.sources!.sweep = async () => []; // so nothing else competes for the one place
  ledger.addJobs([job(1, "Policy Analyst")], "board:test");
  ledger.setStatus("job1", "matched", { fit: 80, screened: true });
  ledger.setStatus("job1", "ready");
  assert.deepEqual([ledger.usedToday("auto"), ledger.usedToday("review")], [0, 1]);
  await run(ctx);
  assert.equal(ledger.must("job1").status, "submitted");
  assert.equal(ledger.usedToday("auto"), 1);
  ledger.close();
});

test("a trial run ends with a resume to look at, even when every form has a question only you can answer", async () => {
  const { ctx, ledger } = makeCtx({ submit: "auto", answers: [] });
  const before = board.submissions.length;
  await run(ctx, { dryRun: true });
  const waiting = ledger.byStatus("needs_human");
  assert.ok(waiting.length >= 1);
  assert.equal(waiting.filter((r) => existsSync(join(r.packet_dir!, `${safeFileName(ctx.pool.contact.name)}_Resume.pdf`))).length, 1, "one resume, for the best match");
  assert.equal(board.submissions.length, before);
  assert.ok(openQuestions(ledger).length, "its questions are still asked");
});

test("a provider outage stops the run and leaves every job where it was", async () => {
  const before = board.submissions.length;
  const { ctx, llm, ledger } = makeCtx({ submit: "auto" });
  // The subscription runs out after screening: every call from then on fails, the probe included.
  let down = false;
  const failing = (purpose: string) => {
    if (purpose === "tailor") down = true;
    if (down) throw new Error("provider command exited 1: ");
  };
  ctx.llm = { complete: async (req) => (failing(req.purpose), llm.complete(req)) };
  const tally = await run(ctx);
  assert.equal(tally.needs_human, undefined, "nothing is handed to the user");
  assert.equal(board.submissions.length, before);
  const waiting = ledger.byStatus("matched").filter((r) => r.screened_at);
  assert.equal(waiting.length, 2, "both screened matches still wait to be prepared");

  down = false;
  ctx.llm = llm;
  const again = await run(ctx);
  assert.equal(again.submitted, 2, "the next run picks up where the outage stopped");
  ledger.close();
});

test("a failure with one job still parks that job when the provider is answering", async () => {
  const { ctx, llm, ledger } = makeCtx({ submit: "auto" });
  ctx.llm = {
      complete: async (req) => {
        if (req.purpose === "tailor" && req.messages[0].content.includes("Program Coordinator")) throw new Error("no JSON found in model reply");
        return llm.complete(req);
      },
    };
  const tally = await run(ctx);
  assert.equal(tally.submitted, 1);
  assert.equal(tally.needs_human, 1);
  assert.match(ledger.get("job2")!.reason!, /preparation error/);
  ledger.close();
});

test("matches without an employer form never use the day's applications; they are kept for you", async () => {
  const before = board.submissions.length;
  const { ctx, ledger } = makeCtx({ submit: "auto", maxPerRun: 1 });
  ctx.sources!.sweep = async () => [
    job(6, "Policy Analyst", { company: "Listing Org", autoApplicable: false, applyUrl: "https://aggregator.example/6" }),
    job(2, "Program Coordinator, Community Engagement"),
  ];
  const tally = await run(ctx);
  assert.equal(tally.submitted, 1);
  assert.equal(board.submissions.length - before, 1);
  assert.equal(ledger.get("job2")?.status, "submitted");
  const { yours } = matchesWaiting(ledger, ctx.cfg, ctx.goal.breadth);
  assert.deepEqual(yours.map((r) => r.id), ["job6"]);
  assert.equal(yours[0].packet_dir, null, "nothing was written for a job that can't be sent");
  ledger.close();
});

test("one answer releases every application that was waiting on the question", async () => {
  const before = board.submissions.length;
  const { ctx, llm, ledger } = makeCtx({ submit: "auto", answers: [{ match: "authorized to work", answer: "Yes" }, { match: "privacy policy", answer: "Yes" }] });
  await run(ctx);
  assert.equal(board.submissions.length, before);
  assert.equal(llm.calls.filter((c) => c.purpose === "tailor").length, 0, "no resume is written for a form that can't be finished");
  const [q, ...rest] = openQuestions(ledger);
  assert.equal(rest.length, 0);
  assert.match(q.label, /sponsorship/);
  assert.equal(q.jobs.length, 2);
  assert.equal(q.finishes, 2);
  writeYaml(ctx.ws.answers, ctx.bank);
  answerQuestion(ctx.ws, ledger, q, "No");
  ctx.bank = loadAnswers(ctx.ws);
  const tally = await run(ctx);
  assert.equal(tally.submitted, 2);
  ledger.close();
});

test("an employer blocked after its job was matched or prepared gets nothing", async () => {
  const { ctx, ledger } = makeCtx({ submit: "review", maxPerRun: 1 });
  await run(ctx);
  const waiting = [...ledger.byStatus("ready"), ...ledger.byStatus("matched")];
  assert.ok(waiting.length > 0);
  ctx.goal.blockedCompanies = waiting.map((r) => `${r.company} Holdings, Inc.`);
  ctx.sources!.sweep = async () => [];
  await run(ctx);
  for (const r of waiting) assert.deepEqual([ledger.get(r.id)!.status, ledger.get(r.id)!.reason], ["rejected", "blocked company"]);
  ledger.close();
});

test("a page that thanks them but wants something more is not a sent application", async () => {
  const { checkConfirmation } = await import("../src/apply.ts");
  const says = (received: boolean, stillToDo: string | null) => ({ complete: async () => ({ text: JSON.stringify({ received, stillToDo }), usage: { input: 1, output: 1 } }) }) as unknown as Llm;
  const sent = { outcome: "submitted" as const, detail: "confirmation page recognized", said: "Thank you for applying. Part 1 of 2 complete." };
  assert.equal((await checkConfirmation(says(true, null), sent)).outcome, "submitted");
  assert.deepEqual(await checkConfirmation(says(true, "Part 1 of 2 complete."), sent), { outcome: "unconfirmed", detail: 'the site said: "Part 1 of 2 complete."' });
  assert.equal((await checkConfirmation(says(false, null), sent)).outcome, "unconfirmed");
  const away = { complete: async () => { throw new Error("no answer"); } } as unknown as Llm;
  assert.equal((await checkConfirmation(away, sent)).outcome, "unconfirmed", "nobody could check it");
});

test("an employer is looked up once before it gets anything about the person, and a report holds its applications", async () => {
  for (const submit of ["auto", "review"] as const) {
    const { ctx, ledger } = makeCtx({ submit, maxPerRun: 1 });
    const { sweep } = ctx.sources!;
    ctx.sources!.sweep = async (...a) => (await sweep(...a)).map((j) => ({ ...j, remote: true }));
    const done = () => [...ledger.byStatus("submitted"), ...ledger.byStatus("ready")];
    const asked: string[] = [];
    ctx.checker = async (job) => {
      if (job.company !== "Corner Shop") assert.equal(done().length, 0, "nothing has gone out yet");
      asked.push(job.company);
      return asked.length === 1 ? { kind: "fake", report: "A page describes fake jobs under this name." } : undefined;
    };
    await run(ctx);
    const [held] = ledger.byStatus("needs_human");
    assert.match(held.reason!, /^this employer may be a fake\. If you know it's real: resumetron apply \w+ \(A page describes fake jobs under this name\.\)$/);
    assert.equal(done().length, 1, "the next one goes out in its place");
    const job = ledger.job(held);
    assert.equal(checkedEmployer(ledger, job)?.doubt?.kind, "fake", "its other jobs are held without another search");
    assert.equal(checkedEmployer(ledger, { ...job, applyUrl: "https://elsewhere.example/1" }), undefined, "the same name on another site is looked up by itself");
    const onSite = { ...job, company: "Corner Shop", remote: false };
    const before = asked.length;
    await checkEmployer(ctx, onSite);
    assert.equal(asked.length, before, "an on-site job isn't looked up");
    await checkEmployer(ctx, { ...onSite, applyUrl: "https://corner-shop.breezy.hr/p/1a2b-front-desk/apply" }).catch(() => {});
    assert.equal(checkedEmployer(ledger, { ...onSite, applyUrl: "https://corner-shop.breezy.hr/p/1a2b-front-desk/apply" }) !== undefined, true, "unless anyone could have opened its page");
    trustEmployer(ledger, job);
    assert.equal(checkedEmployer(ledger, job)?.doubt, undefined, "once the person has sent one, the others go too");
    assert.equal(ledger.must(held.id).status, "matched", "and the ones already held");
    assert.equal(new Set(asked).size, asked.length);
    ledger.close();
  }
});

test("after a promising application: a note to a published address, a summary to forward, and follow-ups that stop on a reply", async () => {
  const { ctx, ledger } = makeCtx({ submit: "auto", maxPerRun: 1 });
  const sent: OutboundMessage[] = [];
  const inbox: InboundMessage[] = [];
  ctx.cfg.email = { provider: "custom", address: "jordan@example.com", passwordEnv: "X", send: true, enterCodes: false, maxPerSync: 50 };
  ctx.mailbox = {
    fetchHeaders: async (after) => inbox.filter((m) => m.uid > after),
    fetchText: async (uids) => new Map(inbox.filter((m) => uids.includes(m.uid)).map((m) => [m.uid, m.text])),
    send: async (m) => (sent.push(m), `<m${sent.length}@example.com>`),
    verify: async () => {},
  };
  ctx.researcher = async () => ({
    contacts: [{ name: "Ada Park", title: "Policy Director", email: "ada@civic.example.org", linkedin: "https://www.linkedin.com/in/adapark" }, { name: "Lee Moss", title: "Recruiter", phone: "555-010-2222" }],
    channels: [{ label: "City job board", url: "https://jobs.example.org/1" }],
  });
  await run(ctx);
  assert.deepEqual(sent.map((m) => m.to), ["ada@civic.example.org"], "an application already sent needs no email of its own");
  assert.match(sent[0].attachments[0], /Resume\.pdf$/);
  assert.doesNotMatch(sent[0].text, /Nobel/, "an unsupported claim is cut");
  assert.match(sent[0].text, /^Hello Ada,\n\nI'm writing about my application for the [A-Z][^.]+ position\. I just/, "and the email still says what it is about");
  assert.match(sent[0].text, /convenient\.\n\nBest regards,\nJordan Rivera/, "the software signs it, whatever the model wrote");

  ctx.sources!.sweep = async () => [];
  ctx.cfg.quota.maxPerDay = 0;
  await run(ctx);
  assert.equal(sent.length, 1, "nothing is sent twice");

  const sentDaysAgo = (d: number) => ledger.db.prepare("UPDATE jobs SET submitted_at = ? WHERE status = 'submitted'").run(new Date(Date.now() - d * 86_400_000).toISOString());
  sentDaysAgo(8);
  await run(ctx);
  assert.equal(sent.length, 1, "someone written to today isn't followed up with today, however old the application is");
  const weekAgo = new Date(Date.now() - 8 * 86_400_000).toISOString();
  ledger.db.prepare("UPDATE outreach SET sent_at = ?").run(weekAgo);
  const { fetchHeaders } = ctx.mailbox;
  ctx.mailbox.fetchHeaders = async () => { throw new Error("the mail server didn't answer"); };
  await run(ctx);
  assert.equal(sent.length, 1, "no follow-up while the inbox can't be read: they may have answered");
  ctx.mailbox.fetchHeaders = fetchHeaders;
  await run(ctx);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].to, "ada@civic.example.org");
  assert.equal(sent[1].inReplyTo, "<m1@example.com>");
  assert.match(sent[1].subject, /^Re: /);

  sentDaysAgo(15);
  ledger.db.prepare("UPDATE followups SET sent_at = ?, drafted_at = ?").run(weekAgo, weekAgo);
  inbox.push({ uid: 1, messageId: "<r1>", inReplyTo: ["<m1@example.com>"], from: "ada@civic.example.org", subject: "Re: hello", date: "", text: "Thanks, I passed this on." });
  await run(ctx);
  assert.equal(sent.length, 2, "a reply ends the follow-ups");
  ledger.close();
});

test("a promising match with no usable form is applied for by email when the employer publishes an address", async () => {
  const { ctx, ledger } = makeCtx({ submit: "auto" });
  const sent: OutboundMessage[] = [];
  ctx.cfg.email = { provider: "custom", address: "jordan@example.com", passwordEnv: "X", send: true, enterCodes: false, maxPerSync: 50 };
  ctx.mailbox = { fetchHeaders: async () => [], fetchText: async () => new Map(), send: async (m) => (sent.push(m), `<m${sent.length}@example.com>`), verify: async () => {} };
  ctx.researcher = async (j) => ({ contacts: j.id !== "job7" ? [{ name: "Careers team", title: "", email: "careers@listing.example.org" }] : [], channels: [] });
  ctx.checker = async () => ({ kind: "fake", report: "A page describes fake jobs under this name." });
  ctx.sources!.sweep = async () => [6, 7, 8].map((n) => job(n, "Policy Analyst", { company: `Listing Org ${n}`, autoApplicable: false, remote: n === 8, applyUrl: `https://aggregator.example/${n}` }));
  const tally = await run(ctx);
  assert.equal(tally.submitted, 1);
  assert.equal(ledger.get("job6")!.status, "submitted");
  assert.equal(ledger.get("job6")!.reason, "emailed to Careers team at careers@listing.example.org");
  assert.equal(ledger.get("job7")!.status, "matched", "still there for you to apply to");
  assert.deepEqual(sent.map((m) => m.subject.split(":")[0]).sort(), ["1 job worth applying to", "Policy Analyst application - Jordan Rivera"]);
  assert.equal(ledger.get("job8")!.status, "matched", "a doubtful employer gets no email, and isn't recommended either");
  const daily = sent.find((m) => /worth applying/.test(m.subject))!;
  assert.match(daily.text, /^1\. Policy Analyst at Listing Org 7\n/);
  assert.match(daily.text, /Apply here: https?:\/\//);
  assert.match(daily.text, /Why it fits:\n- /);
  assert.match(daily.text, /About the job:\n/);
  assert.match(daily.text, /Already sent for you, so there is nothing to do:\n- Listing Org 6: Policy Analyst/);
  assert.match(daily.attachments[0], /Listing_Org_7_Resume\.pdf$/, "a resume written for that job");
  assert.equal(screenOf(ledger.get("job7")!).emailed, true);
  await run(ctx);
  assert.equal(sent.length, 2, "nothing is sent twice");
  ledger.close();
});

test("no resume is emailed to an employer whose other posting has no guaranteed pay, or whose page anyone could have opened", async () => {
  const { unproven } = await import("../src/outreach.ts");
  const { ledger } = makeCtx({ submit: "auto" });
  ledger.addJobs([job(1, "Support Representative", { company: "Sunny Travel" }), job(2, "Booking Specialist", { company: "Sunny Travel LLC" }), job(3, "Clerk", { company: "Acme" }), job(4, "Clerk", { company: "Plain Org" })], "q:1");
  assert.equal(unproven(ledger, ledger.must("job1")), undefined);
  ledger.setStatus("job2", "rejected", { reason: "screened: Compensation is purely performance-based with no guaranteed wage or salary" });
  assert.match(unproven(ledger, ledger.must("job1"))!, /no guaranteed wage/);
  ledger.setScreen("job3", { employerUrl: "https://acme.careers-page.com/jobs/1/apply" });
  assert.match(unproven(ledger, ledger.must("job3"))!, /anyone can post/);
  assert.equal(unproven(ledger, ledger.must("job4")), undefined);
});

test("a scam report stops everything, and an email doesn't stand in for an employer's own application form", async () => {
  const { ctx, ledger, llm } = makeCtx({ submit: "auto" });
  const sent: OutboundMessage[] = [];
  ctx.cfg.email = { provider: "custom", address: "jordan@example.com", passwordEnv: "X", send: true, enterCodes: false, maxPerSync: 50 };
  ctx.mailbox = { fetchHeaders: async () => [], fetchText: async () => new Map(), send: async (m) => (sent.push(m), `<m${sent.length}@example.com>`), verify: async () => {} };
  ctx.researcher = async (j) => ({
    contacts: [{ name: "Careers team", title: "", email: `careers@${j.id}.example.org` }],
    channels: j.id === "job7" ? [{ label: "Employer's posting", url: "https://careers-listing.icims.com/jobs/7/job" }] : [],
    warning: j.id === "job6" ? "A Scam Tracker report says someone poses as this company." : undefined,
  });
  ctx.sources!.sweep = async () => [6, 7].map((n) => job(n, "Policy Analyst", { company: `Listing Org ${n}`, autoApplicable: false, applyUrl: `https://aggregator.example/${n}` }));
  await run(ctx);
  assert.equal(ledger.get("job6")!.status, "rejected");
  assert.match(ledger.get("job6")!.reason!, /scam signal: .*Scam Tracker/);
  assert.equal(ledger.get("job7")!.status, "matched", "still to be applied for on the employer's form");
  assert.deepEqual(sent.map((m) => m.to).sort(), ["careers@job7.example.org", "jordan@example.com"]);
  assert.match(String(llm.calls.find((c) => c.purpose === "outreach")!.system), /Don't say they have applied/);
  ledger.close();
});

test("an unfinished message never reaches an employer", async () => {
  const { sendToEmployer } = await import("../src/email.ts");
  const { packetIn, writeFieldsFile, resumePathIn } = await import("../src/packets.ts");
  const sent: OutboundMessage[] = [];
  const mailbox = { send: async (m: OutboundMessage) => (sent.push(m), "<1>") } as any;
  const say = (text: string, title = "Clerk") => sendToEmployer(mailbox, { to: "a@example.org", subject: "s", text, attachments: [] }, { title, company: "Acme" });
  for (const text of [
    "The most relevant part of my background is [your most relevant customer service experience, which was missing because the resume came through blank].",
    "Thank you for your time,\n[Your name]",
    "Thank you,\nYour name",
    "Dear {{company}} team",
    "The resume text provided is empty, so here is a general note.",
  ]) await assert.rejects(say(text), /unfinished text/, text);
  assert.equal(sent.length, 0);
  await say("I'm applying for the Clerk [Remote] role. My resume is attached.", "Clerk [Remote]");
  assert.equal(sent.length, 1, "brackets in the job's own title are fine");

  // A resume whose text wasn't kept is written again, never used blind.
  const dir = mkdtempSync(join(tmpdir(), "rt-packet-"));
  writeFileSync(resumePathIn(dir, "Ana Ruiz"), "pdf");
  assert.equal(packetIn(dir, "Ana Ruiz"), undefined);
  writeFieldsFile(dir, { resumeText: "", fields: [] });
  assert.equal(packetIn(dir, "Ana Ruiz"), undefined);
  writeFieldsFile(dir, { resumeText: "Ana Ruiz, clerk", fields: [] });
  assert.ok(packetIn(dir, "Ana Ruiz"));
  rmSync(dir, { recursive: true });
});

test("a contact's address counts only when the page it was found on shows it", async () => {
  const j = job(1, "Policy Analyst", { company: "Civic Org" });
  const page = "Civic Org team. Ada Park, Policy Director. ada@civicorg.org, (555) 010-2222";
  const c = (over: object) => ({ name: "Ada Park", title: "Policy Director", source: "https://civic.example.org/team", ...over });
  const r = await verified(
    {
      contacts: [
        c({ email: "ada@civicorg.org", phone: "+1 555-010-2222" }),
        c({ name: "Guess", email: "guess@civicorg.org" }),
        c({ name: "Broker", email: "ada@civicorg.org", source: "https://rocketreach.co/ada" }),
        c({ name: "Privacy", email: "privacy@civicorg.org" }),
        c({ name: "Refugee hiring program", email: "jobs-tent@civicorg.org" }),
        c({ name: "Hiring", email: "partners@civicorg.org" }),
        c({ name: "Neighbor", email: "careers@otherbank.example", source: "https://directory.example/employers" }),
      ],
      channels: [{ label: "bad", url: "javascript:alert(1)" }],
    },
    j,
    async () => `${page} privacy@civicorg.org jobs-tent@civicorg.org. Veterans can write to partners@civicorg.org. Other Bank: careers@otherbank.example`,
  );
  assert.deepEqual(r.contacts.map((x) => [x.name, x.email, x.phone]), [["Ada Park", "ada@civicorg.org", "+1 555-010-2222"]]);
  assert.deepEqual(r.channels, []);
  const offices = await verified(
    {
      contacts: [
        c({ name: "Refugee hiring program", email: "refugeejobs@civicorg.org" }),
        c({ name: "Rosa Vega", title: "Veterans program lead", email: "rosa@civicorg.org" }),
        c({ name: "Careers", email: "careers@civicorg.org" }),
      ],
      channels: [],
    },
    j,
    async () => "Civic Org. refugeejobs@civicorg.org. Rosa Vega: rosa@civicorg.org. An equal opportunity employer of veterans: careers@civicorg.org",
  );
  assert.deepEqual(offices.contacts.map((x) => x.email), ["rosa@civicorg.org", "careers@civicorg.org"]);
});

test("the rendered resume reads cleanly as text, with ASCII date ranges", async () => {
  const { compose, identityPlan } = await import("../src/resume/compose.ts");
  const { checkReadability, pdfText } = await import("../src/resume/verify.ts");
  const root = mkdtempSync(join(tmpdir(), "rt-pdf-"));
  dirs.push(root);
  const pool = examplePool();
  const out = join(root, "r.pdf");
  const { doc } = await browser.renderResume(compose(pool, identityPlan(pool)).doc, out, 1);
  const text = await pdfText(out);
  const r = checkReadability(text, doc);
  assert.deepEqual(r.problems, []);
  assert.doesNotMatch(text, /\d{4}\s?[–—]\s?\d{4}/);
  assert.match(checkReadability("Jane Doe 2019 – 2021 ".repeat(20), { contact: Contact.parse({ name: "Jane Doe" }), sections: [] }).problems.join(), /typographic dash/);
  // Bullets collected at the end of the file, away from their jobs.
  const bullets = doc.sections.flatMap((x) => (x.type === "experience" ? x.entries.flatMap((e) => e.roles.flatMap((y) => y.bullets.map((b) => b.text))) : []));
  const moved = `${bullets.reduce((t, b) => t.replace(b, ""), text.replace(/\s+/g, " "))} ${bullets.join(" ")}`;
  assert.match(checkReadability(moved, doc).problems.join(), /isn't under its own job/);
});

test("an employer with several matching jobs is researched once", async () => {
  const { ctx, ledger } = makeCtx({ submit: "auto" });
  const { reachOut } = await import("../src/outreach.ts");
  const jobs = ["Billing", "Claims", "Travel"].map((s, i) => ({ id: `r${i}`, source: "himalayas", company: "Big Calls, Inc.", title: `${s} Agent`, location: "Remote", url: `https://x.example/${s}`, applyUrl: `https://x.example/${s}`, description: "Answer calls.", remote: true, autoApplicable: false }) as Job);
  ledger.addJobs(jobs, "q:1");
  for (const j of jobs) ledger.setStatus(j.id, "matched", { fit: 90, screened: true });
  Object.assign(ctx.cfg.quota, { maxPerRun: 5, maxPerCompanyPer30Days: 5 });
  let asked = 0;
  const mailbox = { fetchHeaders: async () => [], fetchText: async () => new Map(), send: async () => "<m>", verify: async () => {} };
  const rows = () => ledger.byStatus("matched").filter((r) => r.id.startsWith("r"));
  await reachOut({ ...ctx, mailbox, applications: ctx.ws.applications, prepare: async () => assert.fail("nobody to write to"), linkForm: async () => false, researcher: async () => (asked++, { contacts: [], channels: [], warning: "Fake postings use this name." }) } as any, rows());
  assert.equal(asked, 1);
  assert.equal(ledger.byStatus("rejected").length, 3, "and the warning holds for all three");
  ledger.close();
});

test("while Workday is paused, none of its pages are read", async () => {
  const { ctx, ledger } = makeCtx({ submit: "auto" });
  ledger.setMeta("workdayPausedUntil", new Date(Date.now() + 3_600_000).toISOString());
  const url = "https://civic.wd1.myworkdayjobs.com/jobs/job/Policy-Aide_R1";
  const listing = { id: "wd1", source: "himalayas", company: "Civic Trust", title: "Policy Analyst, Community", location: "Remote", url: "https://x.example/wd1", applyUrl: "https://x.example/wd1", description: "Research local government policy, write briefing memos and support community programs.", remote: true, autoApplicable: false } as Job;
  let read = 0;
  let looked = 0;
  ctx.sources = { ...ctx.sources!, sweep: async () => [listing], lookup: async () => (looked++, [url]), posting: async () => (read++, null) };
  await run(ctx);
  assert.equal(looked, 1);
  assert.equal(read, 0);
  assert.equal(ledger.get("wd1")?.status, "matched", "and the job waits");
  ledger.close();
});

for (const route of ["a web search", "Himalayas"]) test(`when Workday asks for fewer requests, its other employers aren't asked either (${route})`, async () => {
  const { HttpError } = await import("../src/util.ts");
  const { ctx, ledger } = makeCtx({ submit: "auto" });
  const listing = (n: number, company: string) => ({ id: `wd${n}`, source: "himalayas", company, title: "Policy Analyst, Community", location: "Remote", url: `https://${route === "Himalayas" ? "himalayas.app/companies/c/jobs" : "x.example"}/wd${n}`, applyUrl: `https://x.example/wd${n}`, description: "Research local government policy, write briefing memos and support community programs.", remote: true, autoApplicable: false }) as Job;
  let read = 0;
  const refuse = async (url: string) => {
    read++;
    throw new HttpError(429, new URL(url).host);
  };
  const formOf = (name: string) => `https://${name}.wd1.myworkdayjobs.com/jobs/job/Policy-Aide_R1`;
  ctx.sources = {
    ...ctx.sources!,
    sweep: async () => ["Civic Trust", "Harbor Fund", "Finch Care", "Maple Aid", "Orchard Bank", "Lantern Media", "Quarry Health", "Willow Legal"].map((c, i) => listing(i, c)),
    lookup: async (company: string) => [formOf(company.split(" ")[0].toLowerCase())],
    ...(route === "Himalayas" && { applyLink: async (url: string) => ({ kind: "link", url: formOf(url.split("/").at(-1)!) }) }),
    posting: refuse,
    opening: refuse,
  } as any;
  await run(ctx);
  assert.ok(read >= 1 && read <= 3, `only the lookups already under way finish; ${read} were made`);
  assert.ok(ledger.meta("workdayPausedUntil")! > new Date().toISOString());
  ledger.close();
});

for (const waiting of [0, 1]) test(`with ${waiting} application(s) waiting on Workday, ${waiting ? "no more of its" : "its"} openings are read`, async () => {
  const { ctx, ledger } = makeCtx({ submit: "review" });
  ctx.cfg.workday.createAccounts = true;
  process.env[ctx.cfg.workday.passwordEnv] = "example-only";
  const form = (n: number) => `https://employer${n}.wd1.myworkdayjobs.com/jobs/job/Policy-Aide_R${n}`;
  const jobs = Array.from({ length: waiting }, (_, n) => job(n, "Policy Analyst", { company: `Employer ${n}`, applyUrl: form(n) }));
  ledger.addJobs(jobs, "q:1");
  for (const j of jobs) ledger.setStatus(j.id, "matched", { fit: 90, screened: true });
  const skipped: boolean[] = [];
  ctx.sources = { ...ctx.sources!, alive: async () => ({ state: "closed", detail: "ends before a form is opened" }), openings: async (_limit: number, _pick: unknown, skip: (url: string) => boolean) => {
    skipped.push(skip(form(99)), skip("https://boards.greenhouse.io/acme/jobs/1"));
    return [];
  } } as any;
  await run(ctx, { dryRun: true });
  delete process.env[ctx.cfg.workday.passwordEnv];
  assert.deepEqual(skipped.slice(0, 2), [waiting > 0, false]);
  ledger.close();
});

test("a promising job dropped from a full backlog comes back when the line is short", async () => {
  const { ctx, ledger } = makeCtx({ submit: "review" });
  const jobs = [job(41, "Policy Analyst", { description: "" }), job(42, "Policy Analyst, Housing", { description: "" }), job(43, "Welder", { description: "" }), job(44, "Policy Analyst, Transit", { description: "" })];
  ledger.addJobs(jobs, "q:1");
  for (const j of jobs) ledger.setStatus(j.id, "rejected", { reason: NO_ROOM });
  ctx.sources = { ...ctx.sources!, sweep: async () => [], opening: async (url: string) => {
    if (url.endsWith("/44")) throw new Error("timed out");
    return url.endsWith("/42") ? null : job(41, "Policy Analyst");
  } } as any;
  await run(ctx);
  assert.ok(ledger.get("job41")!.screened_at, "judged at last");
  assert.match(ledger.get("job42")!.reason!, /can't be read/);
  assert.equal(ledger.get("job43")!.reason, NO_ROOM, "nothing like what they want");
  assert.equal(ledger.get("job44")!.reason, NO_ROOM, "one that didn't load may still be open");
  assert.equal(screenOf(ledger.get("job44")!).unreadable, 1);
  ledger.close();
});

test("an application prepared earlier that meets Workday's human check is handed over, and an old one is dropped", async () => {
  const { ctx, ledger } = makeCtx({ submit: "auto" });
  ctx.cfg.workday.createAccounts = true;
  process.env[ctx.cfg.workday.passwordEnv] = "example-only";
  const onWorkday = (n: number, extra: Partial<Job> = {}) => job(n, "Policy Analyst", { applyUrl: `https://employer${n}.wd1.myworkdayjobs.com/jobs/job/Policy-Aide_R${n}`, autoApplicable: false, ...extra });
  const jobs = [onWorkday(31), onWorkday(32), onWorkday(33, { postedAt: new Date(Date.now() - 100 * 86_400_000).toISOString() })];
  ledger.addJobs(jobs, "q:1");
  for (const j of jobs) {
    ledger.setStatus(j.id, "matched", { fit: 90, screened: true });
    ledger.setStatus(j.id, "ready", { reason: "the resume is ready" });
  }
  let opened = 0;
  ctx.browser = {
    newPage: async () => {
      const page = await browser.newPage();
      await page.route("**/*myworkdayjobs.com/**", (r) => (opened++, r.fulfill({ contentType: "text/html", body: "<body>Security check: verify you are human</body>" })));
      return page;
    },
    renderResume: browser.renderResume.bind(browser), renderCover: browser.renderCover.bind(browser),
  } as any;
  ctx.sources = { ...ctx.sources!, sweep: async () => [] };
  await run(ctx);
  delete process.env[ctx.cfg.workday.passwordEnv];
  assert.ok(opened > 0);
  assert.deepEqual(["job31", "job32"].map((id) => [ledger.get(id)!.status, ledger.get(id)!.stop]), [["needs_human", "human_check"], ["needs_human", "human_check"]]);
  assert.match(ledger.get("job33")!.reason!, /posted 100 days ago/);
  ledger.close();
});

test("jobs past an employer's monthly limit aren't counted as ready to go out", () => {
  const { ledger, ctx } = makeCtx({ submit: "auto" });
  const jobs = ["Billing", "Claims", "Travel"].map((t, i) => ({ id: `c${i}`, source: "greenhouse", company: "Civic Trust, Inc.", title: `${t} Agent`, location: "Remote", url: `https://x.example/${t}`, applyUrl: `https://x.example/${t}`, description: "Answer calls.", remote: true, autoApplicable: true }) as Job);
  ledger.addJobs(jobs, "b:1");
  for (const j of jobs) ledger.setStatus(j.id, "matched", { fit: 90, screened: true });
  const left = () => ledger.underCompanyLimit(ledger.byStatus("matched"), ctx.cfg.quota.maxPerCompanyPer30Days).length;
  assert.equal(left(), 2);
  ledger.sending("c0", "x");
  ledger.setStatus("c0", "submitted", {});
  assert.equal(left(), 1);
  ledger.close();
});

test("a match whose posting has gone out of date leaves the queue, unless it was asked for", async () => {
  const { ctx, ledger } = makeCtx({ submit: "auto" });
  ctx.sources!.sweep = async () => [];
  const postedAt = new Date(Date.now() - 45 * 86_400_000).toISOString();
  ledger.addJobs([21, 22].map((n) => job(n, "Policy Analyst", { postedAt, autoApplicable: false, applyUrl: `https://aggregator.example/${n}` })), "q:1");
  ledger.setStatus("job21", "matched", { fit: 80, reason: "a good fit", screened: true });
  ledger.setStatus("job22", "rejected", { reason: "screened: no", screened: true });
  ledger.restore(ledger.get("job22")!, "Research policy.");
  await run(ctx);
  assert.match(ledger.get("job21")!.reason!, /posted 45 days ago/);
  assert.equal(ledger.get("job22")!.status, "matched");
});

test("a trial run shows a resume even when no good match has a form", async () => {
  const { ctx, ledger } = makeCtx({ submit: "auto" });
  const listing = { id: "nf1", source: "himalayas", company: "Civic Trust", title: "Policy Analyst, Community", location: "Remote", url: "https://x.example/nf1", applyUrl: "https://x.example/nf1", description: "Research local government policy, write briefing memos and support community programs.", remote: true, autoApplicable: false } as Job;
  ctx.sources = { ...ctx.sources!, sweep: async () => [listing] };
  await run(ctx, { dryRun: true });
  const row = ledger.get("nf1")!;
  assert.equal(row.status, "matched");
  assert.ok(existsSync(join(row.packet_dir!, `${safeFileName(ctx.pool.contact.name)}_Resume.pdf`)));
});

test("an email to someone hiring leaves a job with its own form to be finished there", async () => {
  const { reachOut } = await import("../src/outreach.ts");
  const { ctx, ledger } = makeCtx({ submit: "auto" });
  const sent: OutboundMessage[] = [];
  const mailbox = { fetchHeaders: async () => [], fetchText: async () => new Map(), send: async (m: OutboundMessage) => (sent.push(m), `<m${sent.length}@example.com>`), verify: async () => {} };
  ctx.cfg.email = { provider: "custom", address: "jordan@example.com", passwordEnv: "X", send: true, enterCodes: false, maxPerSync: 50 };
  const jobs = [job(8, "Policy Analyst", { company: "Form Org" }), job(9, "Policy Analyst", { company: "Hello Org", autoApplicable: false, applyUrl: "https://aggregator.example/9" })];
  ledger.addJobs(jobs, "b:1");
  ledger.setStatus("job8", "matched", { fit: 90, screened: true });
  ledger.setStatus("job8", "needs_human", { reason: "the site asked for a human check", stop: "human_check" });
  ledger.setStatus("job9", "matched", { fit: 90, screened: true });
  const { preparePacket } = await import("../src/prepare.ts");
  const r = await reachOut({ ...ctx, mailbox, applications: ctx.ws.applications, prepare: (j) => preparePacket(ctx, j, "tailored"), linkForm: async () => false, researcher: async (j) => ({ contacts: [{ name: "Office", title: "", email: j.id === "job8" ? "careers@form.example.org" : "hello@hello.example.org" }], channels: [] }) }, jobs.map((j) => ledger.must(j.id)));
  assert.deepEqual([r.notes, r.applied], [2, 0]);
  assert.equal(ledger.get("job8")!.status, "needs_human");
  assert.equal(ledger.get("job8")!.stop, "human_check", "still offered by finish");
  assert.equal(ledger.get("job9")!.status, "matched", "a general address takes no applications");
  ledger.close();
});

test("a corrected answer replaces the old one on an application already waiting", async () => {
  const { ctx, ledger } = makeCtx({ submit: "auto", answers: [{ match: "authorized to work", answer: "Yes" }, { match: "sponsorship", answer: "No" }] });
  await run(ctx);
  const waiting = ledger.byStatus("needs_human").filter((r) => r.packet_dir);
  assert.ok(waiting.length, "stopped on the privacy notice");
  ctx.bank = { answers: [{ match: "authorized to work", answer: "Yes" }, { match: "sponsorship", answer: "Yes" }, { match: "privacy policy", answer: "Yes" }] };
  const before = board.submissions.length;
  await run(ctx);
  const sent = board.submissions.slice(before);
  assert.ok(sent.length);
  assert.doesNotMatch(JSON.stringify(sent), /sponsorship[^,]*no/i);
  const { readFields } = await import("../src/packets.ts");
  const answers = waiting.map((r) => readFields(r.packet_dir!)!.fields.find((f) => /sponsor/i.test(f.label)));
  assert.ok(answers.every((f) => f?.status === "fill" && f.value === "Yes"), JSON.stringify(answers));
  ledger.close();
});

test("in review mode, an answer that changed since you looked is shown before anything is sent", async () => {
  const { ctx, ledger } = makeCtx({ submit: "review" });
  const { processForm } = await import("../src/apply.ts");
  const { packetIn, readFields, writeFieldsFile } = await import("../src/packets.ts");
  await run(ctx);
  const row = ledger.byStatus("ready")[0];
  const before = board.submissions.length;
  const file = readFields(row.packet_dir!)!;
  const looked = file.fields.findIndex((f) => f.status === "fill" && f.source !== "identity" && f.source !== "file" && f.source !== "cover" && typeof f.value === "string");
  assert.ok(looked >= 0);
  writeFieldsFile(row.packet_dir!, {
    ...file,
    key: "older",
    fields: [...file.fields.map((f, i) => (i === looked && f.status === "fill" ? { ...f, value: "something else" } : f)), { label: "Send me job alerts", kind: "checkbox", required: true, options: ["I agree"], status: "fill", source: "saved", value: "I agree" }],
  });
  const send = () => processForm(ctx, ledger.job(row), packetIn(row.packet_dir!, ctx.pool.contact.name)!, { submit: true, mode: "tailored", insist: true });
  const first = await send();
  assert.equal(first.status, "ready");
  assert.match(first.detail, /not sent yet/);
  assert.equal(readFields(row.packet_dir!)!.fields.at(-1)!.label, "Send me job alerts", "an answer to something the form hasn't shown yet is kept");
  assert.equal(board.submissions.length, before);
  assert.equal((await send()).status, "submitted", "the same command sends it once it has been shown");
  assert.equal(board.submissions.length, before + 1);
  assert.ok(!readFields(row.packet_dir!)!.fields.some((f) => f.label === "Send me job alerts"), "what the form never asked isn't in the record of what was sent");
  ledger.close();
});

test("an email that never left is not counted as an application, and is never followed up", async () => {
  const { ctx, ledger } = makeCtx({ submit: "auto" });
  const { processForm } = await import("../src/apply.ts");
  const { preparePacket } = await import("../src/prepare.ts");
  const { dueFollowups } = await import("../src/aftercare.ts");
  ctx.cfg.email = { provider: "custom", address: "jordan@example.com", passwordEnv: "X", send: true, enterCodes: false, maxPerSync: 50 };
  const j = job(9, "Program Aide", { company: "Lakeside Council", autoApplicable: false, applyUrl: "https://x.example/9", description: "Support community programs. To apply, send your resume to jobs@lakesidecouncil.org." });
  ledger.addJobs([j], "b:1");
  ledger.setStatus("job9", "matched", { fit: 90, screened: true });
  const packet = await preparePacket(ctx, j, "tailored");
  const failing = (code: string) => ({ fetchHeaders: async () => [], fetchText: async () => new Map(), send: async () => Promise.reject(Object.assign(new Error(code), { code })), verify: async () => {} });
  const send = async (code: string) => {
    ctx.mailbox = failing(code);
    return processForm(ctx, j, packet, { submit: true, mode: "tailored" });
  };
  const r = await send("ENOTFOUND");
  assert.deepEqual([r.status, r.stop], ["failed", "never_sent"]);
  ledger.setStatus("job9", r.status, { reason: r.detail, stop: r.stop });
  assert.deepEqual(ledger.sentTo("Lakeside Council"), []);
  await assert.rejects(send("ETIMEDOUT"));
  assert.equal(ledger.get("job9")!.status, "unconfirmed", "a timeout may have come after it was delivered");
  assert.equal(dueFollowups(ledger, { afterDays: 7, everyDays: 7, max: 2 }, Date.now() + 9 * 86_400_000).length, 0);
  ledger.close();
});

test("a job whose application page is gone counts as closed and is not left for you", async () => {
  const { ctx, ledger } = makeCtx({ submit: "review" });
  ctx.sources!.sweep = async () => [job(1, "Policy Analyst", { applyUrl: `${board.url}/gone/1` })];
  await run(ctx);
  assert.deepEqual(ledger.byStatus("needs_human").map((r) => r.id), []);
  assert.match(ledger.get("job1")!.reason!, /closed: its page is gone/);
  assert.equal(ledger.get("job1")!.status, "rejected");
  ledger.close();
});

test("in review mode, an application by email is shown before it is sent", async () => {
  const { ctx, ledger } = makeCtx({ submit: "review" });
  const { processForm } = await import("../src/apply.ts");
  const { preparePacket } = await import("../src/prepare.ts");
  const sent: unknown[] = [];
  ctx.cfg.email = { provider: "custom", address: "jordan@example.com", passwordEnv: "X", send: true, enterCodes: false, maxPerSync: 50 };
  ctx.mailbox = { fetchHeaders: async () => [], fetchText: async () => new Map(), send: async (m) => (sent.push(m), "<a@b>"), verify: async () => {} };
  const j = job(9, "Program Aide", { company: "Lakeside Council", autoApplicable: false, applyUrl: "https://x.example/9", description: "Support community programs. To apply, send your resume to jobs@lakesidecouncil.org." });
  ledger.addJobs([j], "b:1");
  ledger.setStatus("job9", "matched", { fit: 90, screened: true });
  const packet = await preparePacket(ctx, j, "tailored");
  const send = () => processForm(ctx, j, packet, { submit: true, mode: "tailored" });
  assert.match((await send()).detail, /not sent yet/);
  assert.equal(sent.length, 0);
  assert.equal((await send()).status, "submitted");
  assert.equal(sent.length, 1);
  ledger.close();
});

test("loosening a limit has the jobs it ruled out judged again", async () => {
  const { judgeAgain, limitsOf } = await import("../src/limits.ts");
  const { ctx, ledger } = makeCtx({ submit: "auto" });
  ledger.addJobs([job(1, "Policy Analyst"), job(2, "Program Assistant")], "board:test");
  ledger.setStatus("job1", "rejected", { fit: 60, reason: "screened: it breaks your limit (part-time only)", screened: true, force: true });
  ledger.setStatus("job2", "rejected", { fit: 60, reason: "screened: needs a nursing license", screened: true, force: true });
  ledger.addJobs([job(3, "Enrollment Specialist"), job(4, "Staff Nurse")], "board:test");
  for (const [id, title] of [["job3", "Enrollment"], ["job4", "Nurse"]]) {
    ledger.addExclusion("title", title, "agent", "why");
    ledger.setStatus(id, "rejected", { reason: `excluded (title: ${title})`, force: true });
  }
  let calls = 0;
  let reread = 0;
  const llm = { name: "one", complete: async () => (calls++, { text: '{"again": [1, 1, 9], "titles": [1]}', usage: { input: 0, output: 0 } }) } as never;
  const first = ledger.turnedDown(0)[0].id;
  const again = () => judgeAgain({ ledger, goal: ctx.goal, cfg: ctx.cfg, llm, log: () => {}, sources: { readTitlesAgain: async () => void reread++ } as never }, {}, 50);
  assert.equal(await again(), 0, "a new search has no old limits to compare with");
  ledger.setMeta("limits", limitsOf({ ...ctx.goal, dealbreakers: ["full-time"] }));
  assert.equal(await again(), 2);
  assert.deepEqual(ledger.exclusions().map((e) => e.pattern), ["Nurse"], "a title skipped over the old limit is no longer skipped");
  assert.deepEqual(["job3", "job4"].map((id) => ledger.must(id).status), ["discovered", "rejected"]);
  assert.equal(ledger.must(first).status, "discovered");
  assert.equal(ledger.must(first).screened_at, null);
  assert.equal(await again(), 0);
  assert.equal(calls, 1, "it is asked once for each change");
  assert.equal(reread, 1, "titles passed over under the old limit are read again");
  ledger.close();
});
