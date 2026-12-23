import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { companyKey, sameJob } from "./ledger.ts";
import { type Home, placeProblem } from "./places.ts";
import type { Goal } from "./schema.ts";
import { errorMessage, normalize, shortHash } from "./util.ts";

// A daily public index of about a million openings, read from employers' own job boards by the
// open-source job-board-aggregator (MIT). It is downloaded once a day and searched on this
// machine, so one download replaces reading thousands of boards. Only openings on hiring systems
// Resumetron can fill, in places the seeker can work, are kept.

const INDEX = "https://raw.githubusercontent.com/Feashliaa/job-board-data/HEAD/data/chunks";
const FILLABLE = new Set(["Greenhouse", "Lever", "Ashby", "Workday"]);

/** A "remote" title posted in this many cities is an advertisement for applicants, not a job... */
const CLONED = 5;
/** ...and an account that posts remote jobs in this many cities does nothing else. */
const CLONING_ACCOUNT = 15;
/** Accounts that repost other employers' jobs on their own board. */
const REPOSTERS = new Set(["jobgether"]);

/** A standing search that returns every opening in the seeker's own places, whatever its title. */
export const NEARBY = "openings near you";

/** company, title, location, url, first seen (YYYY-MM-DD) */
export type Opening = [company: string, title: string, location: string, url: string, seen: string];

interface Cache {
  at: string;
  /** The places the openings were filtered for: a changed goal downloads again. */
  key: string;
  openings: Opening[];
  /** Openings already handed to the campaign, so each search returns the next ones. */
  read: string[];
}

const MODIFIER = new Set("a an and the of for to in at or remote remotely online virtual home work from based part time full seasonal temporary weekend evening entry level junior summer fall spring winter".split(" "));
/** The words of a search that name the work: "part time data entry clerk" -> data, clerk (entry-level words don't count alone). */
const queryWords = (query: string) => {
  const all = normalize(query).replace(/\bdata entry\b/g, "dataentry").split(" ");
  return all.filter((w) => w && !MODIFIER.has(w) && !/^\d+$/.test(w)).map(stem);
};
const stem = (w: string) => (w.length > 4 ? w.replace(/(ies|y)$/, "i").replace(/(ers?|ors?|ing|s)$/, "") : w);
const titleWords = (title: string) => normalize(title).replace(/\bdata entry\b/g, "dataentry").split(" ").map(stem);

export class Directory {
  private cache?: Cache;
  private readonly path: string;
  private readonly opts: { dir: string; goal: Goal; home: Home; maxAgeDays: number; log: (s: string) => void };

  constructor(opts: Directory["opts"]) {
    this.opts = opts;
    this.path = join(opts.dir, "openings.json.gz");
  }

  /** The next unread openings whose title has every word of the search, newest first. */
  async search(query: string, limit: number): Promise<{ openings: Opening[]; more: boolean }> {
    const cache = await this.load();
    const want = queryWords(query);
    const nearby = query === NEARBY;
    if (!want.length && !nearby) return { openings: [], more: false };
    const read = new Set(cache.read);
    const hits = cache.openings.filter((o) => {
      if (read.has(shortHash(o[3]))) return false;
      if (nearby) return this.opts.goal.locations.length > 0 && !placeProblem({ location: o[2], title: o[1], remote: false }, this.opts.goal, this.opts.home);
      const have = titleWords(o[1]);
      return want.every((w) => have.includes(w));
    });
    hits.sort((a, b) => b[4].localeCompare(a[4]));
    const page = hits.slice(0, limit);
    if (page.length) {
      cache.read.push(...page.map((o) => shortHash(o[3])));
      this.save(cache);
    }
    return { openings: page, more: hits.length > limit };
  }

  /** The employer's own opening for a job seen somewhere else. */
  async find(company: string, title: string): Promise<Opening | undefined> {
    const key = companyKey(company).replace(/ /g, "");
    if (key.length < 3) return undefined;
    return (await this.load()).openings.find((o) => normalize(o[0]).replace(/ /g, "") === key && sameJob(o[1], title));
  }

  private async load(): Promise<Cache> {
    if (this.cache) return this.cache;
    const { goal, home, log } = this.opts;
    const key = shortHash(JSON.stringify([goal.locations, goal.remoteOk, goal.remoteOnly, goal.titleExclude, home.country, home.state]));
    let old: Cache | undefined;
    if (existsSync(this.path)) {
      try {
        old = JSON.parse(gunzipSync(readFileSync(this.path)).toString("utf8"));
      } catch {} // a damaged cache is downloaded again
    }
    if (old && old.key === key && Date.now() - Date.parse(old.at) < 20 * 3_600_000) return (this.cache = old);
    try {
      const openings = await this.download();
      const live = new Set(openings.map((o) => shortHash(o[3])));
      this.cache = { at: new Date().toISOString(), key, openings, read: (old?.read ?? []).filter((id) => live.has(id)) };
      this.save(this.cache);
      log(`  job index: ${openings.length.toLocaleString("en-US")} openings you could apply to, from employers' own boards`);
    } catch (e) {
      if (!old) throw e;
      log(`  job index: using the copy from ${old.at.slice(0, 10)} (${errorMessage(e)})`);
      this.cache = old;
    }
    return this.cache;
  }

  private async download(): Promise<Opening[]> {
    const { goal, home, maxAgeDays } = this.opts;
    const get = async (file: string) => {
      const res = await fetch(`${INDEX}/${file}`, { headers: { "User-Agent": "resumetron-9000" }, signal: AbortSignal.timeout(120_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status} for the job index`);
      return Buffer.from(await res.arrayBuffer());
    };
    const chunks: string[] = JSON.parse((await get("jobs_manifest.json")).toString("utf8")).chunks;
    const oldest = new Date(Date.now() - maxAgeDays * 86_400_000).toISOString();
    const excluded = goal.titleExclude.length ? new RegExp(`(^| )(${goal.titleExclude.map((t) => normalize(t)).filter(Boolean).join("|").replace(/\+/g, "\\+")})( |$)`) : null;
    const out: { opening: Opening; clones: Set<string>; account: Set<string> }[] = [];
    // Lead-generation accounts clone one "remote" job across dozens of cities. Employers list a remote job by state.
    const cities = new Map<string, Set<string>>();
    const citiesOf = (key: string) => cities.get(key) ?? cities.set(key, new Set()).get(key)!;
    const queue = [...chunks];
    const worker = async () => {
      for (let file = queue.shift(); file; file = queue.shift()) {
        for (const j of JSON.parse(gunzipSync(await get(file)).toString("utf8")) as any[]) {
          if (!FILLABLE.has(j.ats) || !j.url || !j.title || j.is_recruiter || REPOSTERS.has(j.company) || (j.first_seen ?? "") < oldest) continue;
          const location = String(j.location ?? "");
          const clones = citiesOf(`${j.company}|${normalize(j.title)}`);
          const account = citiesOf(j.company);
          if (/\b(remote|work from home)\b/i.test(j.title) && /^[A-Z][\w .'-]+, [A-Z]/.test(location) && !/remote/i.test(location)) {
            clones.add(location);
            account.add(location);
          }
          const remote = j.remote === true || /\bremote\b/i.test(`${location} ${j.title}`);
          if (excluded?.test(normalize(j.title)) || placeProblem({ location, title: j.title, remote }, goal, home)) continue;
          out.push({ opening: [j.company, j.title.trim(), location, j.url, j.first_seen.slice(0, 10)], clones, account });
        }
      }
    };
    await Promise.all(Array.from({ length: 6 }, worker));
    return out.filter((o) => o.clones.size < CLONED && o.account.size < CLONING_ACCOUNT).map((o) => o.opening);
  }

  private save(cache: Cache): void {
    mkdirSync(this.opts.dir, { recursive: true });
    writeFileSync(`${this.path}.tmp`, gzipSync(JSON.stringify(cache)));
    renameSync(`${this.path}.tmp`, this.path);
  }
}
