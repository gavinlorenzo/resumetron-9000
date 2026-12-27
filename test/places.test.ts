import assert from "node:assert/strict";
import { test } from "node:test";
import { placeProblem, tooVague, wholeState } from "../src/places.ts";
import { loadAnswers, loadConfig, loadGoal, workspaceAt } from "../src/workspace.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const goal = { locations: ["Springfield", "Cleveland, GA"], remoteOk: true, remoteOnly: false };
const home = { country: "United States", state: "IL" };
const why = (location: string, extra: { remote?: boolean; title?: string; remoteRegions?: string[] } = {}) => placeProblem({ location, title: "Clerk", remote: false, ...extra }, goal, home);

test("a town is matched in its own state", () => {
  assert.equal(why("Springfield, IL"), null);
  assert.equal(why("Springfield"), null);
  assert.ok(why("Springfield, Missouri"), "a town given without a state is in the seeker's own");
  assert.equal(why("US GA, Cleveland"), null);
  assert.ok(why("Cleveland, OH"));
  assert.ok(why("Chicago, IL"));
});

test("a posting that names only the country is left for the judge, unless remote work is out", () => {
  assert.equal(why("United States"), null);
  assert.equal(why("USA"), null);
  assert.ok(why("Austin, United States"));
  assert.ok(placeProblem({ location: "United States", title: "Clerk", remote: false }, { ...goal, remoteOk: false }, home));
});

test("a remote job is out only when its listing limits it to somewhere else", () => {
  const remote = (location: string, extra = {}) => why(location, { remote: true, ...extra });
  assert.equal(remote("Remote - United States"), null);
  assert.equal(remote("Remote"), null);
  assert.equal(remote("Remote (Austin, TX)"), null, "an office city isn't a limit");
  assert.equal(remote("Remote - Illinois, Texas"), null);
  assert.match(remote("Texas, Remote; Ohio, Remote")!, /remote only from Texas, Ohio/);
  assert.match(remote("Remote", { title: "Work at Home Agent (NM)" })!, /New Mexico/);
  assert.match(remote("Remote", { title: "Customer Success Associate - India" })!, /India/);
  assert.match(remote("Remote", { title: "Help Desk Technician - Arizona or Texas" })!, /Arizona, Texas/);
  assert.equal(remote("Remote", { title: "Support Associate - US and Canada" }), null);
  assert.match(remote("Remote - London, UK")!, /remote only from/);
  for (const city of ["New York, NY (Remote)", "Remote - New York, NY", "New York, New York", "Washington, DC (Remote)"]) assert.equal(remote(city), null, city);
  assert.equal(remote("Remote - US or Canada"), null);
  assert.match(remote("Remote", { remoteRegions: ["Canada"] })!, /Canada/);
});

test("a whole state as a location takes that state, and a town never takes its namesake abroad", () => {
  const at = (location: string, wanted: string[]) => placeProblem({ location, title: "Clerk", remote: false }, { locations: wanted, remoteOk: true, remoteOnly: false }, { country: "United States", state: "GA" });
  for (const state of ["GA", "Georgia"]) {
    for (const ok of ["Macon, GA", "Savannah, Georgia, United States"]) assert.equal(at(ok, [state]), null, ok);
    for (const no of ["London, United Kingdom", "Singapore", "Paris", "Not specified", "Athens, Attica, Greece", "Austin, TX"]) assert.ok(at(no, [state]), no);
  }
  assert.equal(at("Athens, GA", ["Athens"]), null);
  assert.equal(at("Athens", ["Athens"]), null);
  assert.ok(at("Athens, Attica, Greece", ["Athens"]));
});

test("the ways people write a place", () => {
  const at = (wanted: string, location: string) => placeProblem({ location, title: "Clerk", remote: false }, { locations: [wanted], remoteOk: true, remoteOnly: false }, { country: "United States", state: "IL" });
  for (const wanted of ["Greater Springfield, IL", "Springfield area, IL", "within 30 miles of Springfield, IL", "Springfield IL", "Springfield", "Central Illinois", "Anywhere in Illinois", "United States"]) assert.equal(at(wanted, "Springfield, Illinois, United States"), null, wanted);
  assert.equal(at("NYC", "New York, NY"), null);
  assert.equal(at("St. Louis, MO", "Saint Louis, MO"), null);
  for (const [wanted, location] of [["Paris, IL", "Paris, France"], ["Washington, DC", "Seattle, Washington"], ["New York, NY", "Buffalo, New York"], ["Greater Springfield, IL", "Springfield, MA"], ["United States", "London, United Kingdom"]]) assert.ok(at(wanted, location), `${wanted} is not ${location}`);
  assert.equal(at("Washington, DC", "Washington, DC"), null);
  assert.equal(at("New York, NY", "New York, New York"), null);
  for (const loc of ["Chicago/New York", "Chicago or New York", "Chicago/Springfield, IL"]) assert.equal(at("Chicago, IL", loc), null, loc);
  assert.ok(at("Dallas, GA", "Dallas/Fort Worth, TX"));
  assert.ok(tooVague("Sangamon County, IL") && tooVague("Bay Area") && !tooVague("Sun Valley, ID") && !tooVague("Springfield, IL"));
});

test("two places in one line, a ZIP code, and a state on its own", () => {
  const at = (wanted: string, location: string) => placeProblem({ location, title: "Clerk", remote: false }, { locations: [wanted], remoteOk: true, remoteOnly: false }, { country: "United States", state: "IL" });
  for (const wanted of ["Chicago or Springfield", "Chicago/Springfield, IL", "Springfield IL 62701", "Springfield, IL 62701"]) assert.equal(at(wanted, "Springfield, IL"), null, wanted);
  assert.ok(tooVague("Chicagoland"));
  assert.ok(wholeState("IL") && wholeState("Illinois") && !wholeState("Springfield, IL") && !wholeState("Washington, DC") && !wholeState("New York, NY"));
});

test("a misspelled setting is an error in every file, and so is a number on the wrong scale", () => {
  const dir = mkdtempSync(join(tmpdir(), "rt-"));
  const w = workspaceAt(dir);
  const provider = "provider: { type: openai, model: test }\n";
  const config = (text: string) => (writeFileSync(w.config, provider + text), () => loadConfig(w));
  const goal = (text: string) => (writeFileSync(w.goal, text), () => loadGoal(w));
  try {
    assert.throws(config("outreach: { enable: false }"), /"outreach\.enable"/);
    assert.throws(config("quota: { maxperday: 2 }"), /"quota\.maxperday"/);
    assert.throws(config("matching: { minFit: 0.7 }"), /0 to 100/);
    assert.equal(config("quota: { maxPerDay: 2 }")().quota.maxPerDay, 2);
    assert.throws(goal("location: [Springfield]"), /"location"/);
    assert.throws(goal("eligibility: { citizen: true }"), /"eligibility\.citizen"/);
    assert.throws(goal("minSalary: 18"), /year/);
    assert.throws(goal("remoteOk: false\nremoteOnly: true"), /no job would fit/);
    writeFileSync(w.answers, "answer:\n  - { match: a, answer: b }\n");
    assert.throws(() => loadAnswers(w), /"answer"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a posting in several cities counts when one of them is wanted", () => {
  const at = (location: string) => placeProblem({ location, title: "Clerk", remote: false }, { locations: ["Chicago, IL"], remoteOk: true, remoteOnly: false }, { country: "United States", state: "IL" });
  for (const ok of ["New York / Chicago / Denver", "Chicago, New York", "Boston; Chicago; Dallas; New York", "Austin, TX | Chicago, IL"]) assert.equal(at(ok), null, ok);
  for (const no of ["Boston; Dallas; New York", "Buffalo, New York", "Austin, TX; Boston, MA"]) assert.ok(at(no), no);
  for (const wanted of ["Chicago suburbs", "within an hour of Chicago"]) assert.equal(placeProblem({ location: "Chicago, IL", title: "Clerk", remote: false }, { locations: [wanted], remoteOk: true, remoteOnly: false }, { country: "United States", state: "IL" }), null, wanted);
  assert.ok(tooVague("60601"));
  for (const wanted of ["chicago il", "Chicago Illinois", "Chicago and suburbs"]) assert.equal(placeProblem({ location: "Chicago, IL", title: "Clerk", remote: false }, { locations: [wanted], remoteOk: true, remoteOnly: false }, { country: "United States", state: "IL" }), null, wanted);
});

test("an employer to avoid is avoided under a longer or shorter name", async () => {
  const { namesEmployer } = await import("../src/ledger.ts");
  for (const [said, posted] of [["Acme", "Acme Foods, Inc."], ["Walmart", "Walmart Stores, Inc."], ["Solaris Health", "Solaris Health Holdings"], ["JP Morgan", "JPMorgan Chase & Co."], ["Acme Foods Group", "Acme"], ["Chase", "JPMorgan Chase & Co."], ["Springfield", "City of Springfield"]]) assert.ok(namesEmployer(said, posted), `${said} / ${posted}`);
  for (const [said, posted] of [["Target", "Targeted Solutions"], ["Acme Foods", "Acme Paper"], ["", "Acme"]]) assert.ok(!namesEmployer(said, posted), `${said} / ${posted}`);
});

test("goal.yaml understands the ways people write a setting", async () => {
  const { GoalFile } = await import("../src/schema.ts");
  const g = GoalFile.parse({ breadth: "Broad", locations: "Springfield, IL", minSalary: "$45,000", remoteOk: "yes", eligibility: { yearsExperience: "1", degree: "Bachelor of Arts", languages: "Spanish", usCitizen: "yes" } });
  assert.deepEqual([g.breadth, g.locations, g.minSalary, g.remoteOk], ["broad", ["Springfield, IL"], 45000, true]);
  assert.deepEqual([g.eligibility.yearsExperience, g.eligibility.degree, g.eligibility.languages, g.eligibility.usCitizen], [1, "bachelor", ["Spanish"], true]);
  const lists = GoalFile.parse({ blockedCompanies: "Chase, Walmart", titleExclude: "Senior; Director", locations: "Chicago, IL; Peoria, IL", minSalary: "$45,000 per year" });
  assert.deepEqual([lists.blockedCompanies, lists.titleExclude, lists.locations, lists.minSalary], [["Chase", "Walmart"], ["Senior", "Director"], ["Chicago, IL", "Peoria, IL"], 45000]);
  assert.deepEqual(GoalFile.parse({ locations: "Chicago, IL, Peoria, IL" }).locations, ["Chicago, IL", "Peoria, IL"]);
  assert.deepEqual(GoalFile.parse({ locations: "Springfield and Chicago" }).locations, ["Springfield", "Chicago"]);
  assert.deepEqual(GoalFile.parse({ locations: "Springfield, Illinois, Chicago, Illinois" }).locations, ["Springfield, Illinois", "Chicago, Illinois"]);
  assert.deepEqual(GoalFile.parse({ locations: ["Springfield", "Chicago", "IL"] }).locations, ["Springfield", "Chicago, IL"]);
  assert.deepEqual(GoalFile.parse({ locations: ["Chicago, IL", "WI"] }).locations, ["Chicago, IL", "WI"]);
  assert.equal(GoalFile.parse({ eligibility: { degree: "Master's in progress" } }).eligibility.degree, null, "their schools say what they finished before");
  assert.equal(GoalFile.parse({ minSalary: "$22/hr" }).minSalary, 45760);
  assert.equal(GoalFile.parse({ eligibility: { degree: "Bachelor's, expected 2027" } }).eligibility.degree, "none");
  assert.deepEqual(GoalFile.parse({ locations: "Springfield, Illinois" }).locations, ["Springfield, Illinois"]);
});

test("a degree counts as finished only when that is plainly what was written", async () => {
  const { GoalFile } = await import("../src/schema.ts");
  const read = (degree: string) => {
    const goal = GoalFile.safeParse({ eligibility: { degree } });
    return goal.success ? goal.data.eligibility.degree : "refused";
  };
  for (const [said, held] of [
    ["Bachelor of Science in Cybersecurity", "bachelor"], ["B.S.", "bachelor"], ["Bachelor's 2019", "bachelor"], ["Ph.D.", "doctorate"],
    ["Bachelor's (not finished)", "none"], ["Bachelor's in Communication Studies", "bachelor"], ["BA in Environmental Studies", "bachelor"], ["Bachelor's in Student Affairs", "bachelor"], ["Master of Arts in International Studies, 2019", "master"], ["BA, third year of study", "none"], ["bachelor's student", "none"], ["bachelor, incomplete", "none"], ["bachelor's, working on my master's", "bachelor"], ["BA in Economics; MBA student", "bachelor"], ["Bachelor's degree, currently pursuing an MBA", "bachelor"], ["master's student", null], ["PhD candidate", null], ["some college", "none"],
    ["Bachelor's, almost", "refused"], ["BA in History left studies early", "refused"], ["BA in History still in studies", "refused"], ["BA in History studies on hold", "refused"], ["BA in History with one semester of study left", "refused"], ["Bachelor's in nursing which I study now", "refused"], ["Bachelor's in nursing second year", "refused"], ["BA in History with honors", "bachelor"], ["Bachelor's, now pursuing a master's", "bachelor"], ["two years of college", "refused"],
  ]) assert.equal(read(said!), held, said!);
});

test("a town named like a state is a town", () => {
  const at = (location: string) => placeProblem({ title: "Clerk", location, remote: false }, { locations: ["Washington, IL"], remoteOk: false, remoteOnly: false }, { country: "United States", state: "IL" });
  assert.equal(wholeState("Washington, IL"), false);
  assert.equal(at("Washington, IL"), null);
  assert.ok(at("Seattle, Washington"));
});

test("two cities written with a hyphen are both searched", async () => {
  const at = (location: string, wanted: string, state: string) => placeProblem({ title: "Clerk", location, remote: false }, { locations: [wanted], remoteOk: false, remoteOnly: false }, { country: "United States", state });
  for (const city of ["Raleigh, NC", "Durham, NC"]) assert.equal(at(city, "Raleigh-Durham, NC", "NC"), null);
  assert.equal(at("Minneapolis, MN", "Minneapolis-St. Paul, MN", "MN"), null);
  assert.equal(at("Winston-Salem, NC", "Winston-Salem, NC", "NC"), null);
  assert.ok(at("Charlotte, NC", "Raleigh-Durham, NC", "NC"));
});
