import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveFields } from "../src/forms/resolve.ts";
import { examplePool } from "./helpers.ts";

const pool = examplePool();
pool.contact.address = "100 Example Street, Springfield, IL 62704";
// The patterns the skill suggests, without word boundaries: the code has to cope with these.
const bank = {
  answers: [
    { match: "authori[sz]ed to work|able to work", answer: "Yes" },
    { match: "sponsor", answer: "No" },
    { match: "18 years|over the age of 18", answer: "Yes" },
    { match: "how did you hear", answer: "Online job board" },
    { match: "gender|race|ethnic|hispanic|veteran|disab", answer: "Decline to self-identify" },
    { match: "privacy|acknowledg|agree", answer: "Yes" },
  ],
};
const ask = async (label: string, kind = "text") => {
  const f = { rtId: "1", kind, label, required: true, options: kind === "select" ? ["Yes", "No"] : [] } as any;
  const [r] = await resolveFields([f], { pool, bank, job: { company: "Acme", title: "Clerk", description: "" } as any, resumePath: "r.pdf", resumeText: "", draftLater: true });
  return r.status === "fill" ? r.value : r.status;
};

test("legal questions are answered the way round they are asked", async () => {
  for (const [q, want] of [
    ["Will you now or in the future require sponsorship?", "No"],
    ["Are you able to work in the United States without visa sponsorship?", "Yes"],
    ["Are you legally authorized to work in the US without sponsorship?", "Yes"],
    ["I do not require sponsorship", "needs_human"],
    ["Are you legally authorized to work in the United States?", "Yes"],
    ["Are you over the age of 18?", "Yes"],
    ["Are you at least 18 years of age?", "Yes"],
    ["Are you 18 years or older?", "Yes"],
    ["Are you under 18 years of age?", "No"],
    ["Are you unable to work legally in the US?", "needs_human"],
    ["Please confirm: I acknowledge that this role is not eligible for visa sponsorship", "Yes"],
    ["I certify that I am not a veteran and agree to the terms", "needs_human"],
    ["Are you able to work weekends?", "needs_human"],
    ["Are you legally entitled to work in Canada?", "needs_human"],
    ["You must be authorized to work in either the United States, Mexico or Spain. Are you legally authorized to work there?", "Yes"],
    ["Do you now, or will you in the future, require sponsorship to work in the United States? (Not being a resident will not rule you out)", "No"],
    ["Do you have any signed agreements with a previous employer?", "needs_human"],
    ["Do you agree to our privacy policy?", "Yes"],
    ["Are you currently based in and authorized to work in the U.S. or Canada without sponsorship?", "Yes"],
    ["You must be authorized to work in the U.S. Will you require sponsorship?", "No"],
    ["We can't sponsor visas for this role. Do you require sponsorship?", "No"],
    ["This job is in Germany. Are you legally authorized to work there?", "needs_human"],
  ] as const) assert.equal(await ask(q, "select"), want, q);
});

test("a word inside a question doesn't make it a question about that word", async () => {
  for (const q of [
    "How do you embrace feedback from customers?",
    "Tell us about a time you traced a bug to its cause.",
    "Do you have experience with email and chat support? Please describe.",
    "Describe your experience handling phone support.",
    "Share an example of a gap you identified in a process, how you moved to address it, and walk us through how you solved it.",
  ]) {
    assert.equal(await ask(q), "draft", q);
    assert.equal(await ask(q, "textarea"), "draft", q);
  }
  for (const [q, want] of [["Email", pool.contact.email], ["Email Address", pool.contact.email], ["Address", pool.contact.address], ["How did you hear about us?", "Online job board"], ["Race", "Decline to self-identify"], ["What is the best number to reach you at?", pool.contact.phone], ["How did you learn about this opportunity?", "Online job board"], ["Were you referred by a current employee?", "No"]] as const) assert.equal(await ask(q), want, q);
});

test("nothing is worked out about relatives or customers", async () => {
  for (const q of ["Do you have any family members or relatives who currently work at Acme?", "Are you currently employed by one of our customers?"]) assert.equal(await ask(q, "select"), "needs_human", q);
  assert.equal(await ask("Have you ever worked for Acme?", "select"), "No");
});

test("weekly hours pick the range that holds them, and marketing is declined", async () => {
  const f = (label: string, options: string[], kind = "select") => ({ rtId: label, kind, label, required: true, options }) as any;
  const answers = [{ match: "hours per week", answer: "Up to 25 hours a week" }, { match: "how did you hear", answer: "Online job board" }];
  const student = structuredClone(pool);
  for (const x of student.sections) if (x.type === "education") x.entries[0].date = "2024 - Present";
  const r = await resolveFields(
    [
      f("How many hours per week can you work?", ["10 or less", "Between 10 and 20", "Between 20 and 30"]),
      f("I would like to receive information about training courses", ["Yes", "No"]),
      f("Are you a current student enrolled in a college program?", ["Yes", "No"]),
      f("Are you currently enrolled as a junior?", ["Yes", "No"]),
      f("If you were referred by a friend, please enter their name:", [], "text"),
    ],
    { pool: student, bank: { answers }, job: { company: "Acme", title: "Clerk", description: "" } as any, resumePath: "r.pdf", resumeText: "", draftLater: true },
  );
  assert.deepEqual(r.map((x) => (x.status === "fill" ? x.value : x.status)), ["Between 20 and 30", "No", "Yes", "draft", "N/A"]);
});

test("yes or no goes only where a yes or no is asked for", async () => {
  assert.equal(await ask("We welcome applicants who are legally authorized to work in these U.S. states: Ohio, Texas, Illinois. Which state are you located in?"), "Illinois");
  for (const q of ["In which countries are you legally authorized to work?", "If you require sponsorship, please list your current visa type", "What type of visa sponsorship do you require?"]) assert.equal(await ask(q), "needs_human", q);
  assert.equal(await ask("Do you now or will you ever require sponsorship?"), "No", "a text box that asks yes or no");
});

test("a resume with no country works, and answers given later leave the queue", async () => {
  const { Contact } = await import("../src/schema.ts");
  const c = Contact.parse({ name: "Ana Ruiz", phone: "", email: "a@example.com", links: [""], city: "Columbus", state: "OH", country: "" });
  assert.equal(c.country, "United States");
  assert.equal(c.phone, undefined);
  assert.equal(Contact.parse({ name: "B", state: "Ontario", country: "" }).country, undefined);
  const r = await resolveFields(
    [["Country", "text"], ["Are you legally authorized to work in the United States?", "select"]].map(([label, kind]) => ({ rtId: label, kind, label, required: true, options: kind === "select" ? ["Yes", "No"] : [] }) as any),
    { pool: { ...pool, contact: c }, bank, job: { company: "Acme", title: "Clerk", description: "" } as any, resumePath: "r.pdf", resumeText: "" },
  );
  assert.deepEqual(r.map((x) => x.status === "fill" && x.value), ["United States", "Yes"]);
});

test("a stated pay range is accepted only when it reaches your minimum", async () => {
  const f = { rtId: "1", kind: "select", label: "The hourly rate is between $23.68/hr and $26.50/hr. Does that pay rate meet your expectations?", required: true, options: ["Yes", "No"] } as any;
  for (const [minSalary, want] of [[42_000, "fill"], [70_000, "needs_human"], [null, "needs_human"]] as const) {
    const [r] = await resolveFields([f], { pool, bank, job: { company: "Acme", title: "Clerk", description: "" } as any, resumePath: "r.pdf", resumeText: "", minSalary });
    assert.equal(r.status, want, String(minSalary));
  }
});
