import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { gzipSync } from "node:zlib";
import { Directory, NEARBY } from "../src/directory.ts";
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
  globalThis.fetch = (async (url: string) => {
    if (String(url).endsWith(".json")) return new Response(JSON.stringify({ chunks: ["c0.json.gz"] }));
    downloads++;
    return new Response(gzipSync(JSON.stringify(chunk)));
  }) as typeof fetch;
  const open = () => new Directory({ dir, goal: Goal.parse({ locations: ["Springfield"], titleExclude: ["Senior"], eligibility: { yearsExperience: 1 } }), home: { country: "United States", state: "IL" }, maxAgeDays: 30, workday: false, log: () => {} });
  const ids = (r: { openings: string[][] }) => r.openings.map((o) => Number(o[3].split("/").pop())).sort();

  const d = open();
  assert.deepEqual(ids((await d.search("part time policy analyst", 10)) as any), [1, 2], "word order and working hours don't matter");
  assert.deepEqual(ids((await open().search("policy analyst", 10)) as any), [], "remembered across runs");
  assert.deepEqual(ids((await d.search(NEARBY, 10)) as any), [7], "local openings come whatever their title");
  assert.deepEqual(ids((await d.search("legislative policy analyst", 10)) as any), [8], "a close title counts; one word in common doesn't");
  assert.deepEqual(ids((await d.search("policy intern", 10)) as any), []);
  assert.equal((await d.find("Acme, Inc.", "Policy Analyst (Remote)"))?.[3], "https://jobs.lever.co/acme/1");
  assert.equal(downloads, 1, "one download a day");
});
