import assert from "node:assert/strict";
import { test } from "node:test";
import { placeProblem } from "../src/places.ts";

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
