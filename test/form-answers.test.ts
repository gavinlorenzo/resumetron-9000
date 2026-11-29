import assert from "node:assert/strict";
import { test } from "node:test";
import { workedHereAnswer } from "../src/forms/resolve.ts";
import { examplePool } from "./helpers.ts";

const pool = examplePool();

test("'worked here before?' is answered from the pool's employers, by code", () => {
  assert.equal(workedHereAnswer("Have you previously worked for Corner Cafe?", "Corner Cafe", pool), "Yes");
  assert.equal(workedHereAnswer("Have you ever been employed by us?", "Corner Cafe, Inc.", pool), "Yes");
  assert.equal(workedHereAnswer("Are you currently, or have you previously, worked for Acme?", "Acme", pool), "No");
  assert.equal(workedHereAnswer("Have you worked at this company before?", "Acme Corp", pool), "No");
});

test("'currently employed here' needs a role that runs to the present", () => {
  assert.equal(workedHereAnswer("Are you currently employed by Corner Cafe?", "Corner Cafe", pool), "No");
});

test("questions about other employers or past applications are left alone", () => {
  assert.equal(workedHereAnswer("Have you ever worked for a government agency?", "Acme", pool), undefined);
  assert.equal(workedHereAnswer("Have you previously applied to Acme?", "Acme", pool), undefined);
  assert.equal(workedHereAnswer("Why do you want to work here?", "Acme", pool), undefined);
});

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

test("'Immediately' asked as a start month or year is this month or this year", async () => {
  const { whenNow } = await import("../src/forms/resolve.ts");
  const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  const nov = new Date(2026, 10, 29);
  assert.equal(whenNow("Immediately", months, nov), "November");
  assert.equal(whenNow("Immediately", ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"], nov), "Nov");
  assert.equal(whenNow("Immediately", ["2026", "2027", "2028"], nov), "2026");
  assert.equal(whenNow("Immediately", ["Yes", "No"], nov), "Immediately");
  assert.equal(whenNow("June", months, nov), "June");
});

test("a gender answer matches the form's other common wording", async () => {
  const { matchOption } = await import("../src/forms/resolve.ts");
  assert.equal(matchOption("Female", ["Woman", "Man", "Non-Binary", "I don't wish to answer"]), "Woman");
  assert.equal(matchOption("Female", ["Female", "Male"]), "Female");
  assert.equal(matchOption("Male", ["Woman", "Man"]), "Man");
});
