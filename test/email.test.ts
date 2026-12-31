import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { applyByEmailAddress } from "../src/email.ts";
import { classifyReply, syncInbox } from "../src/inbox.ts";
import type { InboundMessage, Mailbox, OutboundMessage } from "../src/mailbox.ts";
import { Ledger } from "../src/ledger.ts";
import type { Job } from "../src/schema.ts";

const dirs: string[] = [];
const ledgers: Ledger[] = [];
after(() => {
  for (const l of ledgers) l.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

test("finds the address a posting asks applications to go to, and nothing else", () => {
  assert.equal(applyByEmailAddress({ description: "To apply, send your resume and cover letter to jobs@civic.org by Friday." }), "jobs@civic.org");
  assert.equal(applyByEmailAddress({ description: "Email hiring@acme.com with your CV." }), "hiring@acme.com");
  assert.equal(applyByEmailAddress({ description: "Questions about accommodations? Contact accommodations@acme.com." }), null);
  assert.equal(applyByEmailAddress({ description: "Our press office is press@acme.com. Apply on our website." }), null);
  assert.equal(applyByEmailAddress({ description: "Refugees and asylees: send your resume to jobs@acme.com." }), null);
  assert.equal(applyByEmailAddress({ description: "Refugee hiring program\nSend your resume to welcome@acme.com." }), null);
  assert.equal(applyByEmailAddress({ description: "Applicants with refugee status can send a resume to welcome@acme.com." }), null);
  assert.equal(applyByEmailAddress({ company: "Veterans Lending", description: "Send your resume to jobs@veteranslending.example." }), "jobs@veteranslending.example");
});

test("classifies replies by their wording", () => {
  assert.equal(classifyReply("Your application", "Unfortunately, we have decided to move forward with other candidates."), "rejected");
  assert.equal(classifyReply("Next steps", "We'd love to schedule a call. Please share your availability this week."), "interview");
  assert.equal(classifyReply("Thank you for applying", "We received your application. If your experience is a match, we'll reach out to schedule an interview."), "acknowledged");
  assert.equal(classifyReply("Offer", "We are pleased to offer you the position."), "unclear");
  assert.equal(classifyReply("Hello", "Quick question about your portfolio."), "unclear");
});

/** A mailbox in memory. Records which bodies were downloaded. */
function fakeMailbox(messages: InboundMessage[]): Mailbox & { sent: OutboundMessage[]; bodiesFetched: number[] } {
  const sent: OutboundMessage[] = [];
  const bodiesFetched: number[] = [];
  return {
    sent,
    bodiesFetched,
    fetchHeaders: async (after, _since, limit) => messages.filter((m) => m.uid > after).slice(0, limit).map((m) => ({ ...m, text: "" })),
    fetchText: async (uids, links) => {
      if (!links) bodiesFetched.push(...uids);
      return new Map(messages.filter((m) => uids.includes(m.uid)).map((m) => [m.uid, links ? `${m.text} ( https://test.example/${m.uid} )` : m.text]));
    },
    send: async (m) => {
      sent.push(m);
      return "<sent-1@test>";
    },
    verify: async () => {},
  };
}

test("inbox sync matches replies to applications, reads only likely bodies, and never re-reads", async () => {
  const root = mkdtempSync(join(tmpdir(), "rt-mail-"));
  dirs.push(root);
  const ledger = new Ledger(join(root, "ledger.db"));
  ledgers.push(ledger);
  const job = (id: string, company: string, title: string): Job => ({ id, source: "t", company, title, location: "", remote: false, url: id, applyUrl: id, description: "", autoApplicable: true });
  ledger.addJobs([job("j1", "Civic Labs", "Policy Analyst"), job("j2", "Acme Robotics", "Program Coordinator")], "q:1");
  ledger.setStatus("j1", "submitted", { force: true });
  ledger.setStatus("j2", "submitted", { force: true });
  ledger.setChannel("j2", "email", "<app-j2@me>");

  const msgs: InboundMessage[] = [
    { uid: 1, messageId: "<m1>", inReplyTo: [], from: "no-reply@greenhouse.io", subject: "Your application to Civic Labs", date: "", text: "Unfortunately we will not be moving forward with your application for Policy Analyst." },
    { uid: 2, messageId: "<m2>", inReplyTo: ["<app-j2@me>"], from: "dana@acmerobotics.com", subject: "Re: Application: Program Coordinator", date: "", text: "Thanks! Could we schedule a 30 minute call? What's your availability?" },
    { uid: 3, messageId: "<m3>", inReplyTo: [], from: "mom@family.net", subject: "Dinner Sunday?", date: "", text: "private" },
  ];
  const box = fakeMailbox(msgs);
  const r = await syncInbox(box, ledger, { limit: 50, log: () => {} });
  assert.equal(r.read, 3);
  assert.equal(r.matched, 2);
  assert.deepEqual(box.bodiesFetched.sort(), [1, 2], "the personal message's body is never downloaded");
  assert.equal(ledger.get("j1")!.outcome, "rejected");
  assert.equal(ledger.get("j2")!.outcome, "interview");
  assert.equal(ledger.recentEmails(10).length, 2, "only matched mail is recorded");

  const again = await syncInbox(box, ledger, { limit: 50, log: () => {} });
  assert.equal(again.read, 0, "the UID cursor moved past what was read");
  assert.equal(ledger.setOutcome("j2", "rejected"), false, "an interview is never downgraded");
});

test("mail from a payroll system's hiring side, or from an address that spells out the employer, is read", async () => {
  const ledger = new Ledger(":memory:");
  ledgers.push(ledger);
  const job = (id: string, company: string, title: string): Job => ({ id, source: "t", company, title, location: "", remote: false, url: id, applyUrl: id, description: "", autoApplicable: true });
  ledger.addJobs([job("j1", "Civic Labs, LLC", "Policy Analyst"), job("j2", "Springfield Tutoring", "Enrollment Advisor")], "q:1");
  for (const id of ["j1", "j2"]) ledger.setStatus(id, "submitted", { force: true });
  const mail = (uid: number, from: string, subject: string, text: string): InboundMessage => ({ uid, messageId: `<${uid}>`, inReplyTo: [], from, subject, date: "", text });
  const log: string[] = [];
  const box = fakeMailbox([
    mail(1, "do-not-reply@mail.paylocity.com", "Your application", "Civic Labs LLC would like to schedule an interview for Policy Analyst. What is your availability?"),
    mail(2, "springfieldtutoringjobs@school.example", "Important information about your application", "Unfortunately, your application for Enrollment Advisor at Springfield Tutoring was not selected."),
    mail(3, "do-not-reply@mail.paylocity.com", "Your open enrollment starts today", "private"),
    mail(4, "no-reply@greenhouse.io", "An update", "Unfortunately, we have decided to pursue other candidates."),
    mail(5, "no-reply@greenhouse.io", "Thank you", "Thank you for applying. We have received your application."),
    mail(6, "acme@otp.workday.com", "Verify your candidate account", "private"),
  ]);
  await syncInbox(box, ledger, { limit: 50, log: (s) => log.push(s) });
  assert.deepEqual(["j1", "j2"].map((id) => ledger.get(id)!.outcome), ["interview", "rejected"]);
  assert.deepEqual(box.bodiesFetched, [1, 2, 4, 5], "payroll mail stays closed");
  assert.equal(log.filter((l) => /check your inbox/.test(l)).length, 1, "a decision nobody can place is pointed out, and a receipt is not");
});

test("a reply that needs the person reaches them, even when sending the notice fails the first time", async () => {
  const { passOn } = await import("../src/outreach.ts");
  const ledger = new Ledger(":memory:");
  ledgers.push(ledger);
  const j = { id: "j1", source: "x", company: "Acme", title: "Clerk", location: "", url: "https://x.example/1", applyUrl: "https://x.example/1", description: "", remote: true, autoApplicable: true } as Job;
  ledger.addJobs([j], "q:1");
  ledger.setStatus("j1", "matched");
  ledger.setStatus("j1", "submitted");
  const box = fakeMailbox([{ uid: 1, messageId: "<1>", inReplyTo: [], from: "jobs@acme.example", subject: "Your Acme application", date: "", text: "Thank you for applying. Please complete this 30-minute assessment within 3 days." }]);
  const llm = { complete: async () => ({ text: `{"kind":"action"}`, usage: { input: 1, output: 1, cached: 0 } }) };
  const r = await syncInbox(box, ledger, { llm, limit: 50, log: () => {} });
  assert.equal(r.replies[0].kind, "action");
  const cfg = { outreach: { summaryTo: "me@example.com" } } as any;
  await assert.rejects(passOn({ cfg, ledger, mailbox: { ...box, send: async () => { throw new Error("offline"); } } }, r.replies));
  await passOn({ cfg, ledger, mailbox: box }, []);
  assert.match(box.sent[0].subject, /^They need something from you: Clerk at Acme/);
  await passOn({ cfg, ledger, mailbox: box }, []);
  assert.equal(box.sent.length, 1, "and only once");
});

test("news that needs the person goes to the address they read, with its links, and what isn't a paid job doesn't", async () => {
  const { passOn } = await import("../src/outreach.ts");
  const ledger = new Ledger(":memory:");
  ledgers.push(ledger);
  ledger.addJobs([{ id: "j1", source: "x", company: "Acme", title: "Clerk", location: "", url: "https://x.example/1", applyUrl: "https://x.example/1", description: "", remote: true, autoApplicable: true } as Job], "q:1");
  ledger.setStatus("j1", "matched");
  ledger.setStatus("j1", "submitted");
  const kinds = ["action", "not_a_job", "unclear"];
  const box = fakeMailbox(kinds.map((_, i) => ({ uid: i + 1, messageId: `<${i + 1}>`, inReplyTo: [], from: "jobs@acme.example", subject: "Your Acme application", date: "", text: "Start here." })));
  const llm = { complete: async () => ({ text: JSON.stringify({ kind: kinds.shift() }), usage: { input: 1, output: 1, cached: 0 } }) };
  const r = await syncInbox(box, ledger, { llm, limit: 50, log: () => {} });
  await passOn({ cfg: { email: { address: "search@example.com" }, outreach: { repliesTo: "me@example.com" } } as any, ledger, mailbox: box }, r.replies);
  assert.deepEqual(box.sent.map((m) => m.to), ["me@example.com", "search@example.com", "me@example.com"]);
  assert.match(box.sent[0].text, /Start here\. \( https:\/\/test\.example\/1 \)/);
  ledger.db.exec("DELETE FROM emails");
  const listed = (kind: string, at: string) => {
    ledger.recordEmail({ messageId: `<${kind}${at}>`, jobId: "j1", fromDomain: "acme.example", subject: at, kind, matchedBy: "company" });
    ledger.db.prepare("UPDATE emails SET at = ? WHERE message_id = ?").run(new Date(Date.now() - Number(at) * 60_000).toISOString(), `<${kind}${at}>`);
    return ledger.nextSteps().map((s) => s.subject);
  };
  assert.deepEqual(listed("action", "50"), ["50"]);
  assert.deepEqual(listed("action", "40"), ["40"], "a reminder isn't another step");
  assert.deepEqual(listed("unclear", "35"), ["35", "40"], "a vague message doesn't hide it");
  ledger.recordEmail({ messageId: "<no>", jobId: "j1", fromDomain: "acme.example", subject: "no", kind: "rejected", matchedBy: "one of several" });
  assert.equal(ledger.nextSteps().length, 2, "a no that may be about another application closes nothing");
  assert.deepEqual(listed("rejected", "30"), [], "they have said no since");
  assert.deepEqual(listed("interview", "20"), ["20"], "and changed their mind");
  ledger.setScreen("j1", { fake: true } as any);
  assert.deepEqual(ledger.nextSteps(), []);
});

test("a copy of an employer's email keeps the address behind each button, but not the unsubscribe link", async () => {
  const { textOf } = await import("../src/mailbox.ts");
  const html = `<p>Hi</p><a class="b" href="https://test.example/start?a=1&amp;b=2"><b>Get started</b></a><a href="https://x.example/i"><img alt="Take the test" src="i.png"></a><a href="https://x.example/u">Unsubscribe</a><a href="https://x.example/pixel"><img src="p.png"></a>`;
  assert.equal(textOf({ html, text: "Hi" }, true), "Hi\n Get started ( https://test.example/start?a=1&b=2 ) Take the test ( https://x.example/i ) Unsubscribe");
  assert.doesNotMatch(textOf({ html }), /https/);
  const buttons = `<a href = https://t.example/s>Start</a><a href="https://t.example/very/long">https://t.example/ve...</a><a href="https://t.example/o'neil">Book</a><a href="mailto:hr@t.example">Write to us</a><a href="https://t.example/unsubscribe?x">click here</a>`;
  const copy = textOf({ html: buttons, text: "Our site: https://t.example" }, true);
  for (const kept of ["Start ( https://t.example/s )", "( https://t.example/very/long )", "Book ( https://t.example/o'neil )", "( mailto:hr@t.example )"]) assert.ok(copy.includes(kept), kept);
  assert.doesNotMatch(copy, /unsubscribe/);
  assert.equal(textOf({ html: `<a href="https://t.example/optout">Opt out and ask for a person</a>` }, true), "Opt out and ask for a person");
  assert.equal(textOf({ html: `<img src="p.png">`, text: "Call us" }, true), "Call us");
  const began = Date.now();
  textOf({ html: "<a href=".repeat(40_000) }, true);
  textOf({ html: `<a href="x">`.repeat(30_000) }, true);
  assert.ok(Date.now() - began < 5000, "a broken page is read in good time");
  assert.equal(textOf({ text: "Hi: https://test.example/start" }, true), "Hi: https://test.example/start");
});

test("when the company says the posting is fake, nothing more goes there and the person is warned", async () => {
  const { passOn } = await import("../src/outreach.ts");
  const ledger = new Ledger(":memory:");
  ledgers.push(ledger);
  ledger.addJobs([{ id: "j1", source: "x", company: "Finch Care", title: "Support Agent", location: "", url: "https://x.example/1", applyUrl: "https://x.example/1", description: "", remote: true, autoApplicable: true } as Job], "q:1");
  ledger.setStatus("j1", "matched");
  ledger.setStatus("j1", "submitted");
  let quote = "This posting is part of a scam impersonating Finch Care.";
  const llm = { complete: async () => ({ text: JSON.stringify({ kind: "scam", quote }), usage: { input: 1, output: 1, cached: 0 } }) };
  const mail = (uid: number, subject: string) => fakeMailbox([{ uid, messageId: `<${uid}>`, inReplyTo: [], from: "hello@finchcare.com", subject, date: "", text: "Hello. This posting is part of a scam impersonating Finch Care." }]);
  const box = mail(1, "RE: Support Agent application at Finch Care");
  const r = await syncInbox(box, ledger, { llm, limit: 50, log: () => {} });
  assert.equal(ledger.get("j1")!.status, "submitted", "what was sent stays on record");
  assert.deepEqual(ledger.exclusions().map((e) => [e.kind, e.pattern]), [["company", "Finch Care"]]);
  await passOn({ cfg: { outreach: { summaryTo: "me@example.com" } } as any, ledger, mailbox: box }, r.replies);
  assert.match(box.sent[0].subject, /^Fake job posting: Support Agent at Finch Care/);
  assert.match(box.sent[0].text, /Don't deposit a check/);
  assert.match(box.sent[0].text, /exclude --remove/);

  // Whoever posted it writes next: the warning comes again, and it's no interview.
  assert.ok(ledger.get("j1")!.outreach_at, "nobody there is written to");
  assert.deepEqual(["Finch Care, Inc.", "Other Org"].map((c) => ledger.disowned(c)), [true, false], "about any of its jobs");
  const next = fakeMailbox([{ uid: 9, messageId: "<9>", inReplyTo: [], from: "hr.finchcare@mail.example", subject: "Interview for Support Agent at Finch Care", date: "", text: "We'd like to interview you for Support Agent at Finch Care." }]);
  const again = await syncInbox(next, ledger, { llm, limit: 50, log: () => {} });
  assert.deepEqual(again.replies.map((x) => x.kind), ["scam"]);
  assert.equal(ledger.get("j1")!.outcome, "acknowledged");

  // Anything less certain is only passed on for the person to read.
  const kindOf = async (m: ReturnType<typeof fakeMailbox>) => (await syncInbox(m, ledger, { llm, limit: 50, log: () => {} })).replies.map((x) => x.kind);
  ledger.removeExclusion(ledger.exclusions()[0].id);
  assert.deepEqual(await kindOf(mail(12, "Fraud notice from Finch Care")), ["unclear"], "it names no application");
  quote = "Every posting of ours is fake, sorry about that.";
  assert.deepEqual(await kindOf(mail(13, "Support Agent application at Finch Care")), ["unclear"], "the email doesn't say so");
  quote = "This posting is part of a scam impersonating Finch Care.";
  ledger.setOutcome("j1", "interview");
  assert.deepEqual(await kindOf(mail(14, "Support Agent application at Finch Care")), ["unclear"], "they have asked to talk");
  assert.equal(ledger.exclusions().length, 0);
});

test("an employer's own email is read whatever its words, and an advert or the news is not taken for a reply", async () => {
  const ledger = new Ledger(":memory:");
  ledgers.push(ledger);
  ledger.addJobs([{ id: "j1", source: "x", company: "Finch Care", title: "Support Agent", location: "", url: "https://x.example/1", applyUrl: "https://x.example/1", description: "", remote: true, autoApplicable: true } as Job], "q:1");
  ledger.setStatus("j1", "matched");
  ledger.setStatus("j1", "submitted");
  const llm = { complete: async (req: any) => ({ text: JSON.stringify({ kind: /20 minutes/.test(req.messages[0].content) ? "interview" : "unrelated" }), usage: { input: 1, output: 1, cached: 0 } }) } as any;
  const mail = (uid: number, from: string, subject: string, text: string) => ({ uid, messageId: `<${uid}>`, inReplyTo: [], from, subject, date: "", text });
  const box = fakeMailbox([
    mail(1, "news@finchcare.com", "Finch Care newsletter", "Read our spring update."),
    mail(2, "editor@citynews.example", "This week in town", "Finch Care gave to charity."),
    mail(3, "maria@finchcare.com", "Hello from Finch Care", "Do you have 20 minutes this week to talk?"),
  ]);
  const r = await syncInbox(box, ledger, { llm, limit: 50, log: () => {} });
  assert.deepEqual(r.replies.map((x) => [x.kind, x.from]), [["interview", "maria@finchcare.com"]]);
  assert.equal(ledger.get("j1")!.outcome, "interview");
});

test("a reply that names the employer only in a link is matched to its application", async () => {
  const ledger = new Ledger(":memory:");
  ledgers.push(ledger);
  ledger.addJobs([{ id: "j1", source: "x", company: "Trips by Morgan", title: "Client Clerk", location: "", url: "https://x.example/1", applyUrl: "https://x.example/1", description: "", remote: true, autoApplicable: true } as Job], "q:1");
  ledger.setStatus("j1", "matched");
  ledger.setStatus("j1", "submitted");
  const box = fakeMailbox([{ uid: 1, messageId: "<1>", inReplyTo: [], from: "m.lee@mail.hiring.example", subject: "Your application for Client Clerk", date: "", text: "Please schedule a call: https://calendly.com/tripsbymorgan" }]);
  assert.equal((await syncInbox(box, ledger, { limit: 50, log: () => {} })).matched, 1);
});

test("a lower bar brings back the jobs that only fell short of the old one", () => {
  const ledger = new Ledger(":memory:");
  ledgers.push(ledger);
  const add = (id: string, fit: number, under?: number) => {
    ledger.addJobs([{ id, source: "x", company: id, title: "Clerk", location: "", url: `https://x.example/${id}`, applyUrl: `https://x.example/${id}`, description: "Files things.", remote: true, autoApplicable: true } as Job], "q:1");
    ledger.setScreen(id, { under });
    ledger.setStatus(id, "rejected", { fit, reason: "screened: close", screened: true });
  };
  add("short", 60, 70);
  add("far", 40, 70);
  add("limit", 80); // it broke a limit
  assert.equal(ledger.reconsider(70), 0);
  assert.equal(ledger.reconsider(50), 1);
  assert.equal(ledger.get("short")!.status, "matched");
  assert.equal(ledger.get("limit")!.status, "rejected");
});

test("a rejection after an interview is passed on, and the interview still counts", async () => {
  const ledger = new Ledger(":memory:");
  ledgers.push(ledger);
  ledger.addJobs([{ id: "j1", source: "x", company: "Acme", title: "Clerk", location: "", url: "https://x.example/1", applyUrl: "https://x.example/1", description: "", remote: true, autoApplicable: true } as Job], "q:1");
  ledger.setStatus("j1", "matched");
  ledger.setStatus("j1", "submitted");
  ledger.setOutcome("j1", "interview");
  const box = fakeMailbox([{ uid: 1, messageId: "<1>", inReplyTo: [], from: "jobs@acme.example", subject: "Your Acme application", date: "", text: "Unfortunately we have decided to move forward with other candidates." }]);
  const r = await syncInbox(box, ledger, { limit: 50, log: () => {} });
  assert.equal(r.replies[0].kind, "rejected");
  assert.equal(ledger.get("j1")!.outcome, "interview");
});

test("an invitation is found however the employer signs it", async () => {
  const ledger = new Ledger(":memory:");
  ledgers.push(ledger);
  const sent = (id: string, company: string, title: string) => {
    ledger.addJobs([{ id, source: "t", company, title, location: "", remote: false, url: id, applyUrl: id, description: "", autoApplicable: true } as Job], "q:1");
    ledger.setStatus(id, "submitted", { force: true });
  };
  sent("j1", "Acme Robotics", "Clerk");
  sent("j2", "Prairie Civic Alliance", "Program Coordinator");
  sent("j3", "National League of Cities", "Intern");
  const mail = (uid: number, from: string, subject: string, text = "We'd like to schedule an interview."): InboundMessage => ({ uid, messageId: `<${uid}>`, inReplyTo: [], from, subject, date: "", text });
  const box = fakeMailbox([
    mail(1, "jane@acmerobotics.com", "Phone screen next Tuesday?"),
    mail(2, "sam@prairiecivic.org", "Interview invitation: Program Coordinator"),
    mail(3, "hr@nlc.org", "Hello from the hiring team"),
    mail(4, "pat@staffing.example", "Interview invitation"),
    mail(5, "alerts@indeed.com", "Interview tips for you"),
    mail(11, "alerts@indeed.com", "Your application was sent: Clerk job"),
    mail(6, "friend@gmail.com", "What's your availability this weekend?"),
    mail(9, "clinic@health.example", "Next steps after your blood test"),
    mail(10, "no-reply@gusto.com", "Your pay stub is ready"),
    mail(7, "me@gmail.com", "Interview request: Clerk at Acme Robotics"),
    mail(8, "no-reply@greenhouse.io", "Security code for your application to Acme Robotics"),
  ]);
  const llm = { complete: async () => ({ text: `{"kind":"interview"}`, usage: { input: 1, output: 1, cached: 0 } }) };
  const notes: string[] = [];
  const r = await syncInbox(box, ledger, { llm, limit: 50, log: (l) => notes.push(l), self: "me@gmail.com" });
  assert.deepEqual(r.replies.map((x) => x.jobId), ["j1", "j2", "j3"]);
  assert.match(notes.join(), /check your inbox: "Interview invitation" from pat@staffing/);
  assert.deepEqual(box.bodiesFetched, [1, 2, 3], "nothing private is opened");
});

test("job alerts are opened by who sent them, and a job site's private mail stays closed", async () => {
  const ledger = new Ledger(":memory:");
  ledgers.push(ledger);
  const mail = (uid: number, from: string, subject: string): InboundMessage => ({ uid, messageId: `<${uid}>`, inReplyTo: [], from, subject, date: "", text: "Office Clerk\nAcme" });
  const box = fakeMailbox([
    mail(1, "alert@indeed.com", "Office Clerk @ Acme"),
    mail(2, "phil@ziprecruiter.com", "Acme may want to hire you"),
    mail(3, "alerts@ziprecruiter.com", "Interview Scheduler and Invoice Clerk openings at Acme"),
    mail(4, "noreply@glassdoor.com", "12 new office clerk jobs in Springfield"),
    mail(5, "noreply@glassdoor.com", "Your job posting receipt"),
    mail(6, "indeedapply@indeed.com", "Indeed Application: Office Clerk job"),
    mail(7, "no-reply@indeed.com", "You have 2 new messages about the Office Clerk job"),
    mail(8, "alert@indeed.com", "Job offer from Acme"),
    mail(9, "phil@ziprecruiter.com", "Acme viewed your resume for the Office Clerk job"),
    mail(10, "messages-noreply@linkedin.com", "Sam messaged you about a job"),
    mail(11, "alert@indeed.com.example.net", "30 new jobs"),
  ]);
  const llm = { complete: async () => ({ text: `{"jobs":[{"title":"Office Clerk","company":"Acme"}]}`, usage: { input: 1, output: 1, cached: 0 } }) };
  const r = await syncInbox(box, ledger, { llm, limit: 50, log: () => {}, self: "me@gmail.com" });
  assert.deepEqual(box.bodiesFetched, [1, 2, 3, 4]);
  assert.deepEqual(r.alerts, [{ title: "Office Clerk", company: "Acme" }]);
});

test("an application never goes to an address given for another reason", () => {
  const to = (description: string) => applyByEmailAddress({ description });
  for (const no of [
    "If you need a reasonable accommodation to complete the application, please email hr@acme.org.",
    "Do you need an accommodation? Email hr@acme.org with your application number.",
    "Please do not send resumes to info@acme.org.",
    "Questions about benefits? Email hr@acme.org.",
    "To report a fake job offer, send an email to help@acme.org.",
    "Agencies: send resumes to vendors@acme.org only with a signed agreement.",
    "To check the status of your application, email jobs@acme.org.",
    "Email hr@acme.org to learn more about our team.",
  ]) assert.equal(to(no), null, no);
  for (const yes of [
    "Interested candidates should email a resume to jobs@acme.org.",
    "How to apply: jobs@acme.org",
    "We pay weekly. Please submit your CV via email: jobs@acme.org. Questions? Call us.",
    "Apply by email at jobs@acme.org",
  ]) assert.equal(to(yes), "jobs@acme.org", yes);
});

test("an email application that needs more than a resume waits for a person", async () => {
  const { hasSendInstructions } = await import("../src/email.ts");
  const asks = (description: string) => hasSendInstructions({ description });
  assert.equal(asks("To apply, send your resume to jobs@civic.org."), false);
  assert.equal(asks("To apply, email jobs@civic.org the following:\n- your resume\n- a writing sample\n- three references"), true);
  assert.equal(asks("Send your resume to jobs@civic.org. Subject: Analyst 2027"), true);
  assert.equal(asks("Send your resume and salary requirements to jobs@civic.org."), true);
});

test("an application whose email bounced no longer counts as sent", async () => {
  const ledger = new Ledger(":memory:");
  ledgers.push(ledger);
  for (const [id, company] of [["b1", "Acme"], ["b2", "Blue Harbor"]]) {
    ledger.addJobs([{ id, source: "t", company, title: "Clerk", location: "", remote: false, url: id, applyUrl: id, description: "", autoApplicable: false } as Job], "q:1");
    ledger.setStatus(id, "submitted", { reason: id === "b1" ? "emailed to Careers team at careers@acme.example" : "confirmation page recognized", force: true });
  }
  ledger.setChannel("b1", "email");
  ledger.recordOutreach({ jobId: "b1", email: "careers@acme.example", name: "Careers team", messageId: "<out1>" });
  ledger.recordOutreach({ jobId: "b2", email: "pat@blueharbor.example", name: "Pat", messageId: "<out2>" });
  const bounce = (uid: number, to: string, subject: string): InboundMessage => ({ uid, messageId: `<${uid}>`, inReplyTo: [], from: "mailer-daemon@googlemail.com", subject, date: "", text: `Your message to ${to} wasn't delivered.` });
  const read = (m: InboundMessage) => syncInbox(fakeMailbox([m]), ledger, { limit: 50, log: () => {} });
  await read(bounce(1, "careers@acme.example", "Delivery Status Notification (Delay)"));
  assert.equal(ledger.must("b1").status, "submitted", "the mail system is still trying");
  const r = await read(bounce(2, "careers@acme.example", "Delivery Status Notification (Failure)"));
  assert.match(r.outcomes.join(), /couldn't be delivered/);
  assert.equal(ledger.must("b1").status, "needs_human");
  assert.deepEqual(ledger.sentTo("Acme"), [], "a later form isn't told they applied");
  await read(bounce(3, "pat@blueharbor.example", "Delivery Status Notification (Failure)"));
  assert.equal(ledger.must("b2").status, "submitted", "only the note was lost");
  assert.ok(ledger.hasReplyInThread("b2"), "nobody writes to that address again");
});

test("a receipt that names only the company says nothing about which of several applications arrived", async () => {
  const ledger = new Ledger(":memory:");
  ledgers.push(ledger);
  for (const [id, title, status] of [["j1", "Clerk", "submitted"], ["j2", "Analyst", "unconfirmed"]] as const) {
    ledger.addJobs([{ id, source: "t", company: "Acme", title, location: "", remote: false, url: id, applyUrl: id, description: "", autoApplicable: true } as Job], "q:1");
    ledger.setStatus(id, status, { force: true });
  }
  const mail = (uid: number, text: string): InboundMessage => ({ uid, messageId: `<${uid}>`, inReplyTo: [], from: "jobs@acme.example", subject: "Your Acme application", date: "", text });
  await syncInbox(fakeMailbox([mail(1, "Thank you for applying to Acme.")]), ledger, { limit: 50, log: () => {} });
  assert.equal(ledger.get("j2")!.status, "unconfirmed");
  const r = await syncInbox(fakeMailbox([mail(2, "Unfortunately we have decided to move forward with other candidates.")]), ledger, { limit: 50, log: () => {} });
  assert.deepEqual([ledger.get("j1")!.outcome, ledger.get("j2")!.outcome].map((o) => o ?? "none"), ["none", "none"]);
  assert.match(r.outcomes.join(), /doesn't say which/);
  await syncInbox(fakeMailbox([mail(3, "Thank you for applying for the Analyst position at Acme.")]), ledger, { limit: 50, log: () => {} });
  assert.equal(ledger.get("j2")!.status, "submitted", "one that names the job confirms it");
});

test("an application goes only to the one address a sentence gives for it", () => {
  assert.equal(applyByEmailAddress({ description: "Contact Jane at jane@vendor.com, or email your resume to jobs@acme.com." }), null);
  assert.equal(applyByEmailAddress({ description: "Resumes emailed to info@acme.com will be discarded." }), null);
});

test("an email proves an application arrived only when it says so, about that employer", async () => {
  const ledger = new Ledger(":memory:");
  ledgers.push(ledger);
  ledger.addJobs([{ id: "g1", source: "t", company: "Gap", title: "Clerk", location: "", remote: false, url: "g1", applyUrl: "g1", description: "", autoApplicable: true } as Job], "q:1");
  ledger.setStatus("g1", "unconfirmed", { force: true });
  const mail = (uid: number, from: string, subject: string, text: string): InboundMessage => ({ uid, messageId: `<${uid}>`, inReplyTo: [], from, subject, date: "", text });
  const read = (m: InboundMessage) => syncInbox(fakeMailbox([m]), ledger, { limit: 50, log: () => {} });
  await read(mail(1, "no-reply@greenhouse.io", "Your application to Blue Harbor", "Unfortunately we are moving forward with other candidates. We work to close the opportunity gap."));
  assert.deepEqual([ledger.get("g1")!.status, ledger.get("g1")!.outcome ?? "none"], ["unconfirmed", "none"]);
  await read(mail(2, "no-reply@greenhouse.io", "Your application to Gap", "You started an application for Clerk at Gap but have not submitted it yet."));
  assert.equal(ledger.get("g1")!.status, "unconfirmed");
  await read(mail(3, "no-reply@greenhouse.io", "Your application to Gap", "Thank you for applying to Gap. We received your application."));
  assert.equal(ledger.get("g1")!.status, "submitted");
});

test("mail from a company that shares only a first word with the employer changes nothing", async () => {
  const ledger = new Ledger(":memory:");
  ledgers.push(ledger);
  ledger.addJobs([{ id: "d1", source: "t", company: "Delta Dental", title: "Claims Clerk", location: "", remote: false, url: "d1", applyUrl: "d1", description: "", autoApplicable: true } as Job], "q:1");
  ledger.setStatus("d1", "unconfirmed", { force: true });
  const logs: string[] = [];
  const mail = { uid: 1, messageId: "<1>", inReplyTo: [], from: "careers@delta.com", subject: "Your application", date: "", text: "Thank you for applying to be a gate agent. We received your application." };
  await syncInbox(fakeMailbox([mail]), ledger, { limit: 50, log: (l) => void logs.push(l) });
  assert.equal(ledger.must("d1").status, "unconfirmed");
  assert.match(logs.join("\n"), /check your inbox: "Your application" from careers@delta\.com/);
});

test("a receipt belongs to the job it names in full, not one with a shorter title", async () => {
  const root = mkdtempSync(join(tmpdir(), "rt-mail-"));
  dirs.push(root);
  const ledger = new Ledger(join(root, "ledger.db"));
  ledgers.push(ledger);
  const job = (id: string, title: string): Job => ({ id, source: "t", company: "Civic Labs", title, location: "", remote: false, url: id, applyUrl: id, description: "", autoApplicable: true });
  ledger.addJobs([job("two", "Policy Analyst II"), job("one", "Policy Analyst")], "q:1");
  ledger.setStatus("two", "submitted", { force: true });
  ledger.setStatus("one", "unconfirmed", { force: true });
  const receipt = { uid: 1, messageId: "<m1>", inReplyTo: [], from: "no-reply@greenhouse.io", subject: "Civic Labs", date: "", text: "Thank you for applying to Civic Labs. We received your application for Policy Analyst II." };
  await syncInbox(fakeMailbox([receipt]), ledger, { limit: 50, log: () => {} });
  assert.equal(ledger.get("one")!.status, "unconfirmed");
  assert.equal(ledger.get("two")!.outcome, "acknowledged");
});

test("an employer's own site is on its whole name, not its first word", async () => {
  const { ownSite } = await import("../src/domains.ts");
  assert.ok(ownSite("https://careers.acmerobotics.com/jobs", "Acme Robotics, Inc."));
  assert.ok(ownSite("https://www.acme.com/jobs", "Acme, Inc."));
  for (const [url, company] of [["https://delta.com/careers", "Delta Dental"], ["https://first.com", "First Student"], ["https://acmecareers.com", "Acme"]]) assert.ok(!ownSite(url, company), company);
});

test("an application is emailed only to an address on the employer's own domain", async () => {
  const { ownAddress } = await import("../src/email.ts");
  const to = (address: string) => ownAddress({ company: "Civic Labs", description: `To apply, send your resume to ${address}.` });
  assert.equal(to("jobs@civiclabs.org"), "jobs@civiclabs.org");
  assert.equal(to("hiring.dept247@gmail.com"), null);
  assert.equal(to("jobs@otherbank.example"), null);
  for (const fake of ["hr@civiclabscareers.com", "hr@civiclabsjobs.net", "hr@civiclabs.xyz", "hr@civiclabs-online.com"]) assert.equal(to(fake), null, fake);
  assert.equal(ownAddress({ company: "Greater Chicago Food Depository", description: "To apply, send your resume to jobs@gcfd.top." }), null);
  assert.equal(ownAddress({ company: "Delta Dental", description: "To apply, send your resume to jobs@delta.com." }), null);
  assert.equal(ownAddress({ company: "First Student", description: "To apply, send your resume to jobs@first.com." }), null);
});

test("an email from another employer never changes an application with the same title", async () => {
  const root = mkdtempSync(join(tmpdir(), "rt-mail-"));
  dirs.push(root);
  const ledger = new Ledger(join(root, "ledger.db"));
  ledgers.push(ledger);
  ledger.addJobs([{ id: "f", source: "t", company: "Finch Care", title: "Program Coordinator", location: "", remote: false, url: "f", applyUrl: "f", description: "", autoApplicable: true }], "q:1");
  ledger.setStatus("f", "unconfirmed", { force: true });
  const mail = (uid: number, name: string) => ({ uid, messageId: `<m${uid}>`, inReplyTo: [], from: "no-reply@ashbyhq.com", subject: `Application received for ${name} Program Coordinator`, date: "", text: `Thank you for applying to ${name}.` });
  const logs: string[] = [];
  await syncInbox(fakeMailbox([mail(1, "Beta Labs")]), ledger, { limit: 50, log: (s) => void logs.push(s) });
  assert.equal(ledger.get("f")!.status, "unconfirmed");
  assert.match(logs.join(" "), /not that employer/);
  await syncInbox(fakeMailbox([mail(2, "Finch")]), ledger, { limit: 50, log: () => {} });
  assert.equal(ledger.get("f")!.status, "submitted", "a shortened name still counts");
});

test("a job turned down for its town doesn't hide the same job in another town", () => {
  const ledger = new Ledger(":memory:");
  const at = (id: string, location: string): Job => ({ id, source: "t", company: "Acme", title: "Program Coordinator", location, remote: false, url: `https://x.example/${id}`, applyUrl: `https://x.example/${id}`, description: "", autoApplicable: true });
  ledger.addJobs([at("ny", "New York, NY")], "b:1");
  assert.equal(ledger.addJobs([at("chi", "Chicago, IL")], "b:1").fresh, 0, "one application at a time for the same title");
  ledger.setStatus("ny", "rejected", { reason: "location: New York, NY" });
  assert.equal(ledger.addJobs([at("chi", "Chicago, IL")], "b:1").fresh, 1);
  assert.equal(ledger.addJobs([at("chi", "Chicago, IL"), at("ny", "New York, NY")], "b:1").fresh, 0);
  ledger.close();
});
