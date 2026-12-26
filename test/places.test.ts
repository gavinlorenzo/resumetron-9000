import assert from "node:assert/strict";
import { test } from "node:test";
import { placeProblem, tooVague } from "../src/places.ts";
import { GoalFile } from "../src/schema.ts";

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
  assert.ok(tooVague("Sangamon County, IL") && tooVague("Bay Area") && !tooVague("Sun Valley, ID") && !tooVague("Springfield, IL"));
});

test("a misspelled setting in goal.yaml is an error, and so is an hourly wage as a year's pay", () => {
  assert.throws(() => GoalFile.parse({ location: ["Springfield, IL"] }), /location/);
  assert.throws(() => GoalFile.parse({ eligibility: { citizen: true } }), /citizen/);
  assert.throws(() => GoalFile.parse({ minSalary: 18 }), /year/);
  assert.equal(GoalFile.parse({ locations: ["Springfield, IL"], minSalary: 45000 }).minSalary, 45000);
});
