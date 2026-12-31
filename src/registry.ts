import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import type { Opening } from "./directory.ts";
import { HttpError, fetchJson, politeFetch } from "./util.ts";

// The daily job index doesn't know every employer. This list of employers' job boards is kept by the career-ops
// contributors (CC BY 4.0, https://github.com/career-ops-hq/career-ops). The boards the index leaves out are read
// here, some on every run, so all of them come round in the days after.

const LIST = "https://raw.githubusercontent.com/career-ops-hq/career-ops/HEAD/employers/boards";
const FILES = [..."0123456789abcdefghijklmnopqrstuvwxyz"];
const LIST_DAYS = 7;
/** Hours before a board is read again: one with openings that suit is likely to post more. A little under a whole day, so a daily run finds it due. */
const rereadHours = (b: Board) => (b.openings?.length ? 20 : 92);
/** How overdue a board is: 1 when its wait is just over. The most overdue go first, so when time is short every board still gets its turn. */
const overdue = (b: Board) => (b.read ? (Date.now() - Date.parse(b.read)) / (rereadHours(b) * 3_600_000) : Infinity);
/** Boards read side by side on one hiring system. */
const AT_ONCE = 2;

export const SYSTEMS = ["greenhouse", "lever", "ashby", "paylocity", "pinpoint", "breezy"] as const;
type System = (typeof SYSTEMS)[number];

interface Board {
  ats: System;
  board: string;
  name: string;
  /** The daily index reads it already. */
  covered?: true;
  /** When it was last read, or tried. */
  read?: string;
  openings?: Opening[];
}

interface Saved {
  /** When the list was downloaded. */
  at: string;
  /** What the openings were chosen for. With another goal, every board is read again. */
  key: string;
  boards: Board[];
}

/** One job as its board lists it. */
export interface Listed {
  title: string;
  location: string;
  remote: boolean;
  url: string;
  /** YYYY-MM-DD, or empty when the board doesn't say. */
  posted: string;
}

const day = (when: unknown) => (when ? new Date(when as string | number) : new Date()).toISOString().slice(0, 10);
const sayRemote = (...xs: (string | undefined)[]) => xs.some((x) => x && /\b(remote|anywhere|worldwide)\b/i.test(x));

/** Ashby marks hybrid jobs as remote too. The workplace type says which it is. */
export const ashbyRemote = (j: { workplaceType?: string | null; isRemote?: boolean | null }): boolean => (j.workplaceType ? j.workplaceType === "Remote" : Boolean(j.isRemote));

const COUNTRIES = new Intl.DisplayNames("en", { type: "region" });

/** Where a Breezy job is done. Breezy marks hybrid jobs as remote too, and a remote job's address may be only the employer's office. */
export function breezyPlace({ location: main, locations }: any): { location: string; remote: boolean } {
  const kind = main?.remote_details?.value;
  const remote = Boolean(main?.is_remote) && kind !== "hybrid";
  // Breezy writes a country's name in the employer's language, and its code always the same way.
  const country = (l: any): string => (/^[A-Z]{2}$/.test(l?.country?.id ?? "") ? COUNTRIES.of(l.country.id)! : (l?.country?.name ?? ""));
  const places = (locations?.length ? locations : [main]).filter(Boolean);
  // "United States" listed beside a few towns still means anywhere in it.
  const anywhereIn = kind === "remote-location" ? places.find((l: any) => l.country?.id === "US" && !l.state?.id && !l.city) : main;
  if (remote && (anywhereIn || kind !== "remote-location")) return { location: country(anywhereIn) ? `Remote (${country(anywhereIn)})` : "Remote", remote };
  const names = places.map((l: any) => {
    const abroad = l.country?.id && l.country.id !== "US" ? country(l) : "";
    // A remote job limited to a town is open to people in its state.
    return remote ? abroad || l.state?.name || country(l) : [l.city, abroad || l.state?.id].filter(Boolean).join(", ") || l.name || country(l);
  });
  return { location: [...new Set(names)].join("; "), remote };
}

/** Every job on a board, from one request. */
const LISTS: Record<System, (board: string) => Promise<Listed[]>> = {
  greenhouse: async (board) =>
    ((await fetchJson(`https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(board)}/jobs`)).jobs ?? []).map((j: any) => ({
      title: j.title, location: j.location?.name ?? "", remote: sayRemote(j.location?.name, j.title), url: `https://job-boards.greenhouse.io/${board}/jobs/${j.id}`, posted: day(j.first_published ?? j.updated_at),
    })),
  lever: async (board) =>
    ((await fetchJson(`https://api.lever.co/v0/postings/${encodeURIComponent(board)}?mode=json`)) ?? []).map((j: any) => ({
      title: j.text, location: j.categories?.location ?? "", remote: j.workplaceType === "remote" || sayRemote(j.categories?.location), url: j.hostedUrl, posted: day(j.createdAt),
    })),
  ashby: async (board) =>
    ((await fetchJson(`https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(board)}`)).jobs ?? []).filter((j: any) => j.isListed !== false).map((j: any) => ({
      title: j.title, location: j.location ?? "", remote: ashbyRemote(j) || sayRemote(j.location), url: j.jobUrl, posted: day(j.publishedAt),
    })),
  pinpoint: async (board) =>
    ((await fetchJson(`https://${encodeURIComponent(board)}.pinpointhq.com/postings.json`)).data ?? []).map((j: any) => {
      const remote = j.workplace_type === "remote";
      const place = [j.location?.city, j.location?.province].filter(Boolean).join(", ");
      return { title: j.title, location: (remote ? j.location?.name || "Remote" : place || j.location?.name) ?? "", remote, url: `https://${board}.pinpointhq.com/en/postings/${String(j.path).match(/[0-9a-f-]{36}/i)?.[0]}`, posted: "" };
    }),
  breezy: async (board) =>
    ((await fetchJson(`https://${encodeURIComponent(board)}.breezy.hr/json`)) ?? []).map((j: any) => ({ title: j.name, ...breezyPlace(j), url: `https://${board}.breezy.hr/p/${j.friendly_id}`, posted: day(j.published_date) })),
  paylocity: async (board) => {
    const page = await (await politeFetch(`https://recruiting.paylocity.com/Recruiting/Jobs/All/${encodeURIComponent(board)}`)).text();
    const { Jobs = [] } = JSON.parse(page.match(/window\.pageData = (\{.*?\});?\s*(?:<\/script>|[\r\n])/)?.[1] ?? "{}");
    return Jobs.filter((j: any) => !j.IsInternal).map((j: any) => ({
      title: j.JobTitle, location: j.LocationName || [j.JobLocation?.City, j.JobLocation?.State].filter(Boolean).join(", "), remote: Boolean(j.IsRemote) || sayRemote(j.LocationName, j.JobTitle),
      url: `https://recruiting.paylocity.com/recruiting/Jobs/Details/${j.JobId}`, posted: day(j.PublishedDate),
    }));
  },
};

export class Registry {
  private saved?: Saved;
  private readonly opts: { path: string; minutes: number; log: (s: string) => void };

  constructor(opts: Registry["opts"]) {
    this.opts = opts;
  }

  private load(): Saved | undefined {
    if (!this.saved && existsSync(this.opts.path)) {
      try {
        this.saved = JSON.parse(gunzipSync(readFileSync(this.opts.path)).toString("utf8"));
      } catch {} // a damaged copy is downloaded again
    }
    return this.saved;
  }

  /** The openings found so far. */
  openings(): Opening[] {
    return (this.load()?.boards ?? []).flatMap((b) => (b.covered ? [] : (b.openings ?? [])));
  }

  /** Brings the list up to date, and leaves out what the day's index covers. */
  async update(covers: (ats: string, board: string, name: string) => boolean): Promise<void> {
    const old = this.load();
    const known = new Map((old?.boards ?? []).map((b) => [`${b.ats}/${b.board}`, b]));
    let boards = old?.boards ?? [];
    let at = old?.at ?? "";
    const missing = SYSTEMS.some((ats) => !boards.some((b) => b.ats === ats));
    if (missing || !(Date.now() - Date.parse(at) < LIST_DAYS * 86_400_000)) {
      const files = SYSTEMS.flatMap((ats) => FILES.map((f) => `${ats}/${f}.ndjson`));
      const rows: Board[] = [];
      const reader = async () => {
        for (let file = files.shift(); file; file = files.shift()) {
          const text = await politeFetch(`${LIST}/${file}`).then((r) => r.text()).catch((e) => {
            if (e instanceof HttpError && e.status === 404) return ""; // no employer there starts with it
            throw e;
          });
          for (const line of text.split("\n").filter(Boolean)) {
            const { ats, board, name, region } = JSON.parse(line);
            if (region !== "eu") rows.push(known.get(`${ats}/${board}`) ?? { ats, board, name: name || board });
          }
        }
      };
      await Promise.all(Array.from({ length: 6 }, reader));
      boards = rows;
      at = new Date().toISOString();
    }
    for (const b of boards) b.covered = covers(b.ats, b.board, b.name) || undefined;
    this.saved = { at, key: old?.key ?? "", boards };
    this.save();
  }

  /** Reads the boards that are due for a few minutes, and keeps the openings that suit. */
  async read(key: string, suits: (jobs: Listed[]) => Listed[]): Promise<void> {
    const saved = this.load();
    if (!saved) return;
    if (saved.key !== key) for (const b of saved.boards) delete b.read, delete b.openings;
    saved.key = key;
    const isDue = (b: Board) => !b.covered && overdue(b) > 1;
    if (saved.boards.some(isDue)) this.opts.log(`  reading more employers' boards, for up to ${this.opts.minutes} minutes...`);
    const until = Date.now() + this.opts.minutes * 60_000;
    let read = 0;
    let found = 0;
    await Promise.all(SYSTEMS.map(async (ats) => {
      const due = saved.boards.filter((b) => b.ats === ats && isDue(b)).map((b) => ({ b, wait: overdue(b) })).sort((x, y) => (y.wait > x.wait ? 1 : y.wait < x.wait ? -1 : 0)).map((x) => x.b);
      const reader = async () => {
        for (let b = due.shift(); b && Date.now() < until; b = due.shift()) {
          try {
            const before = new Set(b.openings?.map((o) => o[3]));
            b.openings = suits(await LISTS[ats](b.board)).map((j): Opening => [b!.name, j.title.trim(), j.location, j.url, j.posted]);
            found += b.openings.filter((o) => !before.has(o[3])).length;
            read++;
          } catch (e) {
            if (e instanceof HttpError && e.status === 429) return; // this system has had enough for now
            // A lost connection says nothing about the board, so it is tried again on the next run.
            if (!(e instanceof HttpError || e instanceof SyntaxError)) continue;
            if (e instanceof HttpError && e.status === 404) b.openings = [];
          }
          b.read = new Date().toISOString();
        }
      };
      await Promise.all(Array.from({ length: AT_ONCE }, reader));
    }));
    this.save();
    const left = saved.boards.filter((b) => !b.covered && !b.read).length;
    if (read) this.opts.log(`  read ${read.toLocaleString("en-US")} more employers' boards that the job index leaves out: ${found.toLocaleString("en-US")} new openings you could apply to${left ? ` (${left.toLocaleString("en-US")} boards still to read)` : ""}`);
  }

  private save(): void {
    mkdirSync(dirname(this.opts.path), { recursive: true });
    writeFileSync(`${this.opts.path}.tmp`, gzipSync(JSON.stringify(this.saved)));
    renameSync(`${this.opts.path}.tmp`, this.opts.path);
  }
}
