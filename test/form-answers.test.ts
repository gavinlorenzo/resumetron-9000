import assert from "node:assert/strict";
import { test } from "node:test";

test("an answer matches the option that means the same thing, and only that one", async () => {
  const { matchOption } = await import("../src/forms/resolve.ts");
  const levels = ["High School", "Some College", "College Degree"];
  assert.equal(matchOption("Bachelor's Degree", levels), "College Degree");
  assert.equal(matchOption("B.A.", levels), "College Degree");
  assert.equal(matchOption("Associate's Degree", levels), undefined, "an associate's isn't read as this list's college degree");
  assert.equal(matchOption("Bachelor's Degree", ["High School Diploma / GED", "Some college, no degree", "4-year degree", "Graduate degree"]), "4-year degree");
  assert.equal(matchOption("Master's Degree", ["High School", "Bachelor's", "Graduate Degree"]), "Graduate Degree");
  assert.equal(matchOption("Bachelor's Degree", ["Bachelor of Arts", "Bachelor of Science", "Master's"]), undefined, "two options mean it; you choose");
  assert.equal(matchOption("High School", ["High school diploma or equivalent", "Some college"]), "High school diploma or equivalent");
  assert.equal(matchOption("United States", ["Canada", "USA", "Mexico"]), "USA");
  assert.equal(matchOption("I prefer not to say", ["Yes", "No", "I don't wish to answer"]), "I don't wish to answer");
  assert.equal(matchOption("Yes", ["Bachelor's", "Master's"]), undefined);
  assert.equal(matchOption("Yes", ["Yes, I'm a citizen", "Yes, but I need a visa", "No"]), undefined, "which yes is yours to say");
  const earned = ["Associates", "Bachelors", "Masters", "P.H.D", "No Degree"];
  assert.equal(matchOption("Bachelor's Degree", earned), "Bachelors");
  assert.equal(matchOption("Master's Degree", earned), "Masters");
  assert.equal(matchOption("Associate's Degree", earned), "Associates");
  assert.equal(matchOption("Some College", earned), "No Degree");
  assert.equal(matchOption("Advanced", ["Basic", "Professional", "Native"]), "Professional");
  assert.equal(matchOption("Native", ["Basic", "Professional", "Native or bilingual proficiency"]), "Native or bilingual proficiency");
  assert.equal(matchOption("Native", ["Elementary", "Bilingual"]), "Bilingual");
  assert.equal(matchOption("Advanced", ["Beginner", "Intermediate", "Fluent", "Native"]), undefined, "fluent isn't assumed");
  assert.equal(matchOption("Bilingual", ["White", "Native Hawaiian or Other Pacific Islander"]), undefined, "a language level is never a race");
});

test("a gender answer matches the form's other common wording", async () => {
  const { matchOption } = await import("../src/forms/resolve.ts");
  assert.equal(matchOption("Female", ["Woman", "Man", "Non-Binary", "I don't wish to answer"]), "Woman");
  assert.equal(matchOption("Female", ["Female", "Male"]), "Female");
  assert.equal(matchOption("Male", ["Woman", "Man"]), "Man");
});

test("a degree counts only once it is finished, and the highest one is given", async () => {
  const { attained, inProgress } = await import("../src/forms/background.ts");
  const march = new Date(2026, 2, 1);
  assert.equal(inProgress("Aug 2022 - May 2026", march), true);
  assert.equal(inProgress("Aug 2022 - May 2026", new Date(2026, 5, 2)), false);
  assert.equal(inProgress("2022 - 2026", march), true, "a bare year isn't over yet");
  assert.equal(inProgress("05/2025", march), false);
  const pool = (...entries: [string, string][]) => ({ sections: [{ type: "education", entries: entries.map(([degree, date]) => ({ degree, date })) }] }) as unknown as Parameters<typeof attained>[0];
  assert.equal(attained(pool(["Bachelor of Arts", "Aug 2022 - May 2026"]), march), "Some College");
  assert.equal(attained(pool(["Associate of Science in Nursing", "2023"], ["Bachelor of Arts", "2012"]), march), "Bachelor's Degree");
  assert.equal(attained(pool(["MSW", "2020"], ["BA", "2016"]), march), "Master's Degree");
  assert.equal(attained(pool(["Licentiate", "2020"], ["BA", "2016"]), march), undefined, "it may be the higher one");
});

test("an answer never picks the option that says the opposite", async () => {
  const { matchOption } = await import("../src/forms/resolve.ts");
  assert.equal(matchOption("veteran", ["I am a protected veteran", "I am not a protected veteran"]), "I am a protected veteran");
  assert.equal(matchOption("veteran", ["I am not a protected veteran", "I don't wish to answer"]), undefined);
  assert.equal(matchOption("disabled", ["Yes", "No, I am not disabled"]), undefined);
  assert.equal(matchOption("authorized", ["Not authorized", "Other"]), undefined);
});

test("questions about using AI for the application are the person's, and questions about AI skills are not", async () => {
  const { asksAboutAiUse } = await import("../src/forms/resolve.ts");
  for (const q of ["Did you use AI to write any part of this application?", "Are you a real person?", "Was your cover letter generated with ChatGPT?", "Did you use an AI notetaker or ChatGPT to prepare your application?"]) assert.equal(asksAboutAiUse(q), true, q);
  for (const q of ["Do you have experience using AI tools?", "Describe a project where you used language models", "Email", "Cover letter", "Interview Recording Consent: we use an AI Notetaker to record and transcribe our interviews, so your responses are captured accurately"]) assert.equal(asksAboutAiUse(q), false, q);
});

test("a degree they left without is never claimed", async () => {
  const { attained } = await import("../src/forms/background.ts");
  const pool = (degree: string, date: string, left: string[] = []) => ({ sections: [{ type: "education", entries: [{ degree, date, left, right: [] }] }] }) as unknown as Parameters<typeof attained>[0];
  assert.equal(attained(pool("Coursework toward Bachelor of Arts (90 credits, degree not completed)", "2016 - 2018")), "Some College");
  assert.equal(attained(pool("Bachelor of Science", "2016 - 2018", ["Did not finish"])), "Some College");
  assert.equal(attained(pool("Bachelor of Science", "2016 - 2020", ["Relevant coursework: Statistics"])), "Bachelor's Degree");
});

test("a name splits only where it plainly does", async () => {
  const { nameParts } = await import("../src/forms/background.ts");
  assert.deepEqual(nameParts({ name: "Ana Ruiz, PMP" }), { first: "Ana", last: "Ruiz" });
  assert.deepEqual(nameParts({ name: "Dr. Ana Ruiz" }), { first: "Ana", last: "Ruiz" });
  assert.deepEqual(nameParts({ name: "Ana M. Ruiz" }), { first: "Ana", last: "Ruiz" });
  assert.deepEqual(nameParts({ name: "Jan van der Berg" }), { first: "Jan", last: "van der Berg" });
  assert.deepEqual(nameParts({ name: "Mary Ann Smith" }), {}, "theirs to say");
  assert.deepEqual(nameParts({ name: "Mary Ann Smith", lastName: "Smith" }), { first: "Mary Ann", last: "Smith" });
});

test("what was sent to an employer beats a saved answer that says nothing was", async () => {
  const { formInputs, examplePool } = await import("./helpers.ts");
  const { resolveFields, exactMatch } = await import("../src/forms/resolve.ts");
  const label = "Have you previously applied to Acme?";
  const field = { rtId: "a", kind: "radio" as const, label, required: true, options: ["Yes", "No"] };
  const answers = [{ match: exactMatch(label), answer: "No" }];
  const value = async (sentBefore?: string[]) => (await resolveFields([field], formInputs(examplePool(), answers, { sentBefore }))).map((r) => r.status === "fill" && r.value);
  assert.deepEqual(await value(), ["No"]);
  assert.deepEqual(await value(["Analyst, on 2026-12-01"]), ["Yes"]);
});

test("a job they have left is their most recent one, never their current one", async () => {
  const { formInputs, examplePool } = await import("./helpers.ts");
  const { resolveFields } = await import("../src/forms/resolve.ts");
  const ask = async (label: string) => (await resolveFields([{ rtId: "a", kind: "text", label, required: true, options: [] }], formInputs(examplePool()))).map((r) => (r.status === "fill" ? r.value : r.status))[0];
  assert.equal(await ask("Current title"), "needs_human");
  assert.equal(await ask("Current company"), "needs_human");
  assert.equal(await ask("Most recent job title"), "Policy Intern");
});

test("an option that says more than the answer is never picked", async () => {
  const { matchOption } = await import("../src/forms/resolve.ts");
  assert.equal(matchOption("Bachelor's Degree", ["High School", "Bachelor's degree (in progress)"]), undefined);
  assert.equal(matchOption("Bachelor's Degree", ["Bachelor's degree (in progress)", "Bachelor's degree (completed)"]), "Bachelor's degree (completed)");
  assert.equal(matchOption("White", ["White (Hispanic)", "Asian"]), undefined);
  assert.equal(matchOption("White", ["White (Not Hispanic or Latino)", "Asian"]), "White (Not Hispanic or Latino)");
  assert.equal(matchOption("Veteran", ["Veteran with disability", "Other"]), undefined);
});

test("the top of a stated pay range fills the box for the most", async () => {
  const { formInputs, examplePool } = await import("./helpers.ts");
  const { resolveFields } = await import("../src/forms/resolve.ts");
  const box = (label: string, options: string[] = []) => ({ rtId: label, kind: options.length ? ("select" as const) : ("text" as const), label, required: true, options });
  const { exactMatch } = await import("../src/forms/resolve.ts");
  const fields = [box("Desired pay"), box("Desired pay (up to)"), box("Desired pay (pay period)", ["Hourly", "Yearly"])];
  const r = await resolveFields(fields, formInputs(examplePool(), fields.map((f) => ({ match: exactMatch(f.label), answer: f.options.length ? "Yearly" : "$48,000 to $55,000 a year" }))));
  assert.deepEqual(r.map((x) => x.status === "fill" && x.value), ["48000", "55000", "Yearly"]);
});

test("an answer about one posting is not a standing answer", async () => {
  const { aboutThisJob } = await import("../src/forms/judge.ts");
  for (const q of ["Can you work the schedule described above?", "Are you comfortable with the salary range listed in this posting?", "Are you able to commute to this office location?", "Do you meet the minimum qualifications for this position?", "Why are you interested in this role?"]) assert.equal(aboutThisJob(q), true, q);
  for (const q of ["Will you require sponsorship for this position?", "Do you have a driver's license?", "Are you at least 18 years old?", "How did you hear about this job?", "Desired pay"]) assert.equal(aboutThisJob(q), false, q);
  const { formInputs, examplePool } = await import("./helpers.ts");
  const { resolveFields, exactMatch } = await import("../src/forms/resolve.ts");
  const label = "Can you work the schedule described above?";
  const llm = { complete: async () => ({ text: '{"questions": []}', usage: { input: 1, output: 1, cached: 0 } }) };
  const [r] = await resolveFields([{ rtId: "a", kind: "radio", label, required: true, options: ["Yes", "No"] }], formInputs(examplePool(), [{ match: exactMatch(label), answer: "Yes" }], { llm }));
  assert.equal(r.status, "needs_human", "read against this posting, not repeated");
});

test("only a question about applying to this employer is answered from the record", async () => {
  const { formInputs, examplePool } = await import("./helpers.ts");
  const { resolveFields } = await import("../src/forms/resolve.ts");
  const llm = { complete: async () => ({ text: '{"questions": []}', usage: { input: 1, output: 1, cached: 0 } }) };
  const ask = async (label: string) => (await resolveFields([{ rtId: "a", kind: "radio", label, required: true, options: ["Yes", "No"] }], formInputs(examplePool(), [], { llm, sentBefore: ["Analyst, on 2026-12-01"] }))).map((r) => (r.status === "fill" ? r.value : r.status))[0];
  for (const q of ["Have you ever applied for a security clearance before?", "Have you ever applied for unemployment or disability benefits in the past?", "Have you already applied for a work visa or green card?", "Have you previously applied for this position?", "Have you ever applied for a US visa?"]) assert.equal(await ask(q), "needs_human", q);
  for (const q of ["Have you applied for a job with us before?", "Have you previously applied to Acme?", "Have you ever applied here?", "Have you ever applied for a position at Acme?"]) assert.equal(await ask(q), "Yes", q);
});

test("a degree still in progress is never given as a plain \"Degree\"", async () => {
  const { formInputs, examplePool } = await import("./helpers.ts");
  const { resolveFields } = await import("../src/forms/resolve.ts");
  const student = examplePool();
  for (const s of student.sections) if (s.type === "education") s.entries[0].date = "Aug 2026 - May 2030";
  const field = (label: string) => ({ rtId: label, kind: "text" as const, label, required: true, options: [] });
  const status = async (...labels: string[]) => (await resolveFields(labels.map(field), formInputs(student, [])))[0].status;
  assert.equal(await status("Degree", "School"), "needs_human");
  assert.equal(await status("Degree", "Expected graduation date"), "fill");
  assert.equal(await status("Degree", "School: End date year"), "fill");
  assert.equal(await status("Degree", "Highest level of education completed"), "fill");
  for (const other of ["Expected start date", "Employer 1: End date", "Are you able to work until the end of the year?", "Are you a high school graduate?", "Training completion date"]) assert.equal(await status("Degree", other), "needs_human", other);
});

test("a degree nobody finished is never given as finished", async () => {
  const { formInputs, examplePool } = await import("./helpers.ts");
  const { resolveFields } = await import("../src/forms/resolve.ts");
  const { Goal } = await import("../src/schema.ts");
  const answers = async (degree: string, left: string[], stated: "none" | "bachelor" | "master" | null) => {
    const pool = examplePool();
    for (const s of pool.sections) if (s.type === "education") s.entries = [{ ...s.entries[0], degree, date: "2019 - 2024", left, right: [] }];
    const inp = formInputs(pool, []);
    inp.applicant.goal = Goal.parse({ eligibility: { degree: stated } });
    const got = await resolveFields(["Degree", "Highest level of education completed"].map((label) => ({ rtId: label, kind: "text" as const, label, required: true, options: [] })), inp);
    return got.map((r) => (r.status === "fill" ? r.value : null));
  };
  assert.deepEqual(await answers("Ph.D. Candidate, History", [], "master"), [null, "Master's Degree"]);
  assert.deepEqual(await answers("Ph.D., History (ABD)", [], null), [null, null]);
  assert.deepEqual(await answers("Bachelor of Arts", ["60 credits completed"], null), [null, null]);
  assert.equal((await answers("Bachelor of Arts", [], "none"))[0], null, "they say they have none");
  assert.deepEqual(await answers("Bachelor of Arts, American Studies, minor in History", [], null), ["Bachelor's Degree", "Bachelor's Degree"]);
  assert.deepEqual(await answers("Bachelor of Arts", ["30 graduate credits in statistics"], "bachelor"), ["Bachelor's Degree", "Bachelor's Degree"]);
});

test("New Mexico is not Mexico", async () => {
  const { placeProblem } = await import("../src/places.ts");
  const at = (title: string) => placeProblem({ title, location: "Remote", remote: true }, { locations: [], remoteOk: true, remoteOnly: true }, { country: "United States", state: "NM" });
  assert.equal(at("Help Desk Technician - New Mexico"), null);
  assert.match(at("Help Desk Technician - Mexico")!, /Mexico/);
});

test("a degree someone is still studying for never counts as finished, whatever the goal says", async () => {
  const { formInputs, examplePool } = await import("./helpers.ts");
  const { resolveFields } = await import("../src/forms/resolve.ts");
  const { statements } = await import("../src/forms/judge.ts");
  const { Goal } = await import("../src/schema.ts");
  const goal = Goal.parse({ eligibility: { degree: "bachelor" } });
  const student = examplePool();
  for (const s of student.sections) if (s.type === "education") Object.assign(s.entries[0], { degree: "Bachelor of Arts", date: "Expected May 2028" });
  const inputs = formInputs(student, []);
  const field = { rtId: "a", kind: "text" as const, label: "Highest level of education completed", required: true, options: [] };
  const [r] = await resolveFields([field], { ...inputs, applicant: { ...inputs.applicant, goal } });
  assert.equal(r.status === "fill" && r.value, "Some College");
  assert.ok(!statements({ pool: student, bank: { answers: [] }, goal }).some((s) => /Highest degree/.test(s)));
});

test("a requirement the posting waives, or a range that starts low, turns nobody away", async () => {
  const { checkGates } = await import("../src/gates.ts");
  const { Goal } = await import("../src/schema.ts");
  const el = Goal.parse({ eligibility: { degree: "none", yearsExperience: 1 } }).eligibility;
  const rejects = (description: string) => Boolean(checkGates({ title: "Clerk", description }, el).reject);
  assert.equal(rejects("A bachelor's degree is not required for this role."), false);
  assert.equal(rejects("A bachelor's degree is required for this role."), true);
  assert.equal(rejects("Minimum of three to 5 years of experience."), false);
  assert.equal(rejects("Minimum of five to 7 years of experience."), true);
});

test("an application nobody confirmed doesn't answer whether they applied before", async () => {
  const { formInputs, examplePool } = await import("./helpers.ts");
  const { resolveFields } = await import("../src/forms/resolve.ts");
  const { MAY_NOT_HAVE_ARRIVED } = await import("../src/ledger.ts");
  const ask = async (...sentBefore: string[]) => (await resolveFields([{ rtId: "a", kind: "radio", label: "Have you applied to us before?", required: true, options: ["Yes", "No"] }], formInputs(examplePool(), [], { sentBefore })))[0].status;
  assert.equal(await ask(`Clerk, on 2026-12-01${MAY_NOT_HAVE_ARRIVED}`), "needs_human");
  assert.equal(await ask(`Clerk, on 2026-12-01${MAY_NOT_HAVE_ARRIVED}`, "Analyst, on 2026-12-02"), "fill");
});
