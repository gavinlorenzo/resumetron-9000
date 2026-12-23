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
