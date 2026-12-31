import { type TitleRank, excludedWord, relevance, tooSenior } from "./match.ts";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { companyKey, sameJob } from "./ledger.ts";
import { fullState, type Home, placeProblem, statesIn } from "./places.ts";
import { type Listed, type Registry } from "./registry.ts";
import type { Goal } from "./schema.ts";
import { errorMessage, normalize, shortHash } from "./util.ts";

// A daily public index of about a million openings, read from employers' own job boards by the
// open-source job-board-aggregator (MIT). It is downloaded when it changes and searched on this
// machine, so one download replaces reading thousands of boards. Only openings on hiring systems
// Resumetron can fill, in places the seeker can work, are kept.

const INDEX = "https://raw.githubusercontent.com/Riley-Dorrington/job-board-data/HEAD/data/chunks";
const FILLABLE = new Set(["Greenhouse", "Lever", "Ashby", "Workable", "Paylocity", "BambooHR", "Workday"]);

/** A "remote" title posted in this many cities is an advertisement for applicants, not a job... */
const CLONED = 5;
/** ...and an account that posts remote jobs in this many cities does nothing else. */
const CLONING_ACCOUNT = 15;
/** Accounts that repost other employers' jobs on their own board. */
const REPOSTERS = new Set(["jobgether", "Jobgether", "Weekday AI"]);

/** The board in a posting's address. */
const BOARD = /(?:greenhouse\.io|lever\.co|ashbyhq\.com)\/(?:embed\/job_app\?for=)?([^/?&]+)/i;
const nameKey = (company: string) => companyKey(company).replace(/ /g, "");
/** "Remote Clerk" in "Tulsa, OK". */
const remoteInCity = (title: string, location: string) => /\b(remote|work from home)\b/i.test(title) && /^[A-Z][\w .'-]+, [A-Z]/.test(location) && !/remote/i.test(location);

/** company, title, location, url, first seen (YYYY-MM-DD) */
export type Opening = [company: string, title: string, location: string, url: string, seen: string];

interface Cache {
  at: string;
  /** When the index says it was last updated. */
  version?: string;
  /** The places the openings were filtered for: a changed goal downloads again. */
  key: string;
  /** The towns in that goal. */
  places?: string[];
  /** The goal the titles were read for: with other target roles, every title is read again. */
  aim?: string;
  openings: Opening[];
  /** Openings whose titles have been read, so each is considered once. */
  read: string[];
  /** Openings picked by their titles and not read in full yet. */
  wanted?: Opening[];
  /** Openings left out because Workday isn't set up. */
  onWorkday?: number;
  /** On-site openings left out because they are elsewhere in the seeker's own state. */
  elsewhere?: number;
}

/** The places no opening in the downloaded index is in. A place added since it was downloaded isn't judged yet. */
export function emptyPlaces(dir: string, locations: string[], home: Home): string[] {
  const path = join(dir, "openings.json.gz");
  if (!existsSync(path)) return [];
  const { openings, places: covered = [] }: Cache = JSON.parse(gunzipSync(readFileSync(path)).toString("utf8"));
  const found = [...new Set(openings.map((o) => o[2]))];
  return locations.filter((l) => covered.includes(l) && !found.some((location) => location && !placeProblem({ location, title: "", remote: false }, { locations: [l], remoteOk: false, remoteOnly: false }, home)));
}

/** Says which of these openings are worth reading in full, going by their titles. */
export type TitlePicker = (openings: Opening[]) => Promise<Opening[]>;

/** Titles read together, and how many such lists at once. In lists of 300 the model passed over good ones. */
const TITLES = 150;
const READERS = 5;

export class Directory {
  private cache?: Cache;
  /** Openings handed out and not read in full yet. On disk they are still wanted, so a run that dies loses none. */
  private taken: Opening[] = [];
  /** Titles that may still be read in this run. */
  private left: number;
  private readonly path: string;
  /** A quick look for the words they exclude from titles. */
  private readonly excluded: RegExp | undefined;
  private readonly opts: { dir: string; goal: Goal; home: Home; maxAgeDays: number; titles: number; workday: boolean; rank: TitleRank; wantsPerson: (url: string) => boolean; registry?: Registry; log: (s: string) => void };

  constructor(opts: Directory["opts"]) {
    this.opts = opts;
    this.left = opts.titles;
    this.path = join(opts.dir, "openings.json.gz");
    const words = opts.goal.titleExclude.map((t) => normalize(t)).filter(Boolean);
    this.excluded = words.length ? new RegExp(`(^| )(${words.join("|").replace(/\+/g, "\\+")})( |$)`) : undefined;
  }

  /** The next picked openings, the most promising titles first. Every title is put to `pick` once, however many openings are taken. */
  async next(limit: number, pick: TitlePicker, skip: (url: string) => boolean = () => false): Promise<Opening[]> {
    const cache = await this.load();
    const read = new Set(cache.read);
    const all = this.left > 0 ? this.everything(cache).filter((o) => !read.has(shortHash(o[3]))) : [];
    let picked = cache.wanted ?? [];
    // The rest are read when they are needed. Openings that have to wait, such as Workday's during its pause, fill no places.
    const enough = () => picked.filter((o) => !skip(o[3])).length >= limit;
    if (all.length && !enough()) {
      const unread = this.closestFirst(all).slice(0, this.left);
      if (this.left === this.opts.titles) this.opts.log("  reading job titles, the closest to your goals first. This takes a few minutes the first time...");
      const lists = Array.from({ length: Math.ceil(unread.length / TITLES) }, (_, i) => unread.slice(i * TITLES, (i + 1) * TITLES));
      let failed: unknown;
      let found = 0;
      let seen = 0;
      const reader = async () => {
        for (let list = lists.shift(); list && !failed && !(seen && enough()); list = lists.shift()) {
          try {
            const good = await pick(list);
            found += good.length;
            seen += list.length;
            picked = picked.concat(good);
            cache.read.push(...list.map((o) => shortHash(o[3])));
          } catch (e) {
            failed = e; // the titles not read yet are read on the next run
          }
        }
      };
      await Promise.all(Array.from({ length: READERS }, reader));
      this.left -= seen;
      this.opts.log(`  read ${seen.toLocaleString("en-US")} new job titles${all.length > seen ? `, the closest to your goals of ${all.length.toLocaleString("en-US")}` : ""}: ${found} worth a closer look${failed ? ` (stopped early: ${errorMessage(failed)})` : ""}`);
    }
    picked = this.closestFirst(picked);
    const page = picked.filter((o) => !skip(o[3])).slice(0, limit);
    const taken = new Set(page);
    cache.wanted = picked.filter((o) => !taken.has(o));
    this.taken.push(...page);
    this.save(cache);
    return page;
  }

  /** By how promising the title looks, then the ones that can go out without a person, then newest. */
  private closestFirst(openings: Opening[]): Opening[] {
    const near = new Map(openings.map((o) => [o, this.opts.rank(o[1], relevance({ title: o[1], description: "" }, this.opts.goal.targetRoles, []))]));
    return [...openings].sort((a, b) => near.get(b)! - near.get(a)! || Number(this.opts.wantsPerson(a[3])) - Number(this.opts.wantsPerson(b[3])) || b[4].localeCompare(a[4]));
  }

  /** Call when every opening handed out has been read. The ones whose boards didn't answer come up again on the next run. */
  async finish(unanswered: Opening[]): Promise<void> {
    const cache = await this.load();
    const last = !this.taken.length; // nothing was left to hand out, so this is the end of the run's reading
    this.taken = [];
    cache.wanted = [...unanswered, ...(cache.wanted ?? [])];
    if (last && cache.wanted.length) this.opts.log(`  ${cache.wanted.length.toLocaleString("en-US")} more opening(s) worth a closer look wait for a later run, some because their sites asked us to slow down`);
    this.save(cache);
  }

  /** The employer's own opening for a job seen somewhere else. */
  async find(company: string, title: string): Promise<Opening | undefined> {
    const key = nameKey(company);
    if (key.length < 3) return undefined;
    return this.everything(await this.load()).find((o) => nameKey(o[0]) === key && sameJob(o[1], title));
  }

  /** Has every title read again: with looser limits, one that was passed over may suit them now. */
  async readAgain(): Promise<void> {
    const cache = await this.load();
    cache.read = [];
    this.save(cache);
  }

  async leftOut(): Promise<{ onWorkday: number; elsewhere: number }> {
    const { onWorkday = 0, elsewhere = 0 } = await this.load();
    return { onWorkday, elsewhere };
  }

  /** The day's index, and the boards it leaves out. */
  private everything(cache: Cache): Opening[] {
    return [...cache.openings, ...(this.opts.registry?.openings() ?? [])];
  }

  private async load(): Promise<Cache> {
    if (this.cache) return this.cache;
    const { goal, home, log, registry } = this.opts;
    const key = shortHash(JSON.stringify([goal.locations, goal.remoteOk, goal.remoteOnly, goal.titleExclude, goal.eligibility.yearsExperience, home.country, home.state, this.opts.workday, goal.targetRoles, [...FILLABLE]]));
    const aim = shortHash(JSON.stringify(goal.targetRoles));
    let old: Cache | undefined;
    if (existsSync(this.path)) {
      try {
        old = JSON.parse(gunzipSync(readFileSync(this.path)).toString("utf8"));
      } catch {} // a damaged cache is downloaded again
    }
    if (old && (old.aim ?? aim) !== aim) Object.assign(old, { read: [], wanted: [] });
    if (old) old.aim = aim;
    const known = old;
    // More boards are read only once the titles already here can all be read in this run. The first run never needs them.
    const readMore = async () => {
      const read = new Set(this.cache!.read);
      const unread = this.everything(this.cache!).filter((o) => !read.has(shortHash(o[3]))).length;
      if (known && unread <= this.left) await registry?.read(key, (jobs) => this.suiting(jobs)).catch((e) => log(`  employers' boards outside the job index not read: ${errorMessage(e)}`));
    };
    try {
      const { chunks, last_updated: version }: { chunks: string[]; last_updated?: string } = JSON.parse((await this.fetchIndex("jobs_manifest.json")).toString("utf8"));
      // Its hour of the day varies, so each run asks whether there is a newer one.
      if (old && old.key === key && (version ? old.version === version : Date.now() - Date.parse(old.at) < 20 * 3_600_000)) {
        this.cache = old;
        await readMore();
        return this.cache;
      }
      const { openings, onWorkday, elsewhere } = await this.download(chunks);
      // Another town adds openings, and only those are new.
      const live = new Set([...openings, ...(registry?.openings() ?? [])].map((o) => shortHash(o[3])));
      this.cache = { at: new Date().toISOString(), version, key, places: goal.locations, aim, openings, onWorkday, elsewhere, read: (known?.read ?? []).filter((id) => live.has(id)), wanted: (known?.wanted ?? []).filter((o) => live.has(shortHash(o[3]))) };
      this.save(this.cache);
      log(`  job index: ${openings.length.toLocaleString("en-US")} openings you could apply to, from employers' own boards`);
    } catch (e) {
      if (!old) throw e;
      log(`  job index: using the copy from ${old.at.slice(0, 10)} (${errorMessage(e)})`);
      this.cache = old;
    }
    await readMore();
    return this.cache;
  }

  private async fetchIndex(file: string): Promise<Buffer> {
    const res = await fetch(`${INDEX}/${file}`, { headers: { "User-Agent": "resumetron-9000" }, signal: AbortSignal.timeout(120_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status} for the job index`);
    return Buffer.from(await res.arrayBuffer());
  }

  private async download(chunks: string[]): Promise<{ openings: Opening[]; onWorkday: number; elsewhere: number }> {
    const { goal, home, maxAgeDays, workday, registry } = this.opts;
    let onWorkday = 0;
    let elsewhere = 0;
    const mine = fullState(home.state);
    const oldest = new Date(Date.now() - maxAgeDays * 86_400_000).toISOString();
    const indexed = new Set<string>();
    let senior = 0;
    const out: { opening: Opening; clones: Set<string>; account: Set<string> }[] = [];
    // Lead-generation accounts clone one "remote" job across dozens of cities. Employers list a remote job by state.
    const cities = new Map<string, Set<string>>();
    const citiesOf = (key: string) => cities.get(key) ?? cities.set(key, new Set()).get(key)!;
    const queue = [...chunks];
    const worker = async () => {
      for (let file = queue.shift(); file; file = queue.shift()) {
        for (const j of JSON.parse(gunzipSync(await this.fetchIndex(file)).toString("utf8")) as any[]) {
          const board = String(j.url).match(BOARD)?.[1];
          indexed.add(`${j.ats}/${nameKey(j.company ?? "")}`.toLowerCase());
          if (board) indexed.add(`${j.ats}:${board}`.toLowerCase());
          if (!FILLABLE.has(j.ats) || !j.url || !j.title || j.is_recruiter || REPOSTERS.has(j.company) || (j.first_seen ?? "") < oldest) continue;
          const location = String(j.location ?? "");
          const clones = citiesOf(`${j.company}|${normalize(j.title)}`);
          const account = citiesOf(j.company);
          if (remoteInCity(j.title, location)) {
            clones.add(location);
            account.add(location);
          }
          const remote = j.remote === true || /\bremote\b/i.test(`${location} ${j.title}`);
          const no = this.problem(j.title, location, remote);
          if (no === "place" && mine && !remote && !goal.remoteOnly && statesIn(location).includes(mine)) elsewhere++;
          if (no === "senior") senior++;
          if (no) continue;
          if (j.ats === "Workday" && !workday) {
            onWorkday++;
            continue;
          }
          out.push({ opening: [j.company, j.title.trim(), location, j.url, j.first_seen.slice(0, 10)], clones, account });
        }
      }
    };
    await Promise.all(Array.from({ length: 6 }, worker));
    if (senior) this.opts.log(`  left out ${senior.toLocaleString("en-US")} job titles that ask for more than ${goal.eligibility.yearsExperience} year(s) of experience, such as managers and directors. A role named in targetRoles is always kept.`);
    await registry?.update((ats, board, name) => indexed.has(`${ats}/${nameKey(name)}`) || indexed.has(`${ats}:${board}`.toLowerCase())).catch((e) => this.opts.log(`  the list of other employers' boards wasn't updated: ${errorMessage(e)}`));
    const openings = out.filter((o) => o.clones.size < CLONED && o.account.size < CLONING_ACCOUNT).map((o) => o.opening);
    return { openings, onWorkday, elsewhere };
  }

  /** Why an opening isn't for this person, going by its title and place. */
  private problem(title: string, location: string, remote: boolean): "excluded" | "place" | "senior" | undefined {
    const { goal, home } = this.opts;
    if (this.excluded?.test(normalize(title)) && excludedWord(title, goal)) return "excluded";
    if (placeProblem({ location, title, remote }, goal, home)) return "place";
    return tooSenior(title, goal) ? "senior" : undefined;
  }

  /** The jobs on one employer's board that suit, by the same rules as the index. */
  private suiting(jobs: Listed[]): Listed[] {
    const oldest = new Date(Date.now() - this.opts.maxAgeDays * 86_400_000).toISOString().slice(0, 10);
    if (new Set(jobs.filter((j) => remoteInCity(j.title, j.location)).map((j) => j.location)).size >= CLONING_ACCOUNT) return [];
    return jobs.filter((j) => j.title && j.url && (!j.posted || j.posted >= oldest) && !this.problem(j.title, j.location, j.remote));
  }

  private save(cache: Cache): void {
    mkdirSync(this.opts.dir, { recursive: true });
    writeFileSync(`${this.path}.tmp`, gzipSync(JSON.stringify({ ...cache, wanted: [...this.taken, ...(cache.wanted ?? [])] })));
    renameSync(`${this.path}.tmp`, this.path);
  }
}
