import assert from "node:assert/strict";
import { test } from "node:test";
import { applicantKey, statements, topic } from "../src/forms/judge.ts";
import { resolveFields } from "../src/forms/resolve.ts";
import type { Llm } from "../src/llm/index.ts";
import { Contact, Goal } from "../src/schema.ts";
import { examplePool, formInputs } from "./helpers.ts";

const pool = examplePool();
const field = (label: string, options: string[] = [], over = {}) => ({ rtId: label, kind: options.length ? "select" : "text", label, required: true, options, ...over }) as any;
/** A model that gives exactly this reply about the one question it is asked. */
const says = (reply: object): Llm => ({ complete: async () => ({ text: JSON.stringify({ questions: [{ id: "Q1", ...reply }] }), usage: { input: 1, output: 1, cached: 0 } }) });
const YN = ["Yes", "No"];

test("an answer from the model counts only with something the applicant said behind it", async () => {
  const ask = async (label: string, reply: object, options = YN) => (await resolveFields([field(label, options)], formInputs(pool, [{ match: "authori[sz]ed to work", answer: "Yes" }], { llm: says({ verdict: "answer", ...reply }) })))[0];
  const ok = await ask("Can you legally work here?", { answer: "Yes", basis: "S1" });
  assert.equal(ok.status === "fill" && ok.value, "Yes");
  assert.match((ok.status === "fill" && ok.because) || "", /authorized to work.*"Yes"/, "kept, so you can see why");
  assert.equal((await ask("Have you led meetings?", { answer: "Yes", basis: "over 200 residents" })).status, "fill", "a phrase really in their background");
  for (const [why, reply] of [
    ["no basis", { answer: "Yes" }],
    ["a statement that doesn't exist", { answer: "Yes", basis: "S99" }],
    ["an invented quote", { answer: "Yes", basis: "five years of Salesforce" }],
    ["an answer the form doesn't offer", { answer: "Maybe", basis: "S1" }],
  ] as const) assert.equal((await ask("Have you led meetings?", reply)).status, "needs_human", why);
  assert.equal((await ask("Do you have a disability?", { answer: "No", basis: "over 200 residents" })).status, "needs_human", "personal questions are never read out of a resume");
});

test("statements say what was told and nothing more", () => {
  const said = statements({ pool, bank: { answers: [{ match: "\\blinkedin\\b", answer: "" }] }, goal: Goal.parse({ minSalary: 52_000, eligibility: { needsSponsorship: false } }) }).join("\n");
  assert.match(said, /"linkedin", they answer: nothing, because they have none/);
  assert.match(said, /do not need, now or later, visa sponsorship/);
  assert.match(said, /\$25\.00 an hour/);
  assert.doesNotMatch(said, /citizen/, "citizenship wasn't mentioned, so it isn't claimed");
});

test("what a check decided is used again until something the applicant said changes", async () => {
  const inputs = formInputs(pool, [{ match: "weekends", answer: "Yes" }]);
  const [first] = await resolveFields([field("Can you work weekends?", YN)], inputs);
  assert.equal(first.status, "fill");
  const never: Llm = { complete: async () => assert.fail("asked again") };
  const [again] = await resolveFields([field("Can you work weekends?", YN)], { ...inputs, llm: never, known: [{ ...field("Can you work weekends?", YN), status: "fill", value: "Yes", source: "bank" }] });
  assert.equal(again.status, "fill");
  assert.notEqual(applicantKey(inputs.applicant), applicantKey({ pool, bank: { answers: [] } }));
});

test("contact details go in contact fields, and questions that mention one are left to judgment", async () => {
  const p = { ...pool, contact: Contact.parse({ name: "Ana Ruiz", phone: "614-555-0142", email: "a@example.com", links: [""], address: "100 Example Street", city: "Columbus", state: "OH", country: "" }) };
  assert.equal(p.contact.country, "United States", "US resumes rarely name the country");
  assert.equal(Contact.parse({ name: "B", state: "Ontario", country: "" }).country, undefined);
  const r = await resolveFields(
    ["Country", "Email Address", "Phone", "State", "Describe your experience handling phone support.", "Share a gap you identified and how you moved to address it."].map((l) => field(l)),
    formInputs(p),
  );
  assert.deepEqual(r.map((x) => (x.status === "fill" ? x.value : x.status)), ["United States", "a@example.com", "614-555-0142", "Ohio", "draft", "draft"]);
});

test("what a saved answer leaves out is said along with what it covers", () => {
  assert.deepEqual(topic("^(?!.*(background|drug|arbitrat|non-?compete)).*(privacy|\\bagree|terms (of|and))"), { about: "privacy / agree / terms of / and", never: "background / drug / arbitrat / non-compete" });
  assert.deepEqual(topic("authori[sz]ed to work|(legally )?eligible"), { about: "authorized to work / legally eligible", never: undefined });
  const said = statements({ pool, bank: { answers: [{ match: "^(?!.*drug).*consent", answer: "Yes" }] } })[0];
  assert.match(said, /never covers .*drug/);
});

test("the tool speaks for itself only about how the job was found", async () => {
  const said = statements({ pool, bank: { answers: [] } });
  const at = (re: RegExp) => `S${said.findIndex((s) => re.test(s)) + 1}`;
  const ask = async (label: string, options: string[], answer: string, basis: string) => (await resolveFields([field(label, options)], formInputs(pool, [], { llm: says({ verdict: "answer", answer, basis }) })))[0].status;
  const found = at(/online job board/);
  const unreferred = at(/nobody referred/);
  assert.equal(await ask("How did you hear about us?", ["Online Job Board", "Employee"], "Online Job Board", found), "fill");
  assert.equal(await ask("How did you hear about us?", ["Online Job Board", "Employee"], "Employee", found), "needs_human");
  assert.equal(await ask("Were you referred by an employee?", YN, "No", unreferred), "fill");
  assert.equal(await ask("Were you referred by an employee?", YN, "Yes", unreferred), "needs_human");
  assert.equal(await ask("Are you related to or were you referred by an employee?", YN, "No", unreferred), "needs_human", "who they know is theirs to say");
  assert.equal(await ask("Have you ever been convicted of a felony?", YN, "No", unreferred), "needs_human");
  // Neither their list of employers nor "they want this job" settles these, whatever the model says.
  const complete = at(/^Employers on their resume/);
  const willing = at(/everyday work/);
  assert.equal(await ask("Have you ever been fired from a job?", YN, "No", complete), "needs_human");
  assert.equal(await ask("Can you lift 50 pounds?", YN, "Yes", willing), "needs_human");
  assert.equal(await ask("Do you own a reliable vehicle?", YN, "Yes", willing), "needs_human");
  assert.equal(await ask("Are you willing to learn new software?", YN, "Yes", willing), "fill");
});

test("applying for a job never says what someone believes", async () => {
  const inputs = formInputs(pool, []);
  const basis = `S${statements(inputs.applicant).findIndex((s) => s.startsWith("They are applying because")) + 1}`;
  const ask = async (label: string) => (await resolveFields([field(label, YN)], { ...inputs, llm: says({ verdict: "answer", answer: "Yes", basis }) }))[0].status;
  for (const q of ["Are you committed to our mission of protecting abortion access?", "Do you support the Christian mission of Grace Harbor?", "Do you share our values?"]) assert.equal(await ask(q), "needs_human", q);
  assert.equal(await ask("Can you give your full attention during scheduled work hours?"), "fill");
  assert.equal(await ask("Are you comfortable with the posted hours?"), "needs_human");
});
