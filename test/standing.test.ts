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
  for (const [q, want] of [["Email", pool.contact.email], ["Email Address", pool.contact.email], ["Address", pool.contact.address], ["How did you hear about us?", "Online job board"], ["Race", "Decline to self-identify"]] as const) assert.equal(await ask(q), want, q);
});

test("nothing is worked out about relatives or customers", async () => {
  for (const q of ["Do you have any family members or relatives who currently work at Acme?", "Are you currently employed by one of our customers?"]) assert.equal(await ask(q, "select"), "needs_human", q);
  assert.equal(await ask("Have you ever worked for Acme?", "select"), "No");
});
