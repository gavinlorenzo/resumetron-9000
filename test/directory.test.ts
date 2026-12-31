import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { gzipSync } from "node:zlib";
import { Directory, type Opening, emptyPlaces } from "../src/directory.ts";
import { Registry, ashbyRemote, breezyPlace } from "../src/registry.ts";
import { learnTitles } from "../src/match.ts";
import { Goal } from "../src/schema.ts";

const dir = mkdtempSync(join(tmpdir(), "rt-dir-"));
const realFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = realFetch;
  rmSync(dir, { recursive: true, force: true });
});

const today = new Date().toISOString();
const row = (n: number, title: string, location: string, extra: object = {}) => ({ company: "acme", title, location, ats: "Lever", url: `https://jobs.lever.co/acme/${n}`, first_seen: today, ...extra });

test("the job index is filtered to jobs that can be applied to, and each one is handed over once", async () => {
  const chunk = [
    row(1, "Policy Analyst", "Remote - US"),
    row(2, "Analyst, Policy", "Springfield, IL"),
    row(3, "Policy Analyst", "Boston, MA"), // too far
    row(4, "Policy Analyst", "Remote - US", { ats: "Unknown" }), // no form Resumetron fills
    row(5, "Policy Analyst", "Remote - US", { first_seen: "2020-01-01" }), // old
    row(6, "Senior Policy Analyst", "Remote - US"), // excluded title
    row(7, "Line Cook", "Springfield, IL"),
    row(8, "Legislative Policy Associate", "Remote - US"),
    row(9, "Chief Legislative Policy Officer", "Remote - US"), // too senior for one year of experience
    ...["Tulsa, OK", "Reno, NV", "Mesa, AZ", "Waco, TX", "Erie, PA"].map((city, i) => row(20 + i, "Remote Policy Analyst", city, { company: "adfarm" })), // one ad in five cities
  ];
  let downloads = 0;
  let updated = "2026-01-01";
  globalThis.fetch = (async (url: string) => {
    if (String(url).endsWith(".json")) return new Response(JSON.stringify({ chunks: ["c0.json.gz"], last_updated: updated }));
    downloads++;
    return new Response(gzipSync(JSON.stringify(chunk)));
  }) as typeof fetch;
  const open = () => new Directory({ dir, goal: Goal.parse({ locations: ["Springfield"], titleExclude: ["Senior"], eligibility: { yearsExperience: 1 } }), home: { country: "United States", state: "IL" }, maxAgeDays: 30, titles: 10_000, workday: false, rank: learnTitles([]), wantsPerson: () => false, log: () => {} });
  const ids = (openings: Opening[]) => openings.map((o) => Number(o[3].split("/").pop())).sort();
  const shown: number[] = [];
  const analysts = async (openings: Opening[]) => {
    shown.push(...ids(openings));
    return openings.filter((o) => /analyst|cook/i.test(o[1]));
  };

  const blocked = new Directory({ dir: join(dir, "blocked"), goal: Goal.parse({ locations: ["Springfield"] }), home: { country: "United States", state: "IL" }, maxAgeDays: 30, titles: 10_000, workday: false, rank: learnTitles([]), wantsPerson: () => false, log: () => {} });
  await blocked.finish([["acme", "Policy Analyst", "Remote - US", "https://jobs.lever.co/acme/1", today]]);
  assert.ok((await blocked.next(1, async (o) => o, (url) => url.endsWith("/1"))).length, "an opening that has to wait doesn't stop new titles from being read");
  downloads = 0;

  const d = open();
  assert.deepEqual(ids(await d.next(1, analysts, (url) => url.endsWith("/1"))), [2], "one that has to wait stays picked");
  assert.deepEqual(shown, [1, 2, 7, 8], "only openings the seeker could apply to are shown");
  assert.deepEqual(ids(await open().next(10, analysts)), [1, 2, 7], "a run that died before reading an opening loses none");
  await d.finish([]);
  assert.deepEqual(ids(await open().next(10, analysts)), [1, 7], "picks are remembered across runs");
  assert.deepEqual(ids(await d.next(10, analysts)), [1, 7]);
  assert.equal(shown.length, 4, "and each title is read once");
  await d.finish([["acme", "Policy Analyst", "Remote - US", "https://jobs.lever.co/acme/1", today]]);
  assert.deepEqual(ids(await d.next(10, analysts)), [1], "a board that didn't answer is asked again");

  await d.readAgain();
  assert.deepEqual(ids(await d.next(10, analysts)), [1, 2, 7], "looser limits put every title up again");

  assert.equal((await d.find("Acme, Inc.", "Policy Analyst (Remote)"))?.[3], "https://jobs.lever.co/acme/1");
  assert.equal(downloads, 1, "downloaded once");
  updated = "2026-01-02";
  await open().find("Acme", "Policy Analyst");
  await open().find("Acme", "Policy Analyst");
  assert.equal(downloads, 2, "and again as soon as there is a newer one");
});

test("employers the index leaves out are read from their own boards", async () => {
  const root = join(dir, "registry");
  const asked: string[] = [];
  const boards: Record<string, string> = {
    "greenhouse/n": ["newco", "gone"].map((b) => JSON.stringify({ ats: "greenhouse", region: "us", board: b, name: `${b} Inc` })).join("\n") + `\n${JSON.stringify({ ats: "greenhouse", region: "eu", board: "euco", name: "Euco" })}`,
    "lever/a": JSON.stringify({ ats: "lever", region: "us", board: "acme", name: "Acme" }), // in the index already
    "paylocity/p": JSON.stringify({ ats: "paylocity", board: "p-1", name: "Payco" }),
  };
  globalThis.fetch = (async (input: string) => {
    const url = String(input);
    asked.push(url);
    if (url.endsWith("jobs_manifest.json")) return new Response(JSON.stringify({ chunks: ["c0.json.gz"] }));
    if (url.endsWith("c0.json.gz")) return new Response(gzipSync(JSON.stringify([row(1, "Policy Analyst", "Remote - US")])));
    const file = url.match(/employers\/boards\/(.+)\.ndjson$/)?.[1];
    if (file) return boards[file] ? new Response(boards[file]) : new Response("", { status: 404 });
    if (url.includes("/boards/newco/")) return new Response(JSON.stringify({ jobs: [{ id: 7, title: "Policy Aide", location: { name: "Remote - US" }, first_published: today }, { id: 8, title: "Policy Aide", location: { name: "Boston, MA" }, first_published: today }, { id: 9, title: "Policy Aide", location: { name: "Remote - US" }, first_published: "2020-01-01" }] }));
    if (url.includes("paylocity.com")) return new Response(`<script>window.pageData = ${JSON.stringify({ Jobs: [{ JobId: 5, JobTitle: "Intake Clerk", LocationName: "Fully Remote", PublishedDate: today, IsRemote: false }] })};</script>`);
    return new Response("", { status: 404 });
  }) as typeof fetch;
  const open = () => new Directory({ dir: root, goal: Goal.parse({ locations: ["Springfield"] }), home: { country: "United States", state: "IL" }, maxAgeDays: 30, titles: 10_000, workday: false, rank: learnTitles([]), wantsPerson: () => false, registry: new Registry({ path: join(root, "boards.json.gz"), minutes: 1, log: () => {} }), log: () => {} });
  const urls = async (d: Directory) => (await d.next(10, async (o) => o)).map((o) => o[3]).sort();
  assert.deepEqual(await urls(open()), ["https://jobs.lever.co/acme/1"], "the first run doesn't wait for them");
  const next = open();
  assert.deepEqual(await urls(next), ["https://job-boards.greenhouse.io/newco/jobs/7", "https://jobs.lever.co/acme/1", "https://recruiting.paylocity.com/recruiting/Jobs/Details/5"]);
  assert.equal(asked.some((u) => /euco|v0\/postings\/acme/.test(u)), false, "a board in the index, or in Europe, isn't read");
  assert.equal((await next.find("Newco", "Policy Aide"))?.[0], "newco Inc");
  asked.length = 0;
  await urls(open());
  assert.deepEqual(asked.filter((u) => !u.endsWith("jobs_manifest.json")), [], "a board just read waits for its next turn");
});

test("the boards that are most overdue are read first, and one with suitable openings is due sooner", async () => {
  const path = join(dir, "overdue.json.gz");
  const board = (name: string, hoursAgo: number, suits: boolean) => ({ ats: "greenhouse", board: name, name, read: new Date(Date.now() - hoursAgo * 3_600_000).toISOString(), openings: suits ? [[name, "Clerk", "Remote", "https://x.example", today]] : [] });
  writeFileSync(path, gzipSync(JSON.stringify({ at: today, key: "k", boards: [board("yesterday", 23.9, true), board("lately", 48, false), board("long", 240, false), board("late", 72, true), { ats: "greenhouse", board: "new", name: "new" }] })));
  const asked: string[] = [];
  globalThis.fetch = (async (url: string) => (asked.push(String(url).split("/")[5]), new Response(JSON.stringify({ jobs: [] })))) as typeof fetch;
  await new Registry({ path, minutes: 1, log: () => {} }).read("k", (jobs) => jobs);
  assert.deepEqual(asked, ["new", "late", "long", "yesterday"]);
});

test("a Breezy job's place: hybrid isn't remote, and an office address doesn't limit a remote job", () => {
  const place = (value: string | undefined, is_remote = true) => breezyPlace({ location: { name: "Houston, TX", city: "Houston", state: { id: "TX", name: "Texas" }, country: { id: "US", name: "United States" }, is_remote, remote_details: value && { value } } });
  assert.deepEqual(place("hybrid"), { location: "Houston, TX", remote: false });
  assert.deepEqual(place("remote"), { location: "Remote (United States)", remote: true });
  assert.deepEqual(place("remote-location"), { location: "Texas", remote: true }, "limited to where Breezy says it is");
  const us = { country: { id: "US", name: "United States" } };
  assert.deepEqual(breezyPlace({ location: { ...us, is_remote: true, remote_details: { value: "remote-location" } }, locations: [us, { ...us, city: "Detroit", state: { id: "MI", name: "Michigan" } }] }), { location: "Remote (United States)", remote: true });
  assert.deepEqual(breezyPlace({ location: { name: "Київ, UA", city: "Київ", country: { id: "UA", name: "Україна" }, is_remote: true, remote_details: { value: "remote" } } }), { location: "Remote (Ukraine)", remote: true });
  assert.deepEqual(place("remote", false), { location: "Houston, TX", remote: false }, "a leftover setting on an on-site job");
});

test("a hybrid job on Ashby isn't remote", () => {
  assert.equal(ashbyRemote({ isRemote: true, workplaceType: "Hybrid" }), false);
  assert.equal(ashbyRemote({ isRemote: true, workplaceType: "Remote" }), true);
  assert.equal(ashbyRemote({ isRemote: true, workplaceType: null }), true);
});

test("a place with no openings is named, once the index covers it", () => {
  const dir = mkdtempSync(join(tmpdir(), "resumetron-places-"));
  const openings = [["Acme", "Clerk", "Springfield, IL", "https://x.example/1", "2026-01-01"], ["Acme", "Clerk", "Remote", "https://x.example/2", "2026-01-01"]];
  writeFileSync(join(dir, "openings.json.gz"), gzipSync(JSON.stringify({ openings, places: ["Springfield, IL", "Springfeild, IL"] })));
  assert.deepEqual(emptyPlaces(dir, ["Springfield, IL", "Springfeild, IL", "Chatham, IL"], { country: "United States", state: "IL" }), ["Springfeild, IL"]);
  assert.deepEqual(emptyPlaces(join(dir, "none"), ["Springfield, IL"], {}), []);
  rmSync(dir, { recursive: true });
});

test("titles like the ones that suited someone go first, once enough jobs are judged", () => {
  const judged = Array.from({ length: 100 }, (_, i) => (i < 20 ? { title: "Intake Coordinator", good: true } : { title: "Fraud Engineer", good: i === 99 }));
  const rank = learnTitles(judged);
  assert.ok(rank("Patient Intake Specialist", 0) > rank("Fraud Engineer II", 0.5), "past verdicts outweigh a word shared with a target role");
  assert.ok(rank("Fraud Analyst", 1) > rank("Fraud Engineer", 0.5), "being close to a target role still counts");
  assert.equal(rank("Zookeeper", 0.4), 0.4, "new words change nothing");
  assert.equal(learnTitles(judged.slice(0, 50))("Fraud Engineer", 0.5), 0.5, "too few verdicts change nothing");
});
