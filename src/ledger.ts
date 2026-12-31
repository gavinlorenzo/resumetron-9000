import { DatabaseSync } from "node:sqlite";
import type { Config } from "./config.ts";
import type { LlmUsage } from "./llm/index.ts";
import type { Job } from "./schema.ts";
import type { Ats } from "./sources.ts";
import { isWorkdayUrl } from "./forms/workday.ts";
import { yearsPay } from "./pay.ts";
import { canonicalUrl, normalize } from "./util.ts";

export type JobStatus =
  | "discovered" // fetched, not yet evaluated
  | "rejected" // filtered out; `reason` says why
  | "matched" // passed filters (and screening, once `screened_at` is set), waiting for quota
  | "ready" // packet prepared and form pre-filled, awaiting your approval
  | "needs_human" // something only you can answer or do
  | "submitted" // submitted and the site confirmed it
  | "unconfirmed" // submitted, but no confirmation page was recognized
  | "failed" // submission attempted and rejected by the site
  | "skipped"; // you passed on it

/** human_check: the site wants a person. never_sent: nothing left the form, so trying again is safe. ruled_out: an honest answer turns the application down. */
export type Stop = "human_check" | "never_sent" | "ruled_out";

export interface JobRow {
  id: string;
  source: string;
  company: string;
  title: string;
  location: string;
  url: string;
  apply_url: string;
  status: JobStatus;
  fit: number | null;
  reason: string | null;
  /** Why it stopped, where that decides what happens next. */
  stop: Stop | null;
  packet_dir: string | null;
  origin: string | null; // "q:<query id>" or "b:<ats>:<token>": which search surfaced it
  track_id: number | null;
  /** Screening detail as JSON: factor scores, gaps, strengths, gate notes and warning signs. */
  screen: string | null;
  /** How many times this job reappeared under a new listing. */
  reposts: number;
  outcome: Outcome | null;
  channel: string | null; // form | email | manual
  email_msg_id: string | null;
  job_json: string;
  discovered_at: string;
  prepared_at: string | null;
  submitted_at: string | null;
  updated_at: string | null;
  /** When the employer's other channels and contacts were worked through. */
  outreach_at: string | null;
  /** When a model judged the posting; null while it waits for that. */
  screened_at: string | null;
}

/** What screening and the code-side checks found about one job. */
export interface ScreenDetail {
  factors?: Record<string, number>;
  gaps?: string[];
  strengths?: string[];
  /** Hard requirements the seeker's eligibility doesn't settle. */
  gates?: string[];
  warnings?: string[];
  /** The form never went out once already, so it was tried again. */
  retried?: boolean;
  /** Times its posting didn't load when it was to be brought back from a full backlog. */
  unreadable?: number;
  /** Runs in which the site didn't open. */
  turnedAway?: number;
  /** The employer's own page for this job, on a site Resumetron can't fill in. */
  employerUrl?: string;
  /** The employer's own site was searched for a form. */
  siteSearched?: boolean;
  /** Its form was read ahead of time, and every question seen has an answer. Paylocity shows the later steps only once the first is filled in. */
  /** essays: every question but the ones whose answers are written with the resume. */
  formRead?: "all" | "essays" | "first step";
  /** The bar its score alone fell short of. With a lower bar it counts again. */
  under?: number;
  /** It was in a daily email already. */
  emailed?: boolean;
  /** The company said this posting isn't its own. */
  fake?: boolean;
  /** The site wanted a person when the tool sent it, whoever finished it afterwards. */
  askedForPerson?: 1;
}

export const screenOf = (row: Pick<JobRow, "screen">): ScreenDetail => (row.screen ? JSON.parse(row.screen) : {});

interface QueryRow {
  id: number;
  source: string;
  query: string;
  location: string;
  origin: string; // goal | agent | user
  status: "active" | "exhausted" | "retired";
  next_page: number; // next deep page to read; 0 once the result list has been read to its end
  track_id: number | null;
  runs: number;
  seen: number;
  fresh: number;
  screened: number;
  matched: number;
  empty_runs: number;
  why: string | null;
  created_at: string;
  last_run_at: string | null;
}

export interface BoardRow {
  ats: Ats;
  token: string;
  company: string;
  origin: string; // goal | discovered | user
  status: "active" | "dead";
  failures: number;
  seen: number;
  fresh: number;
  matched: number;
  last_swept_at: string | null;
  created_at: string;
}

export type ExclusionKind = "title" | "company" | "keyword" | "job";

/** What an employer did with an application. Silence is inferred from age, never stored. */
export type Outcome = "none" | "acknowledged" | "rejected" | "interview" | "offer";
const OUTCOME_RANK: Record<Outcome, number> = { none: 0, acknowledged: 1, rejected: 2, interview: 3, offer: 4 };

export interface TrackRow {
  id: number;
  name: string;
  hypothesis: string;
  /** proposed: exploring on a small quota slice. active: in rotation. cemented: proven, protected share. retired: dropped. */
  status: "proposed" | "active" | "cemented" | "retired";
  roles: string[];
  created_at: string;
  updated_at: string;
  note: string | null;
}

export interface SentApplication {
  status: "submitted" | "unconfirmed";
  id: string;
  company: string;
  title: string;
  track_id: number | null;
  outcome: Outcome | null;
  submitted_at: string;
  /** Message ids of the emails sent about it: the application itself, and notes to people there. */
  threads: string[];
  url: string;
}

export interface ExclusionRow {
  id: number;
  kind: ExclusionKind;
  pattern: string;
  origin: string; // user | agent
  reason: string | null;
  hits: number;
  created_at: string;
}

/** Which status changes are allowed. Anything else is a bug, so it throws. */
const TRANSITIONS: Record<JobStatus, JobStatus[]> = {
  discovered: ["rejected", "matched", "skipped"],
  matched: ["rejected", "ready", "needs_human", "submitted", "unconfirmed", "failed", "skipped"],
  ready: ["needs_human", "submitted", "unconfirmed", "failed", "skipped", "rejected"],
  // needs_human -> matched: a handed-off job whose employer form turned up goes back into the run.
  // failed -> matched: the form never sent anything, so trying again can't apply twice.
  needs_human: ["ready", "matched", "submitted", "unconfirmed", "failed", "skipped", "rejected"],
  unconfirmed: ["submitted", "needs_human", "failed"],
  failed: ["matched", "ready", "needs_human", "submitted", "unconfirmed", "skipped"],
  submitted: [],
  skipped: ["ready", "needs_human", "submitted", "unconfirmed", "failed"],
  rejected: [],
};

/** Statuses of an application that went out. */
export const SENT: ReadonlySet<JobStatus> = new Set(["submitted", "unconfirmed"]);
/** Statuses that count as an application against quotas. */
const ATTEMPTED = `('ready','submitted','unconfirmed')`;
/**
 * Applications in the last 24 hours that count toward the daily quota: those sent, and in review mode
 * those prepared for you to approve. A run that sends by itself would only be held up by its own unsent ones.
 */
export function usedToday(db: DatabaseSync, submit: Config["submit"]): number {
  const counted = submit === "auto" ? "('submitted','unconfirmed')" : ATTEMPTED;
  return (db.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE status IN ${counted} AND COALESCE(submitted_at, prepared_at) >= ?`).get(daysAgo(1)) as { n: number }).n;
}
/** Why a job is in line after `resumetron restore`. */
export const ASKED_FOR = "you asked for this one";
/** Statuses that will never change on their own. Their stored postings can be slimmed. */
export const FINISHED = `('rejected','skipped','submitted','unconfirmed','failed')`;

const COMPANY_SUFFIX = /\b(inc|llc|ltd|limited|corp|corporation|co|company|pbc|plc|gmbh|sa|ag|the)\b/g;
export const companyKey = (c: string) => normalize(c).replace(COMPANY_SUFFIX, " ").replace(/\s+/g, " ").trim();
/** Whether one name holds the other, in whole words: "Acme" and "Acme Foods, Inc.", or "JP Morgan" and "JPMorgan Chase". For an employer someone wants to avoid, one job too many left out beats one application too many. */
export const namesEmployer = (said: string, company: string): boolean => {
  const holds = (long: string, short: string) => {
    const words = long.split(" ");
    return words.some((_, from) => words.some((_, to) => to >= from && words.slice(from, to + 1).join("") === short.replace(/ /g, "")));
  };
  const [a, b] = [said, company].map((c) => companyKey(c).replace(/\band\b/g, " ").replace(/\s+/g, " ").trim()); // "Johnson & Johnson" is "Johnson and Johnson"
  return a !== "" && b !== "" && (holds(b, a) || holds(a, b));
};
/** A form Resumetron can fill itself: a fillable board, or Workday. */
export const employerForm = (j: Pick<Job, "autoApplicable" | "applyUrl">) => j.autoApplicable || isWorkdayUrl(j.applyUrl);

// Words boards add to the same job's title: where it's done and how it's labeled, not what it is.
const TITLE_NOISE = new Set("remote remotely wfh work from home hybrid onsite on site virtual telecommute anywhere us usa u s united states nationwide job opening position".split(" "));
const titleCore = (title: string) => [...new Set(normalize(title).split(" ").filter((w) => w && !TITLE_NOISE.has(w)))].sort().join(" ");
/** The same job under a board's slightly different title: "Data Entry Specialist" and "Data Entry Specialist (Remote)". */
export const sameJob = (a: string, b: string) => titleCore(a) !== "" && titleCore(a) === titleCore(b);

/** Marks an application nobody confirmed, so it never settles "Have you applied here before?" alone. */
export const MAY_NOT_HAVE_ARRIVED = " (it may not have arrived)";

/** Dropped unread, because too many jobs were waiting. */
export const NO_ROOM = "dropped from a full backlog (low score)";

/** Reasons that turn a job down for where it is. */
export const WRONG_PLACE = /^location|^not remote|^remote only/;

/** One job, however it is listed: the same title at the same company, without the state a remote job is repeated for ("Agent (GA)"). */
const fingerprint = (j: Pick<Job, "company" | "title">) => {
  const title = j.title.replace(/\s*\(?\b[A-Z]{2}\)\s*$/, "");
  return `${companyKey(j.company)}|${titleCore(title) || normalize(title)}`;
};

const now = () => new Date().toISOString();
const whereIn = (statuses: string[]) => (statuses.length ? `WHERE status IN (${statuses.map(() => "?").join(",")})` : "");
/** How an email was matched when they have more than one application there and it names none. */
export const SEVERAL = "one of several";

const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString();

export class Ledger {
  readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    // Incremental auto-vacuum lets pruning hand disk space back to the OS.
    if ((this.db.prepare("PRAGMA auto_vacuum").get() as any).auto_vacuum !== 2) {
      this.db.exec("PRAGMA auto_vacuum = INCREMENTAL; VACUUM;");
    }
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL; -- safe with WAL; avoids a disk flush per write
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY, source TEXT, company TEXT, title TEXT, location TEXT,
        url TEXT, apply_url TEXT, fingerprint TEXT, status TEXT NOT NULL,
        fit INTEGER, reason TEXT, packet_dir TEXT, job_json TEXT NOT NULL,
        discovered_at TEXT NOT NULL, prepared_at TEXT, submitted_at TEXT
      );
      CREATE TABLE IF NOT EXISTS usage_daily (
        day TEXT NOT NULL, purpose TEXT NOT NULL, calls INTEGER, input INTEGER, output INTEGER, cached INTEGER,
        PRIMARY KEY (day, purpose)
      );
      CREATE TABLE IF NOT EXISTS queries (
        id INTEGER PRIMARY KEY, source TEXT NOT NULL, query TEXT NOT NULL, location TEXT NOT NULL DEFAULT '',
        norm TEXT NOT NULL UNIQUE, origin TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active',
        next_page INTEGER NOT NULL DEFAULT 2, runs INTEGER NOT NULL DEFAULT 0, seen INTEGER NOT NULL DEFAULT 0,
        fresh INTEGER NOT NULL DEFAULT 0, matched INTEGER NOT NULL DEFAULT 0, empty_runs INTEGER NOT NULL DEFAULT 0,
        why TEXT, created_at TEXT NOT NULL, last_run_at TEXT
      );
      CREATE TABLE IF NOT EXISTS boards (
        ats TEXT NOT NULL, token TEXT NOT NULL, company TEXT NOT NULL, origin TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active', failures INTEGER NOT NULL DEFAULT 0, seen INTEGER NOT NULL DEFAULT 0,
        fresh INTEGER NOT NULL DEFAULT 0, matched INTEGER NOT NULL DEFAULT 0, last_swept_at TEXT, created_at TEXT NOT NULL,
        PRIMARY KEY (ats, token)
      );
      CREATE TABLE IF NOT EXISTS probes (company TEXT PRIMARY KEY, found TEXT, at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS exclusions (
        id INTEGER PRIMARY KEY, kind TEXT NOT NULL, pattern TEXT NOT NULL, origin TEXT NOT NULL, reason TEXT,
        hits INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, UNIQUE (kind, pattern)
      );
      CREATE TABLE IF NOT EXISTS journal (id INTEGER PRIMARY KEY, at TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    `);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tracks (
        id INTEGER PRIMARY KEY, name TEXT NOT NULL, hypothesis TEXT NOT NULL, status TEXT NOT NULL,
        roles TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, note TEXT
      );
      CREATE TABLE IF NOT EXISTS emails (
        message_id TEXT PRIMARY KEY, job_id TEXT, at TEXT NOT NULL, from_domain TEXT, subject TEXT,
        kind TEXT NOT NULL, matched_by TEXT
      );
      CREATE TABLE IF NOT EXISTS followups (
        job_id TEXT NOT NULL, n INTEGER NOT NULL, kind TEXT NOT NULL, drafted_at TEXT NOT NULL, sent_at TEXT, path TEXT,
        PRIMARY KEY (job_id, kind, n)
      );
      CREATE TABLE IF NOT EXISTS contacts (
        url TEXT, name TEXT NOT NULL, company TEXT NOT NULL, company_key TEXT NOT NULL, position TEXT, connected_on TEXT,
        PRIMARY KEY (name, company_key)
      );
      CREATE TABLE IF NOT EXISTS outreach (
        email TEXT PRIMARY KEY, job_id TEXT NOT NULL, name TEXT, sent_at TEXT NOT NULL, message_id TEXT
      );
      CREATE INDEX IF NOT EXISTS contacts_company ON contacts(company_key);
    `);
    this.db.exec("CREATE INDEX IF NOT EXISTS jobs_apply ON jobs(apply_url)");
    this.upgrade();
  }

  /** Brings a workspace from an older version up to date, once. */
  private upgrade(): void {
    const VERSION = 6;
    if ((this.db.prepare("PRAGMA user_version").get() as any).user_version >= VERSION) return;
    for (const [table, col] of [
      ["jobs", "origin TEXT"], ["jobs", "updated_at TEXT"], ["jobs", "track_id INTEGER"], ["jobs", "outcome TEXT"],
      ["jobs", "outcome_at TEXT"], ["jobs", "channel TEXT"], ["jobs", "email_msg_id TEXT"],
      ["queries", "screened INTEGER NOT NULL DEFAULT 0"], ["queries", "track_id INTEGER"],
      ["boards", "screened INTEGER NOT NULL DEFAULT 0"],
      ["jobs", "canon TEXT"], ["jobs", "screen TEXT"], ["jobs", "reposts INTEGER NOT NULL DEFAULT 0"], ["jobs", "aliases TEXT"],
    ]) {
      try {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col}`);
      } catch (e) {
        if (!/duplicate column/i.test(String(e))) throw e; // already present
      }
    }
    try {
      this.db.exec("ALTER TABLE jobs ADD COLUMN outreach_at TEXT");
      // Applications from before outreach existed are left as they are.
      this.db.exec("UPDATE jobs SET outreach_at = submitted_at");
    } catch (e) {
      if (!/duplicate column/i.test(String(e))) throw e;
    }
    try {
      this.db.exec("ALTER TABLE jobs ADD COLUMN screened_at TEXT");
      this.db.exec("UPDATE jobs SET screened_at = updated_at WHERE reason LIKE 'screened%' OR status IN ('ready','needs_human','failed','submitted','unconfirmed')");
    } catch (e) {
      if (!/duplicate column/i.test(String(e))) throw e;
    }
    try {
      this.db.exec("ALTER TABLE jobs ADD COLUMN stop TEXT");
      this.db.exec(`UPDATE jobs SET stop = CASE WHEN reason LIKE 'the site asked for a human check%' THEN 'human_check' WHEN reason LIKE '%it is safe to try again' THEN 'never_sent' WHEN reason LIKE 'the form asks "%' THEN 'ruled_out' END`);
    } catch (e) {
      if (!/duplicate column/i.test(String(e))) throw e;
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS jobs_status ON jobs(status);
      CREATE INDEX IF NOT EXISTS jobs_fingerprint ON jobs(fingerprint);
      CREATE INDEX IF NOT EXISTS jobs_canon ON jobs(canon);
    `);
    // Bump this and VERSION when canonicalUrl or fingerprint changes, so jobs already seen are still recognized.
    const KEYS = "2";
    if (this.meta("jobKeys") !== KEYS) {
      const update = this.db.prepare("UPDATE jobs SET canon = ?, fingerprint = ? WHERE id = ?");
      this.batch(() => {
        for (const r of this.db.prepare("SELECT id, url, company, title FROM jobs").all() as any[]) update.run(canonicalUrl(r.url), fingerprint(r), r.id);
        this.setMeta("jobKeys", KEYS);
      });
    }
    // Matches found only on an aggregator used to wait in the queue; they are kept with the other matches now.
    this.db.exec("UPDATE jobs SET status = 'matched', reason = 'screened: a good match', screened_at = updated_at WHERE status = 'needs_human' AND reason LIKE 'finish on %'");
    // Hourly pay on these boards was once compared with a yearly minimum. Forgotten here, the jobs are found again.
    this.db.exec("DELETE FROM jobs WHERE status = 'rejected' AND source IN ('lever', 'recruitee') AND reason LIKE 'pays up to %'");
    this.db.exec("DELETE FROM queries WHERE source = 'remotive'"); // no longer searched: it ignored the query
    // The job index is read title by title now, not searched.
    this.db.exec("UPDATE jobs SET origin = 'index' WHERE origin IN (SELECT 'q:' || id FROM queries WHERE source = 'directory'); DELETE FROM queries WHERE source = 'directory'");
    // A board was once guessed from the first word of a name, so "National League of Cities" could get the board of
    // a company called National. Those boards and their unsent jobs are forgotten, and the employers looked up again.
    for (const b of this.db.prepare("SELECT ats, token, company FROM boards WHERE origin = 'discovered'").all() as { ats: string; token: string; company: string }[]) {
      const words = normalize(b.company).split(" ");
      if (words.length < 2 || normalize(b.token) !== words[0]) continue;
      this.db.prepare("DELETE FROM boards WHERE ats = ? AND token = ?").run(b.ats, b.token);
      this.db.prepare("DELETE FROM probes WHERE company = ?").run(companyKey(b.company));
      this.db.prepare("DELETE FROM jobs WHERE company = ? AND source = ? AND status IN ('discovered', 'matched', 'ready', 'needs_human', 'rejected')").run(b.company, b.ats);
    }
    // Mail from employers whose address shortens their name was once passed over. The inbox is read again from the first application.
    this.db.exec("DELETE FROM meta WHERE key = 'imapUid'");
    // Older workspaces logged one row per model call; fold them into daily totals.
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'usage'").get()) {
      this.db.exec(`
        INSERT OR IGNORE INTO usage_daily
          SELECT substr(at, 1, 10), purpose, COUNT(*), SUM(input), SUM(output), SUM(cached) FROM usage GROUP BY 1, 2;
        DROP TABLE usage;
      `);
    }
    this.db.exec(`PRAGMA user_version = ${VERSION}`);
  }

  // ---------------- jobs ----------------

  /**
   * Adds unseen jobs and reports how many were new. A posting already known through an
   * aggregator is upgraded in place when a company board offers an auto-fillable form for it.
   */
  addJobs(jobs: Job[], origin: string): { fresh: number; seen: number } {
    const find = this.db.prepare(
      "SELECT id, status, job_json, discovered_at, aliases, reason FROM jobs WHERE id = ?1 OR fingerprint = ?2 OR canon = ?3 OR canon = ?4 OR apply_url = ?5 ORDER BY id = ?1 DESC, status = 'rejected' LIMIT 1",
    );
    const insert = this.db.prepare(
      `INSERT INTO jobs (id, source, company, title, location, url, apply_url, fingerprint, canon, status, job_json, origin, discovered_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'discovered', ?, ?, ?, ?)`,
    );
    const upgrade = this.db.prepare("UPDATE jobs SET url = ?, apply_url = ?, job_json = ?, updated_at = ? WHERE id = ?");
    // Jobs waiting without an employer form, by company: a board's own listing can claim one under a looser title.
    type Known = Pick<JobRow, "id" | "status" | "job_json" | "discovered_at"> & { aliases: string | null; reason?: string | null };
    const formless = new Map<string, (Known & { title: string })[]>();
    if (jobs.some(employerForm)) {
      const rows = this.db.prepare("SELECT id, status, job_json, discovered_at, aliases, title, company FROM jobs WHERE status IN ('discovered','matched')").all() as (Known & { title: string; company: string })[];
      for (const r of rows) {
        if (employerForm(JSON.parse(r.job_json))) continue;
        const k = companyKey(r.company);
        formless.set(k, [...(formless.get(k) ?? []), r]);
      }
    }
    let fresh = 0;
    this.batch(() => {
      for (const j of jobs) {
        const existing =
          (find.get(j.id, fingerprint(j), canonicalUrl(j.url), canonicalUrl(j.applyUrl), employerForm(j) ? j.applyUrl : null) as Known | undefined) ??
          (employerForm(j) ? formless.get(companyKey(j.company))?.find((r) => sameJob(r.title, j.title)) : undefined);
        // The same title in another town is another job when the first one was turned down only for its place.
        const elsewhere = existing && existing.id !== j.id && existing.status === "rejected" && WRONG_PLACE.test(existing.reason ?? "") && normalize(this.job(existing).location) !== normalize(j.location) && canonicalUrl(this.job(existing).url) !== canonicalUrl(j.url);
        if (existing && !elsewhere) {
          this.noteRepost(existing, j);
          const old = this.job(existing);
          if (["discovered", "matched"].includes(existing.status) && employerForm(j) && !employerForm(old)) {
            const merged = { ...old, url: j.url, applyUrl: j.applyUrl, autoApplicable: j.autoApplicable, description: j.description.length > old.description.length ? j.description : old.description };
            upgrade.run(j.url, j.applyUrl, JSON.stringify(merged), now(), existing.id);
            for (const list of formless.values()) {
              const i = list.findIndex((r) => r === existing);
              if (i >= 0) list.splice(i, 1);
            }
          } else if (!old.description && j.description && !["submitted", "unconfirmed", "rejected", "skipped"].includes(existing.status)) {
            upgrade.run(old.url, old.applyUrl, JSON.stringify({ ...old, description: j.description }), now(), existing.id);
          }
          continue;
        }
        const t = now();
        insert.run(j.id, j.source, j.company, j.title, j.location, j.url, j.applyUrl, fingerprint(j), canonicalUrl(j.url), JSON.stringify(j), origin, t, t);
        fresh++;
      }
    });
    return { fresh, seen: jobs.length };
  }

  /**
   * The same job under a new listing, two weeks or more after it was first seen, from the same
   * source: a repost. Several of those suggest a ghost job. Aggregators relisting a job don't count.
   */
  private noteRepost(existing: { id: string; discovered_at: string; aliases: string | null; job_json: string }, j: Job): void {
    if (existing.id === j.id) return;
    const aliases: string[] = JSON.parse(existing.aliases ?? "[]");
    if (aliases.includes(j.id)) return;
    const old = this.job(existing);
    const repost = old.source === j.source && Date.now() - Date.parse(existing.discovered_at) >= 14 * 86_400_000;
    this.db
      .prepare("UPDATE jobs SET aliases = ?, reposts = reposts + ? WHERE id = ?")
      .run(JSON.stringify([...aliases, j.id].slice(-20)), repost ? 1 : 0, existing.id);
  }

  /** Runs several writes as one transaction: one commit instead of one per row. */
  batch<T>(fn: () => T): T {
    this.db.exec("BEGIN");
    try {
      const r = fn();
      this.db.exec("COMMIT");
      return r;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  get(id: string): JobRow | undefined {
    const exact = this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as JobRow | undefined;
    if (exact || !id.trim()) return exact;
    const rows = this.db.prepare("SELECT * FROM jobs WHERE substr(id, 1, ?) = ? LIMIT 2").all(id.length, id) as unknown as JobRow[];
    if (rows.length > 1) throw new Error(`more than one job starts with "${id}"; use more of the id`);
    return rows[0];
  }

  /** The job with this id (or id prefix); throws when there is none. */
  must(id: string): JobRow {
    const row = this.get(id);
    if (row) return row;
    // "show Acme" is what people type.
    const named = this.db.prepare("SELECT id, company, title FROM jobs WHERE company LIKE ? AND status != 'rejected' ORDER BY updated_at DESC LIMIT 6").all(`${id}%`) as { id: string; company: string; title: string }[];
    if (id.trim().length > 1 && named.length === 1) return this.get(named[0].id)!;
    throw new Error(`no job ${id}${named.length ? `. Did you mean one of these?\n${named.map((r) => `  ${r.id.slice(0, 8)}  ${r.company} | ${r.title}`).join("\n")}` : ""}`);
  }

  /** The posting. Its text is dropped some time after a job is finished with, so one that came back may have none. */
  job(row: Pick<JobRow, "job_json">): Job {
    return yearsPay({ description: "", ...JSON.parse(row.job_json) });
  }

  byStatus(...statuses: JobStatus[]): JobRow[] {
    const marks = statuses.map(() => "?").join(",");
    return this.db
      .prepare(`SELECT * FROM jobs WHERE status IN (${marks}) ORDER BY fit DESC, discovered_at DESC`)
      .all(...statuses) as unknown as JobRow[];
  }

  /**
   * Moves a job to a new status. Only the moves in TRANSITIONS are allowed; `force` is for
   * things you record yourself ("I applied to this one on my own").
   */
  setStatus(id: string, status: JobStatus, fields: { fit?: number; reason?: string; stop?: Stop; packet_dir?: string; screened?: boolean; force?: boolean } = {}): void {
    const cur = (this.db.prepare("SELECT status FROM jobs WHERE id = ?").get(id) as { status: JobStatus } | undefined)?.status;
    if (cur && !fields.force && cur !== status && !TRANSITIONS[cur].includes(status)) {
      throw new Error(`a job can't go from ${cur} to ${status}`);
    }
    const t = now();
    this.db
      .prepare(
        `UPDATE jobs SET status = ?, fit = COALESCE(?, fit), reason = COALESCE(?, reason), stop = ?,
           packet_dir = COALESCE(?, packet_dir), updated_at = ?,
           screened_at = COALESCE(screened_at, ?),
           prepared_at = CASE WHEN ? IN ('ready','needs_human') AND prepared_at IS NULL THEN ? ELSE prepared_at END,
           submitted_at = CASE WHEN ? IN ('submitted','unconfirmed') AND status NOT IN ('submitted','unconfirmed') THEN ? ELSE submitted_at END
         WHERE id = ?`,
      )
      .run(status, fields.fit ?? null, fields.reason ?? null, fields.stop ?? null, fields.packet_dir ?? null, t, fields.screened ? t : null, status, t, status, t, id);
    if (fields.stop === "human_check" && fields.reason?.includes("asked for a human check")) this.db.prepare("UPDATE jobs SET screen = json_set(COALESCE(screen, '{}'), '$.askedForPerson', 1) WHERE id = ?").run(id);
  }

  /** Recorded before anything is sent, so a crash right after can't lead to a second application. */
  sending(id: string, packetDir: string): void {
    this.setStatus(id, "unconfirmed", { reason: "it was being sent when Resumetron stopped, so it may have arrived", packet_dir: packetDir, force: true });
  }

  /** The title of every job judged since a moment, and whether it passed. */
  judgedTitles(minFit: number, since: string): { title: string; good: boolean }[] {
    const rows = this.db.prepare("SELECT title, fit >= ? AND NOT (status = 'rejected' AND reason LIKE 'screened:%') AS good FROM jobs WHERE screened_at >= ? AND fit IS NOT NULL").all(minFit, since) as { title: string; good: number }[];
    return rows.map((r) => ({ title: r.title, good: r.good === 1 }));
  }

  /** Jobs that scored high enough but were turned down for another reason this past week, best first. */
  turnedDown(minFit: number, days = 7): JobRow[] {
    return this.db.prepare("SELECT * FROM jobs WHERE status = 'rejected' AND screened_at IS NOT NULL AND fit >= ? AND reason LIKE 'screened:%' AND COALESCE(updated_at, discovered_at) >= ? ORDER BY fit DESC").all(minFit, daysAgo(days)) as unknown as JobRow[];
  }

  /** Every job seen whose title holds one of these words, whatever became of it. */
  titled(words: string[]): Job[] {
    const rows = this.db.prepare(`SELECT * FROM jobs WHERE ${words.map(() => "title LIKE ?").join(" OR ")}`).all(...words.map((w) => `%${w}%`)) as unknown as JobRow[];
    return rows.map((r) => this.job(r));
  }

  /** The forms that took an application from the tool or asked for a human check, in the past `days`. One a person finished still asked. */
  sentOrChecked(days: number): { url: string; sent: 0 | 1 }[] {
    // The lasting mark came later than the first records.
    const asked = "json_extract(screen, '$.askedForPerson') IS NOT NULL OR (stop IS 'human_check' AND reason LIKE '%asked for a human check%')";
    return this.db.prepare(`SELECT apply_url AS url, NOT (${asked}) AS sent FROM jobs WHERE (status = 'submitted' OR ${asked}) AND COALESCE(submitted_at, updated_at, discovered_at) >= ?`).all(daysAgo(days)) as { url: string; sent: 0 | 1 }[];
  }

  /** Puts back this past week's jobs that only fell short of a bar that has since been lowered. */
  reconsider(minFit: number): number {
    const back = this.turnedDown(minFit).filter((r) => (screenOf(r).under ?? 0) > minFit && this.job(r).description);
    for (const r of back) this.setStatus(r.id, "matched", { reason: r.reason ?? undefined, screened: true, force: true });
    return back.length;
  }

  /** Turned down this past week by a rule, before the model read them: a requirement they don't meet, or a warning sign. */
  ruledOut(): JobRow[] {
    return this.db.prepare("SELECT * FROM jobs WHERE status = 'rejected' AND (reason LIKE 'gate:%' OR reason LIKE 'scam signal:%') AND COALESCE(updated_at, discovered_at) >= ? ORDER BY COALESCE(updated_at, discovered_at) DESC").all(daysAgo(7)) as unknown as JobRow[];
  }

  /** The employer's own form for a job found somewhere else. */
  linkForm(id: string, applyUrl: string): void {
    this.db.prepare("UPDATE jobs SET apply_url = ?1, job_json = json_set(job_json, '$.applyUrl', ?1, '$.autoApplicable', json('true')) WHERE id = ?2").run(applyUrl, id);
  }

  /** The job already listed at this posting's own address. */
  atForm(j: Pick<Job, "id" | "url" | "applyUrl">): JobRow | undefined {
    return this.db.prepare("SELECT * FROM jobs WHERE id = ? OR apply_url = ? OR canon = ? LIMIT 1").get(j.id, j.applyUrl, canonicalUrl(j.url)) as JobRow | undefined;
  }

  /** Jobs dropped unread when too many were waiting. */
  droppedUnread(): JobRow[] {
    return this.db.prepare("SELECT * FROM jobs WHERE status = 'rejected' AND reason = ?").all(NO_ROOM) as unknown as JobRow[];
  }

  /** Puts a turned-down job back among the new ones, to be filtered and judged from scratch. */
  judgeAgain(row: JobRow, description: string): void {
    this.db.prepare("UPDATE jobs SET status = 'discovered', screened_at = NULL, fit = NULL, reason = NULL, stop = NULL, job_json = json_set(job_json, '$.description', ?) WHERE id = ? AND status = 'rejected'").run(description, row.id);
  }

  /** Whether the job at this link is on record. */
  has(url: string): boolean {
    return this.db.prepare("SELECT 1 FROM jobs WHERE canon = ?1 OR apply_url = ?2 LIMIT 1").get(canonicalUrl(url), url) !== undefined;
  }

  /** Puts a turned-down job back in line because the person wants it. */
  restore(row: JobRow, description: string): void {
    this.db.prepare("UPDATE jobs SET job_json = json_set(job_json, '$.description', ?) WHERE id = ?").run(description, row.id);
    this.setStatus(row.id, "matched", { fit: 100, reason: ASKED_FOR, screened: true, force: true });
  }

  usedToday(submit: Config["submit"]): number {
    return usedToday(this.db, submit);
  }

  /** Jobs that passed screening and wait their turn, best fit first. */
  screened(minFit: number): JobRow[] {
    return this.byStatus("matched").filter((r) => r.screened_at && (r.fit ?? 0) >= minFit);
  }

  /** The rows that can still go out before an employer has had its limit of applications for the month, in the order given. Rows already prepared are themselves part of `prepared`, so for those count only what was sent. */
  underCompanyLimit(rows: JobRow[], max: number, prepared = true): JobRow[] {
    const used = new Map<string, number>();
    return rows.filter((r) => {
      const key = companyKey(r.company);
      const n = used.get(key) ?? this.companyCount30d(r.company, prepared);
      used.set(key, n + 1);
      return n < max;
    });
  }

  /** Applications already sent to this employer, or that may have been: "Analyst, on 2026-12-01". */
  sentTo(company: string): string[] {
    const rows = this.db.prepare("SELECT company, title, status, submitted_at FROM jobs WHERE status IN ('submitted', 'unconfirmed')").all() as { company: string; title: string; status: string; submitted_at: string | null }[];
    return rows.filter((r) => companyKey(r.company) === companyKey(company)).map((r) => `${r.title}${r.submitted_at ? `, on ${r.submitted_at.slice(0, 10)}` : ""}${r.status === "unconfirmed" ? MAY_NOT_HAVE_ARRIVED : ""}`);
  }

  /** Applications to one employer in the last 30 days; `prepared` also counts those waiting for an answer from you. */
  companyCount30d(company: string, prepared = false): number {
    const rows = this.db
      .prepare(`SELECT company FROM jobs WHERE (status IN ${ATTEMPTED}${prepared ? " OR status = 'needs_human'" : ""}) AND COALESCE(submitted_at, prepared_at) >= ?`)
      .all(daysAgo(30)) as { company: string }[];
    return rows.filter((r) => companyKey(r.company) === companyKey(company)).length;
  }

  /** Jobs that passed the free filters and are still waiting for a model to screen them. */
  unscreened(origin?: string): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status = 'matched' AND screened_at IS NULL AND origin IS COALESCE(?, origin)").get(origin ?? null) as any).n;
  }

  counts(): Record<string, number> {
    const rows = this.db.prepare("SELECT status, COUNT(*) AS n FROM jobs GROUP BY status").all() as any[];
    return Object.fromEntries(rows.map((r) => [r.status, r.n]));
  }

  /** Rows for exclusion evidence: title and company survive slimming, so old decisions still count. */
  decided(): { title: string; company: string; status: JobStatus; reason: string | null; screened_at: string | null }[] {
    return this.db
      .prepare(`SELECT title, company, status, reason, screened_at FROM jobs WHERE screened_at IS NOT NULL OR status IN ('needs_human','failed') OR status IN ${ATTEMPTED}`)
      .all() as any[];
  }

  /** Recent screening rejections, for the planner to learn from. */
  recentRejections(limit: number): { title: string; reason: string }[] {
    return this.db
      .prepare("SELECT title, reason FROM jobs WHERE status = 'rejected' AND reason LIKE 'screened:%' ORDER BY updated_at DESC LIMIT ?")
      .all(limit) as any[];
  }

  /** Records a screening result against the search or board that surfaced the job. */
  credit(origin: string | null, passed: boolean): void {
    if (!origin) return;
    const m = passed ? 1 : 0;
    if (origin.startsWith("q:")) this.db.prepare("UPDATE queries SET screened = screened + 1, matched = matched + ? WHERE id = ?").run(m, Number(origin.slice(2)));
    else if (origin.startsWith("b:")) {
      const [, ats, token] = origin.split(":");
      this.db.prepare("UPDATE boards SET screened = screened + 1, matched = matched + ? WHERE ats = ? AND token = ?").run(m, ats, token);
    }
  }

  setScreen(jobId: string, detail: ScreenDetail): void {
    this.db.prepare("UPDATE jobs SET screen = ? WHERE id = ?").run(JSON.stringify(detail), jobId);
  }

  setTrack(jobId: string, trackId: number | null): void {
    this.db.prepare("UPDATE jobs SET track_id = ? WHERE id = ?").run(trackId, jobId);
  }

  setChannel(jobId: string, channel: string, emailMsgId?: string): void {
    this.db.prepare("UPDATE jobs SET channel = ?, email_msg_id = COALESCE(?, email_msg_id) WHERE id = ?").run(channel, emailMsgId ?? null, jobId);
  }

  /** Records what an employer did. Outcomes read from email only move forward; what you say yourself always stands. */
  setOutcome(jobId: string, outcome: Outcome, byYou = false): boolean {
    const row = this.db.prepare("SELECT outcome FROM jobs WHERE id = ?").get(jobId) as any;
    if (!row || (!byYou && OUTCOME_RANK[outcome] <= OUTCOME_RANK[(row.outcome as Outcome) ?? "none"])) return false;
    this.db.prepare("UPDATE jobs SET outcome = ?, outcome_at = ? WHERE id = ?").run(outcome, now(), jobId);
    return true;
  }

  /** Applications that went out, for outcome statistics and for matching replies. */
  sentApplications(sinceDays = 365): SentApplication[] {
    const notes = this.db.prepare("SELECT message_id FROM outreach WHERE job_id = ? AND message_id IS NOT NULL");
    const rows = this.db
      .prepare(
        `SELECT id, company, title, status, track_id, outcome, submitted_at, email_msg_id, url FROM jobs
         WHERE status IN ('submitted','unconfirmed') AND submitted_at >= ? ORDER BY submitted_at DESC`,
      )
      .all(daysAgo(sinceDays)) as any[];
    return rows.map(({ email_msg_id, ...r }) => ({ ...r, threads: [email_msg_id, ...notes.all(r.id).map((n: any) => n.message_id)].filter(Boolean) }));
  }

  // ---------------- outreach ----------------

  outreachDone(jobId: string): void {
    this.db.prepare("UPDATE jobs SET outreach_at = ? WHERE id = ?").run(now(), jobId);
  }

  /** Whether this person was ever written to, about any job: nobody gets a second cold email. */
  wroteTo(email: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM outreach WHERE email = ?").get(email.toLowerCase()));
  }

  recordOutreach(o: { jobId: string; email: string; name: string; messageId: string }): void {
    this.db.prepare("INSERT INTO outreach (email, job_id, name, sent_at, message_id) VALUES (?, ?, ?, ?, ?)").run(o.email.toLowerCase(), o.jobId, o.name, now(), o.messageId);
  }

  outreachFor(jobId: string): { email: string; name: string; sent_at: string; message_id: string | null }[] {
    return this.db.prepare("SELECT email, name, sent_at, message_id FROM outreach WHERE job_id = ? ORDER BY sent_at").all(jobId) as any[];
  }

  /** Whether anyone (or a bounce notice) has answered in a thread about this job. */
  hasReplyInThread(jobId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM emails WHERE job_id = ? AND matched_by = 'thread'").get(jobId));
  }

  outreachToday(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM outreach WHERE sent_at >= ?").get(daysAgo(1)) as any).n;
  }

  // ---------------- tracks ----------------

  addTrack(name: string, hypothesis: string, roles: string[], status: TrackRow["status"]): number {
    const t = now();
    const r = this.db
      .prepare("INSERT INTO tracks (name, hypothesis, status, roles, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(name, hypothesis, status, JSON.stringify(roles), t, t);
    return Number(r.lastInsertRowid);
  }

  tracks(...statuses: TrackRow["status"][]): TrackRow[] {
    return (this.db.prepare(`SELECT * FROM tracks ${whereIn(statuses)} ORDER BY id`).all(...statuses) as any[]).map((r) => ({ ...r, roles: JSON.parse(r.roles) }));
  }

  updateTrack(id: number, fields: Partial<Pick<TrackRow, "hypothesis" | "status" | "note" | "roles">>): void {
    const cur = this.tracks().find((t) => t.id === id);
    if (!cur) return;
    const next = { ...cur, ...fields };
    this.db
      .prepare("UPDATE tracks SET hypothesis = ?, status = ?, note = ?, roles = ?, updated_at = ? WHERE id = ?")
      .run(next.hypothesis, next.status, next.note ?? null, JSON.stringify(next.roles), now(), id);
  }

  // ---------------- email ----------------

  hasEmail(messageId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM emails WHERE message_id = ?").get(messageId));
  }

  recordEmail(e: { messageId: string; jobId: string | null; fromDomain: string; subject: string; kind: string; matchedBy: string | null }): void {
    this.db
      .prepare("INSERT OR IGNORE INTO emails (message_id, job_id, at, from_domain, subject, kind, matched_by) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(e.messageId, e.jobId, now(), e.fromDomain, e.subject.slice(0, 200), e.kind, e.matchedBy);
  }

  recentEmails(limit: number): { at: string; job_id: string | null; from_domain: string; subject: string; kind: string; matched_by: string | null }[] {
    return this.db.prepare("SELECT * FROM emails WHERE job_id IS NOT NULL ORDER BY at DESC LIMIT ?").all(limit) as any[];
  }

  /**
   * What employers asked the person for in the past two weeks: the latest message of each kind about a job, so a reminder
   * takes the place of the first request and nothing else hides one. Left out once they say no, or when the posting is fake.
   */
  nextSteps(): { at: string; company: string; title: string; kind: string; subject: string; matched_by: string | null }[] {
    // SQLite takes the other columns from the row with the latest date.
    return this.db.prepare(`SELECT MAX(e.at) AS at, j.company, j.title, e.kind, e.subject, e.matched_by FROM emails e JOIN jobs j ON j.id = e.job_id
      WHERE e.kind IN ('offer', 'interview', 'action', 'unclear') AND e.at >= ? AND COALESCE(j.outcome, '') != 'rejected' AND NOT COALESCE(json_extract(j.screen, '$.fake'), 0)
        AND NOT EXISTS (SELECT 1 FROM emails later WHERE later.job_id = e.job_id AND later.kind IN ('rejected', 'scam') AND later.matched_by IS NOT ? AND later.at >= e.at)
      GROUP BY e.job_id, e.kind, e.matched_by IS ? ORDER BY at DESC`).all(daysAgo(14), SEVERAL, SEVERAL) as any[];
  }

  // ---------------- searches ----------------

  addQuery(source: string, query: string, location: string, origin: string, why: string, trackId: number | null = null): boolean {
    const norm = `${source}|${normalize(query)}|${normalize(location)}`;
    const r = this.db
      .prepare("INSERT OR IGNORE INTO queries (source, query, location, norm, origin, why, created_at, track_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(source, query.trim(), location.trim(), norm, origin, why, now(), trackId);
    return r.changes > 0;
  }

  queries(...statuses: QueryRow["status"][]): QueryRow[] {
    return this.db.prepare(`SELECT * FROM queries ${whereIn(statuses)} ORDER BY id`).all(...statuses) as unknown as QueryRow[];
  }

  queryRan(id: number, r: { seen: number; fresh: number; next: number; exhaustAfter: number }): QueryRow["status"] {
    const q = this.db.prepare("SELECT empty_runs, source FROM queries WHERE id = ?").get(id) as any;
    const empty = r.fresh === 0 ? q.empty_runs + 1 : 0;
    // A list read to its end that keeps turning up nothing new has been covered.
    // The job index is searched on this machine and refreshed daily, so its searches never wear out.
    const exhausted = (r.next === 0 && empty >= r.exhaustAfter) || empty >= r.exhaustAfter * 2;
    const status = exhausted ? "exhausted" : "active";
    this.db
      .prepare(
        `UPDATE queries SET runs = runs + 1, seen = seen + ?, fresh = fresh + ?, next_page = ?, empty_runs = ?,
           status = ?, last_run_at = ? WHERE id = ?`,
      )
      .run(r.seen, r.fresh, r.next, empty, status, now(), id);
    return status;
  }

  retireQuery(id: number): boolean {
    return this.db.prepare("UPDATE queries SET status = 'retired' WHERE id = ? AND status = 'active'").run(id).changes > 0;
  }

  // ---------------- company boards ----------------

  addBoard(ats: BoardRow["ats"], token: string, company: string, origin: string): boolean {
    return (
      this.db
        .prepare("INSERT OR IGNORE INTO boards (ats, token, company, origin, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(ats, token, company, origin, now()).changes > 0
    );
  }

  boards(...statuses: BoardRow["status"][]): BoardRow[] {
    return this.db.prepare(`SELECT * FROM boards ${whereIn(statuses)} ORDER BY created_at`).all(...statuses) as unknown as BoardRow[];
  }

  boardSwept(b: BoardRow, r: { seen: number; fresh: number } | null): void {
    if (!r) {
      // Three failures in a row and the board is set aside.
      this.db
        .prepare("UPDATE boards SET failures = failures + 1, status = CASE WHEN failures + 1 >= 3 THEN 'dead' ELSE status END, last_swept_at = ? WHERE ats = ? AND token = ?")
        .run(now(), b.ats, b.token);
      return;
    }
    this.db
      .prepare("UPDATE boards SET failures = 0, seen = ?, fresh = fresh + ?, last_swept_at = ? WHERE ats = ? AND token = ?")
      .run(r.seen, r.fresh, now(), b.ats, b.token);
  }

  /** Cached result of looking for a company's board: undefined = never looked (or the lookup expired). */
  probe(company: string): string | null | undefined {
    const row = this.db.prepare("SELECT found FROM probes WHERE company = ?").get(companyKey(company)) as any;
    return row ? row.found : undefined;
  }

  /** What employer-form lookups found, by outcome: linked, nothing online, or the hiring system the form is on. */
  lookupOutcomes(): { outcome: string; n: number }[] {
    const rows = this.db.prepare("SELECT found FROM probes WHERE company LIKE 'form %'").all() as { found: string | null }[];
    const n = new Map<string, number>();
    for (const r of rows) {
      const k = r.found?.startsWith("form:") ? "linked to a fillable form" : r.found === "none" ? "nothing found online (skipped)" : `on ${r.found?.replace(/^miss:/, "") ?? "unknown"}`;
      n.set(k, (n.get(k) ?? 0) + 1);
    }
    return [...n].map(([outcome, count]) => ({ outcome, n: count })).sort((a, b) => b.n - a.n);
  }

  setProbe(company: string, found: string | null): void {
    this.db.prepare("INSERT OR REPLACE INTO probes (company, found, at) VALUES (?, ?, ?)").run(companyKey(company), found, now());
  }

  // ---------------- exclusions ----------------

  addExclusion(kind: ExclusionKind, pattern: string, origin: string, reason: string): boolean {
    return (
      this.db
        .prepare("INSERT OR IGNORE INTO exclusions (kind, pattern, origin, reason, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(kind, pattern.trim(), origin, reason, now()).changes > 0
    );
  }

  /** Whether the company said this job's posting is fake. Removing the company's exclusion takes that back. */
  reportedFake(row: JobRow): boolean {
    return Boolean(screenOf(row).fake) && this.disowned(row.company);
  }

  /** Whether the company said any posting in its name is fake, so nothing more is sent to it. */
  disowned(company: string): boolean {
    const key = companyKey(company);
    const said = this.db.prepare("SELECT company FROM jobs WHERE json_extract(screen, '$.fake')").all() as { company: string }[];
    return said.some((j) => companyKey(j.company) === key) && this.exclusions().some((e) => e.kind === "company" && companyKey(e.pattern) === key);
  }

  exclusions(): ExclusionRow[] {
    return this.db.prepare("SELECT * FROM exclusions ORDER BY id").all() as unknown as ExclusionRow[];
  }

  /** Jobs an exclusion ruled out in the past days. */
  excludedBy(e: Pick<ExclusionRow, "kind" | "pattern">, days: number): JobRow[] {
    return this.db.prepare("SELECT * FROM jobs WHERE status = 'rejected' AND reason = ? AND COALESCE(updated_at, discovered_at) >= ? ORDER BY discovered_at DESC").all(`excluded (${e.kind}: ${e.pattern})`, daysAgo(days)) as unknown as JobRow[];
  }

  removeExclusion(id: number): boolean {
    return this.db.prepare("DELETE FROM exclusions WHERE id = ?").run(id).changes > 0;
  }

  hitExclusion(id: number, n = 1): void {
    this.db.prepare("UPDATE exclusions SET hits = hits + ? WHERE id = ?").run(n, id);
  }

  // ---------------- memory ----------------

  note(kind: string, text: string): void {
    this.db.prepare("INSERT INTO journal (at, kind, text) VALUES (?, ?, ?)").run(now(), kind, text);
  }

  journal(limit: number): { at: string; kind: string; text: string }[] {
    return (this.db.prepare("SELECT at, kind, text FROM journal ORDER BY id DESC LIMIT ?").all(limit) as any[]).reverse();
  }

  meta(key: string): string | undefined {
    return (this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as any)?.value;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(key, value);
  }

  // ---------------- usage ----------------

  recordUsage(purpose: string, u: LlmUsage): void {
    this.db
      .prepare(
        `INSERT INTO usage_daily (day, purpose, calls, input, output, cached) VALUES (?, ?, 1, ?, ?, ?)
         ON CONFLICT (day, purpose) DO UPDATE SET calls = calls + 1, input = input + excluded.input,
           output = output + excluded.output, cached = cached + excluded.cached`,
      )
      .run(now().slice(0, 10), purpose, u.input, u.output, u.cached);
  }

  usageSummary(days = 30): { purpose: string; calls: number; input: number; output: number; cached: number }[] {
    return this.db
      .prepare(
        `SELECT purpose, SUM(calls) AS calls, SUM(input) AS input, SUM(output) AS output, SUM(cached) AS cached
         FROM usage_daily WHERE day >= ? GROUP BY purpose ORDER BY SUM(input) + SUM(output) DESC`,
      )
      .all(daysAgo(days).slice(0, 10)) as any[];
  }

  close(): void {
    if (!this.db.isOpen) return;
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {}
    this.db.close();
  }
}
