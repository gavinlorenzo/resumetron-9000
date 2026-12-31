import { join } from "node:path";
import type { Config } from "./config.ts";
import { Registry, ashbyRemote, breezyPlace } from "./registry.ts";
import { Directory, type Opening, type TitlePicker } from "./directory.ts";
import type { Home } from "./places.ts";
import { tooMany, workdayReady } from "./sendable.ts";
import type { Goal, Job } from "./schema.ts";
import { type Liveness, checkLiveness } from "./liveness.ts";
import { cleanPosting } from "./posting.ts";
import { companyKey, sameJob } from "./ledger.ts";
import type { Meter } from "./llm/index.ts";
import { isPaylocityUrl } from "./forms/paylocity.ts";
import { type ApplyLink, himalayasLinks, himalayasToken, isHimalayasUrl } from "./himalayas.ts";
import { createLookup } from "./lookup.ts";
import { salaryRange, yearly } from "./pay.ts";
import type { TitleRank } from "./match.ts";
import { errorMessage, HttpError, canonicalUrl, decodeEntities, fetchJson, htmlToText, politeFetch, shortHash } from "./util.ts";

// Job sources are official public APIs only. LinkedIn and Indeed are deliberately absent:
// their terms forbid automated applying and accounts that do it get banned.

export type Ats = "greenhouse" | "lever" | "ashby" | "smartrecruiters" | "workable" | "recruitee" | "workday";
export type SearchSource = "usajobs" | "adzuna" | "himalayas";

/** Everything the campaign needs from the outside world. Swappable in tests. */
export interface SourceSet {
  /** Every open role on one company's board. `keep` limits boards that charge a request per posting; `refused` hears when one stops answering partway. */
  sweep(ats: Ats, token: string, company: string, keep?: TitleFilter, refused?: (e: unknown) => void): Promise<Job[]>;
  /** One posting read from its employer URL, for boards too large to sweep for one job (Workday). */
  posting?(url: string, company: string, title: string): Promise<Job | null>;
  /** A public page's HTML (GET only), to follow a careers page to the form it links to. */
  page?(url: string): Promise<string>;
  /** Employer posting URLs found by a web search for one job. Optional: needs `sources.lookup`. */
  lookup?(company: string, title: string): Promise<string[]>;
  /** Where Himalayas sends applicants for one of its jobs. Only there once Himalayas is connected. */
  applyLink?(jobUrl: string): Promise<ApplyLink>;
  /** One opening read from its link on a hiring system. Null when it's gone, undefined on a system that can't be read. */
  opening?(url: string, company: string, title: string): Promise<Job | null | undefined>;
  /** One page of keyword results. `more` is false once the result list has been read to its end. */
  search(source: SearchSource, query: string, location: string, page: number): Promise<{ jobs: Job[]; more: boolean }>;
  /** The employer's own posting for a job an aggregator listed, from the job index. Throws when its site has to be left alone for now. */
  employerPosting?(company: string, title: string, skip?: (url: string) => boolean, refused?: (url: string, e: unknown) => void): Promise<Job | null>;
  /** The next openings from the job index that `pick` chose by title, read in full. */
  openings?(limit: number, pick: TitlePicker, skip?: (url: string) => boolean, refused?: (url: string, e: unknown) => void): Promise<Job[]>;
  /** Puts every title in the job index to `pick` again, because the limits it went by are looser now. */
  readTitlesAgain?(): Promise<void>;
  /** Openings the job index left out: on Workday when it isn't set up, and on site elsewhere in their state. */
  leftOut?(): Promise<{ onWorkday: number; elsewhere: number }>;
  /** Finds a company's job board by guessing its token on each ATS that can be probed. */
  findBoard(company: string): Promise<{ ats: Ats; token: string } | null>;
  /** Whether a posting is still open. Optional: without it, every job is assumed open. */
  alive?(job: Job): Promise<Liveness>;
}

const isRemote = (...xs: (string | undefined)[]) => xs.some((x) => x && /remote|anywhere|distributed|worldwide/i.test(x));

/** Builds a job with its id, and cleans the description before anything reads it. */
const job = (j: Omit<Job, "id" | "description"> & { description?: string; html?: string }): Job => {
  const { html, description, ...rest } = j;
  const clean = cleanPosting(html ?? description ?? "", { html: html !== undefined });
  return { ...rest, description: clean.text, ...(clean.flags.length ? { flags: clean.flags } : {}), id: shortHash(`${j.source}|${j.url}`) };
};

// ---------------- company boards ----------------

const greenhouseJob = (token: string, j: any, name?: string): Job =>
  job({
    source: "greenhouse",
    company: name ?? j.company_name ?? token,
    title: j.title,
    location: j.location?.name ?? "",
    remote: isRemote(j.location?.name, j.title),
    url: j.absolute_url,
    // The hosted form works for every board, even when absolute_url is a company site.
    applyUrl: `https://job-boards.greenhouse.io/embed/job_app?for=${encodeURIComponent(token)}&token=${j.id}`,
    html: j.content ?? "",
    postedAt: j.first_published ?? j.updated_at,
    autoApplicable: true,
  });

async function greenhouse(token: string, name?: string): Promise<Job[]> {
  const data = await fetchJson(`https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(token)}/jobs?content=true`);
  return (data.jobs ?? []).map((j: any) => greenhouseJob(token, j, name));
}

/** The employment type, which some boards keep apart from the text: "FullTime" reads "Employment type: Full time". */
const typeLine = (type?: string) => (type ? `<p>Employment type: ${type.replace(/([a-z])([A-Z])/g, "$1 $2")}</p>` : "");

const leverJob = (site: string, j: any, name?: string): Job =>
  job({
    source: "lever",
    company: name ?? site,
    title: j.text,
    location: j.categories?.location ?? "",
    remote: j.workplaceType === "remote" || isRemote(j.categories?.location),
    url: j.hostedUrl,
    applyUrl: j.applyUrl ?? `${j.hostedUrl}/apply`,
    html: [typeLine(j.categories?.commitment), j.description ?? j.descriptionPlain, ...(j.lists ?? []).map((l: any) => `<h3>${l.text}</h3>${l.content ?? ""}`), j.additional ?? j.additionalPlain]
      .filter(Boolean)
      .join("<br>"),
    postedAt: j.createdAt ? new Date(j.createdAt).toISOString() : undefined,
    salaryMin: yearly(j.salaryRange?.min, j.salaryRange?.interval),
    salaryMax: yearly(j.salaryRange?.max, j.salaryRange?.interval),
    autoApplicable: true,
  });

async function lever(site: string, name?: string): Promise<Job[]> {
  const data = await fetchJson(`https://api.lever.co/v0/postings/${encodeURIComponent(site)}?mode=json`);
  return (data ?? []).map((j: any) => leverJob(site, j, name));
}

async function ashby(board: string, name?: string): Promise<Job[]> {
  const data = await fetchJson(`https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(board)}?includeCompensation=true`);
  return (data.jobs ?? [])
    .filter((j: any) => j.isListed !== false)
    .map((j: any) =>
      job({
        source: "ashby",
        company: name ?? board,
        title: j.title,
        location: j.location ?? "",
        remote: ashbyRemote(j) || isRemote(j.location),
        url: j.jobUrl,
        applyUrl: j.applyUrl ?? `${j.jobUrl}/application`,
        html: `${typeLine(j.employmentType)}${j.descriptionHtml ?? j.descriptionPlain ?? ""}`,
        postedAt: j.publishedAt,
        ...salaryRange(j.compensation?.scrapeableCompensationSalarySummary ?? j.compensation?.compensationTierSummary),
        autoApplicable: true,
      }),
    );
}

/**
 * The employer's name as its own posting page titles it, since the job index and these systems'
 * APIs give only a short code: Lever writes "Acme - Analyst", Ashby "Analyst @ Acme", Workday "Acme Careers".
 */
async function employerName(url: string, title: string, code: string): Promise<string> {
  const html = await fetch(url, { headers: { "User-Agent": "resumetron-9000" }, signal: AbortSignal.timeout(15_000) }).then((r) => (r.ok ? r.text() : ""), () => "");
  const page = decodeEntities(html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] ?? "").trim();
  const name = page.includes(" @ ") ? page.split(" @ ").pop()! : page.endsWith(title) ? page.slice(0, -title.length).replace(/\s*-\s*$/, "") : "";
  return name.trim() || code;
}

/** One opening from the job index, read from the employer's hiring system. Null once it's gone. */
async function readOpening(url: string, code: string, title: string, location = ""): Promise<Job | null | undefined> {
  const u = new URL(url);
  const board = boardFromUrl(url);
  const id = u.searchParams.get("gh_jid") ?? (u.pathname.startsWith("/embed/job_app") ? u.searchParams.get("token") : null) ?? u.pathname.match(/\/jobs\/(\d+)/)?.[1];
  if (id && (!board || board.ats === "greenhouse")) {
    const token = board?.token ?? code;
    return greenhouseJob(token, await fetchJson(`https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(token)}/jobs/${id}`));
  }
  if (board?.ats === "lever") {
    const posting = u.pathname.split("/").filter(Boolean)[1];
    return leverJob(board.token, await fetchJson(`https://api.lever.co/v0/postings/${encodeURIComponent(board.token)}/${posting}`), await employerName(url, title, code));
  }
  if (board?.ats === "ashby") return (await ashby(board.token, await employerName(url, title, code))).find((j) => canonicalUrl(j.url) === canonicalUrl(url)) ?? null;
  if (isPaylocityUrl(url)) return paylocityPosting(url, code);
  if (isBambooUrl(url)) return bambooPosting(url, code);
  if (isPinpointUrl(url)) return pinpointPosting(url, code);
  if (u.hostname === "apply.workable.com") return board ? workablePosting(url, code) : workableListing(url, code, title, location);
  if (board?.ats === "workday") return workdayPosting(url, code, "");
  if (isManatalUrl(url) || isBreezyUrl(url)) return singlePosting(url, code, title);
  if (isHimalayasUrl(url)) return himalayasPosting(url);
  return undefined;
}

/** A posting read from any link: through the employer's hiring system when it's one we know, otherwise from the page. */
export async function readPosting(url: string): Promise<{ description: string; title?: string; company?: string }> {
  const token = boardFromUrl(url)?.token;
  const job = token || isSinglePostingUrl(url) || isHimalayasUrl(url) ? await readOpening(url, token ?? "", "").catch(() => null) : null;
  if (job) return token ? { ...job, company: await employerName(url, job.title, job.company) } : job;
  const res = await fetch(url, { headers: { "User-Agent": "resumetron-9000" }, signal: AbortSignal.timeout(20_000) });
  const html = res.ok ? await res.text() : "";
  const description = htmlToText(html);
  if (description.length < 600) throw new Error(`couldn't read a job posting at ${url}${res.ok ? "" : ` (HTTP ${res.status})`}. Save the posting's text in a .txt file and use that instead`);
  return { description, title: decodeEntities(html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] ?? "").trim() || undefined };
}

// The boards below list jobs whose forms Resumetron doesn't fill on its own yet: packets are
// prepared, and `apply --handoff` fills what it can in a visible browser for you to finish.

async function smartrecruiters(id: string, name?: string, keep?: TitleFilter): Promise<Job[]> {
  const base = `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(id)}/postings`;
  const out: Job[] = [];
  for (let offset = 0, total = Infinity; offset < Math.min(total, 500); offset += 100) {
    const page = await fetchJson(`${base}?limit=100&offset=${offset}`);
    total = page.totalFound ?? 0;
    const content: any[] = page.content ?? [];
    if (!content.length) break;
    for (const p of content.filter((p) => p.active !== false && (!keep || keep(p.name))).slice(0, DETAIL_CAP - out.length)) {
      try {
        const d = await fetchJson(`${base}/${p.id}`);
        const loc = [d.location?.city, d.location?.region, d.location?.country].filter(Boolean).join(", ");
        const url = `https://jobs.smartrecruiters.com/${id}/${d.id}`;
        out.push(
          job({
            source: "smartrecruiters", company: name ?? d.company?.name ?? id, title: d.name, location: d.location?.fullLocation ?? loc,
            remote: Boolean(d.location?.remote) || isRemote(loc), url, applyUrl: `${url}?oga=true`,
            html: Object.values(d.jobAd?.sections ?? {}).map((s: any) => `${s.title ? `<h3>${s.title}</h3>` : ""}${s.text ?? ""}`).join(""),
            postedAt: d.releasedDate, autoApplicable: false,
          }),
        );
      } catch {} // a posting unpublished between the list and the detail call
    }
    if (out.length >= DETAIL_CAP) break;
  }
  return out;
}

const workableUrl = (account: string, code: string) => `https://apply.workable.com/${account}/j/${code}/`;

/**
 * An opening the job index links to by its code alone (/j/CODE). Workable refuses a connection that reads
 * more than about ten postings from employers' accounts, so it is read from Workable's own job site instead.
 */
async function workableListing(url: string, company: string, title: string, location: string): Promise<Job | null> {
  const name = (s: string) => companyKey(s).replace(/ /g, "");
  const country = location.replace(/ \(\+.*$/, "").split(",").pop()!.trim(); // "Remote, United States (+4 more)"
  const search = new URLSearchParams({ query: title, location: country, ...(isRemote(location) ? { workplace: "remote" } : {}) });
  for (let page = 1; page <= 3; page++) {
    const found = await fetchJson(`https://jobs.workable.com/api/v1/jobs?${search}`);
    const j = found.jobs.find((x: any) => name(x.company.title) === name(company) && sameJob(x.title, title));
    if (j) {
      return job({
        source: "workable", company: j.company.title, title: j.title, remote: j.workplace === "remote",
        location: location.replace(/ \(\+.*$/, ""), // the same job is listed once for each place, so this may be another place's copy
        url, applyUrl: `${url.replace(/\/$/, "")}/apply`, html: [typeLine(j.employmentType), j.description, j.requirementsSection, j.benefitsSection].filter(Boolean).join(""),
        postedAt: j.created, autoApplicable: true,
      });
    }
    if (!found.nextPageToken || !found.jobs.length) break;
    search.set("pageToken", found.nextPageToken);
  }
  return null;
}

async function workablePosting(url: string, company: string): Promise<Job | null> {
  const account = boardFromUrl(url)?.token;
  const code = url.match(/\/j\/([A-Z0-9]+)/i)?.[1];
  if (!account || !code) return null;
  const j = await fetchJson(`https://apply.workable.com/api/v1/accounts/${encodeURIComponent(account)}/jobs/${code}`);
  if (j.state !== "published") return null;
  const places = (j.locations?.length ? j.locations : [j.location]).filter((l: any) => l && !l.hidden).map((l: any) => [l.city, l.region, l.country].filter(Boolean).join(", "));
  const page = workableUrl(account, code);
  return job({
    source: "workable", company, title: j.title, location: places.join("; "),
    remote: j.remote === true || j.workplace === "remote", url: page, applyUrl: `${page}apply/`,
    html: [j.description, j.requirements, j.benefits].filter(Boolean).join(""), postedAt: j.published,
    salaryMin: yearly(j.salary_from, j.salary_frequency), salaryMax: yearly(j.salary_to, j.salary_frequency), autoApplicable: true,
  });
}

async function workable(account: string, name?: string): Promise<Job[]> {
  const data = await fetchJson(`https://www.workable.com/api/accounts/${encodeURIComponent(account)}?details=true`);
  return (data.jobs ?? [])
    .filter((j: any) => j.published !== false && j.active !== false)
    .map((j: any) => {
      const loc = [j.city, j.state, j.country].filter(Boolean).join(", ") || (typeof j.location === "string" ? j.location : "");
      const url = workableUrl(account, j.shortcode);
      return job({
        source: "workable", company: name ?? data.name ?? account, title: j.title, location: loc,
        remote: j.telecommuting === true || j.workplace_type === "remote" || isRemote(loc), url, applyUrl: `${url}apply/`,
        html: [j.description, j.requirements, j.benefits].filter(Boolean).join(""), postedAt: j.published_on ?? j.created_at, autoApplicable: true,
      });
    });
}

async function recruitee(sub: string, name?: string): Promise<Job[]> {
  const data = await fetchJson(`https://${encodeURIComponent(sub)}.recruitee.com/api/offers/`);
  return (data.offers ?? [])
    .filter((o: any) => !o.status || o.status === "published")
    .map((o: any) =>
      job({
        source: "recruitee", company: name ?? o.company_name ?? sub, title: o.title, location: o.location ?? [o.city, o.country].filter(Boolean).join(", "),
        remote: Boolean(o.remote) || isRemote(o.location), url: o.careers_url, applyUrl: o.careers_apply_url ?? o.careers_url,
        html: [o.description, o.requirements].filter(Boolean).join(""), postedAt: o.published_at ?? o.created_at,
        salaryMin: yearly(o.salary?.min, o.salary?.period), salaryMax: yearly(o.salary?.max, o.salary?.period),
        autoApplicable: false,
      }),
    );
}

/**
 * Workday boards are "tenant/wdN/site", e.g. "nvidia/wd5/NVIDIAExternalCareerSite": the
 * datacenter can't be guessed, so a Workday board comes from a URL you or an aggregator supply.
 * Each posting's text costs a second request, so titles are filtered first and reads are capped.
 */
async function workday(board: string, name?: string, keep?: TitleFilter, refused?: (e: unknown) => void): Promise<Job[]> {
  const [tenant, dc, site] = board.split("/");
  if (!tenant || !/^wd\d+$/.test(dc ?? "") || !site) throw new Error(`a Workday board looks like tenant/wd5/site, not "${board}"`);
  const host = `https://${tenant}.${dc}.myworkdayjobs.com`;
  const api = `${host}/wday/cxs/${tenant}/${site}`;
  const paths: { path: string; title: string }[] = [];
  for (let offset = 0; offset < 200; offset += 20) {
    const page = await fetchJson(`${api}/jobs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ appliedFacets: {}, limit: 20, offset, searchText: "" }),
    });
    const list: any[] = page.jobPostings ?? [];
    for (const p of list) if (p.externalPath && (!keep || keep(p.title ?? ""))) paths.push({ path: p.externalPath, title: p.title });
    if (list.length < 20 || paths.length >= DETAIL_CAP) break;
  }
  const out: Job[] = [];
  for (const { path } of paths.slice(0, DETAIL_CAP)) {
    try {
      const j = await workdayDetail(tenant, dc, site, path, name ?? tenant);
      if (j) out.push(j);
    } catch (e) {
      if (!tooMany(e)) continue;
      refused?.(e);
      break;
    }
  }
  return out;
}

async function workdayDetail(tenant: string, dc: string, site: string, path: string, company: string): Promise<Job | null> {
  const host = `https://${tenant}.${dc}.myworkdayjobs.com`;
  const d = (await fetchJson(`${host}/wday/cxs/${tenant}/${site}${path}`)).jobPostingInfo;
  if (!d || d.posted === false || d.canApply === false) return null;
  const url = d.externalUrl ?? `${host}/${site}${path}`;
  const loc = [d.location, ...(d.additionalLocations ?? [])].filter(Boolean).join("; ");
  return job({
    source: "workday", company, title: d.title, location: loc,
    remote: /remote/i.test(`${d.remoteType ?? ""} ${loc}`), url, applyUrl: `${url.replace(/\/$/, "")}/apply`,
    html: d.jobDescription ?? "", postedAt: d.startDate, autoApplicable: false,
  });
}

// Manatal career pages (careers-page.com) host one plain form per job, which the generic filler
// handles. They have no public listing API, so they're read one posting at a time.
const MANATAL = /^https?:\/\/(?:www\.)?careers-page\.com\/([^/?#]+)\/job\/([A-Za-z0-9]+)/i;
const isManatalUrl = (url: string) => MANATAL.test(url);

/** One Manatal posting: its title comes from the page title ("<job> - <company> | Career Page"). */
async function manatalPosting(raw: string, company: string): Promise<Job | null> {
  const m = raw.match(MANATAL);
  if (!m) return null;
  const url = `https://www.careers-page.com/${m[1]}/job/${m[2]}`;
  const res = await fetch(url, { headers: { "User-Agent": "resumetron-9000", Accept: "text/html" }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) return null;
  const html = await res.text();
  const page = decodeEntities(html.match(/<title>([^<]*)<\/title>/i)?.[1] ?? "").replace(/\s*\|\s*Career Page\s*$/i, "").trim();
  const cut = page.lastIndexOf(" - ");
  const title = (cut > 0 ? page.slice(0, cut) : page).trim();
  if (!title) return null;
  return job({
    source: "manatal", company, title, location: "", remote: /remote/i.test(html), url, applyUrl: `${url}/apply`,
    html: html.match(/<body[^>]*>([\s\S]*)<\/body>/i)?.[1] ?? "", autoApplicable: true,
  });
}

// Breezy career sites (<company>.breezy.hr) also host one plain form per job (/p/<id>/apply),
// with no CAPTCHA, so they're read the same way.
const BREEZY = /^https?:\/\/([\w-]+)\.breezy\.hr\/p\/([\w-]+)/i;
export const isBreezyUrl = (url: string) => BREEZY.test(url);

/** One Breezy posting: its title comes from the page title ("<job> at <company>"). */
async function breezyPosting(raw: string, company: string): Promise<Job | null> {
  const m = raw.match(BREEZY);
  if (!m) return null;
  const url = `https://${m[1]}.breezy.hr/p/${m[2]}`;
  const res = await fetch(url, { headers: { "User-Agent": "resumetron-9000", Accept: "text/html" }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) return null;
  const html = await res.text();
  const page = decodeEntities(html.match(/<title>([^<]*)<\/title>/i)?.[1] ?? "").trim();
  const cut = page.lastIndexOf(" at ");
  const title = (cut > 0 ? page.slice(0, cut) : page).trim();
  if (!title) return null;
  const listed = ((await fetchJson(`https://${m[1]}.breezy.hr/json`).catch(() => null)) ?? []).find((j: any) => m[2].startsWith(j.id));
  return job({
    source: "breezy", company, title, ...(listed ? breezyPlace(listed) : { location: "", remote: /remote/i.test(html) }), postedAt: listed?.published_date, url, applyUrl: `${url}/apply`,
    html: html.match(/<div class="description"[^>]*>([\s\S]*?)<\/div>\s*<\/div>/i)?.[1] ?? html.match(/<body[^>]*>([\s\S]*)<\/body>/i)?.[1] ?? "",
    autoApplicable: true,
  });
}

/** The company's page on a system where anyone can open one under any name: "acme.breezy.hr", "careers-page.com/acme". */
export function selfServicePage(url: string): string | undefined {
  const hosted = url.match(BREEZY) ?? url.match(PINPOINT);
  return hosted ? new URL(url).hostname : url.match(MANATAL) ? `careers-page.com/${url.match(MANATAL)![1]}` : undefined;
}

/** Boards read one posting at a time, because they have no listing API to sweep. */
export const isSinglePostingUrl = (url: string) => isManatalUrl(url) || isBreezyUrl(url) || isPaylocityUrl(url) || isBambooUrl(url) || isPinpointUrl(url);

const BAMBOO = /^https:\/\/([\w-]+)\.bamboohr\.com\/(?:careers|jobs)\/(\d+)/i;
export const isBambooUrl = (url: string) => BAMBOO.test(url);

/** One BambooHR posting. */
async function bambooPosting(raw: string, company: string): Promise<Job | null> {
  const [, tenant, id] = raw.match(BAMBOO)!;
  const base = `https://${tenant}.bamboohr.com/careers`;
  const j = (await fetchJson(`${base}/${id}/detail`)).result?.jobOpening;
  if (!j || j.jobOpeningStatus !== "Open") return null;
  const about = await fetchJson(`${base}/company-info`).catch(() => undefined);
  const place = [j.location?.city ?? j.atsLocation?.city, j.location?.state ?? j.atsLocation?.state, j.location?.addressCountry ?? j.atsLocation?.country].filter(Boolean).join(", ");
  return job({
    source: "bamboohr", company: about?.result?.name ?? company, title: j.jobOpeningName, location: place, remote: j.locationType === "1" || isRemote(place, j.jobOpeningName),
    url: `${base}/${id}`, applyUrl: `${base}/${id}`, postedAt: j.datePosted, ...salaryRange(j.compensation ?? undefined), autoApplicable: true,
    html: `${typeLine(j.employmentStatusLabel ?? undefined)}${j.compensation ? `<p>Pay: ${j.compensation}</p>` : ""}${j.description ?? ""}`,
  });
}

const PINPOINT = /^https:\/\/([\w-]+)\.pinpointhq\.com\/(?:[\w-]+\/)?postings\/([0-9a-f-]{36})/i;
const isPinpointUrl = (url: string) => PINPOINT.test(url);

/** One Pinpoint posting, from the employer's public list. */
async function pinpointPosting(raw: string, company: string): Promise<Job | null> {
  const [, tenant, id] = raw.match(PINPOINT)!;
  const j = ((await fetchJson(`https://${tenant}.pinpointhq.com/postings.json`)).data ?? []).find((x: any) => x.path?.includes(id));
  if (!j) return null;
  const url = `https://${tenant}.pinpointhq.com/en/postings/${id}`;
  const place = [j.location?.city, j.location?.province].filter(Boolean).join(", ");
  const paid = j.compensation_visible && j.compensation_currency === "USD";
  const part = (head: string | undefined, body: string | undefined) => (body ? `${head ? `<h3>${head}</h3>` : ""}${body}` : "");
  return job({
    source: "pinpoint", company, title: j.title, location: j.workplace_type === "remote" ? j.location?.name || "Remote" : place || j.location?.name || "", remote: j.workplace_type === "remote",
    url, applyUrl: `${url}/applications/new`, autoApplicable: true,
    salaryMin: paid ? yearly(j.compensation_minimum, j.compensation_frequency) : undefined, salaryMax: paid ? yearly(j.compensation_maximum, j.compensation_frequency) : undefined,
    html: `${typeLine(j.employment_type_text)}${j.compensation_visible && j.compensation ? `<p>Pay: ${j.compensation}</p>` : ""}${j.description ?? ""}${part(j.key_responsibilities_header, j.key_responsibilities)}${part(j.skills_knowledge_expertise_header, j.skills_knowledge_expertise)}${part(j.benefits_header, j.benefits)}`,
  });
}

/** One Paylocity posting. Its page carries job data for search engines (date, pay, town) unless the job is remote. */
async function paylocityPosting(raw: string, company: string): Promise<Job | null> {
  const id = raw.match(/\/Jobs\/(?:Details|Apply)\/(\d+)/i)?.[1];
  if (!id) return null;
  const url = `https://recruiting.paylocity.com/recruiting/Jobs/Details/${id}`;
  const page = await (await politeFetch(url)).text();
  const html = page.split('class="job-preview-details">')[1]?.split(/<footer|<script/)[0];
  if (!html) return null; // a closed job leads to "Job not found"
  const shown = JSON.parse(page.match(/window\.pageData = (\{.*?\});/)?.[1] ?? "{}");
  const data = JSON.parse(page.match(/application\/ld\+json">\s*(\{[\s\S]*?\})\s*<\/script>/)?.[1] ?? "{}");
  const place = [data.jobLocation].flat()[0]?.address;
  const pay = data.baseSalary?.value;
  const line = htmlToText(page.match(/class="preview-location">([\s\S]*?)<\/div>/)?.[1] ?? "").replace(/\s+/g, " ").trim(); // "Fully Remote • Remote • Operations"
  const location = [place?.addressLocality, place?.addressRegion].filter(Boolean).join(", ") || line.split("•")[0].trim();
  return job({
    source: "paylocity", company: (data.hiringOrganization?.name ?? shown.moduleName ?? company).replace(/\s+careers$/i, ""), title: data.title ?? shown.jobTitle, location,
    remote: /\bfully remote\b/i.test(line) || isRemote(location, data.title ?? shown.jobTitle), url, applyUrl: `https://recruiting.paylocity.com/Recruiting/Jobs/Apply/${id}`,
    html, postedAt: data.datePosted,
    salaryMin: yearly(pay?.minValue, pay?.unitText), salaryMax: yearly(pay?.maxValue, pay?.unitText), autoApplicable: true,
  });
}

/** A single posting read from its URL, on the boards that are read one posting at a time. */
const singlePosting = (url: string, company: string, title: string) =>
  isManatalUrl(url) ? manatalPosting(url, company) : isBreezyUrl(url) ? breezyPosting(url, company) : isPaylocityUrl(url) ? paylocityPosting(url, company) : isBambooUrl(url) ? bambooPosting(url, company) : isPinpointUrl(url) ? pinpointPosting(url, company) : workdayPosting(url, company, title);

/** One Workday posting, from its own URL or by looking the title up on the employer's Workday site. */
async function workdayPosting(raw: string, company: string, title: string): Promise<Job | null> {
  const board = boardFromUrl(raw);
  if (board?.ats !== "workday") return null;
  const [tenant, dc, site] = board.token.split("/");
  const path = new URL(raw).pathname.match(/\/job\/.+$/)?.[0]?.replace(/\/apply\/?$/, "");
  const direct = path && (await workdayDetail(tenant, dc, site, path, company).catch(gone));
  if (direct && (!title || sameJob(direct.title, title))) return direct;
  if (!title) return null;
  const found = await fetchJson(`https://${tenant}.${dc}.myworkdayjobs.com/wday/cxs/${tenant}/${site}/jobs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ appliedFacets: {}, limit: 20, offset: 0, searchText: title.replace(/[^\p{L}\p{N}\s-]/gu, " ") }),
  }).catch(gone);
  const hit = (found?.jobPostings ?? []).find((p: any) => p.externalPath && sameJob(p.title ?? "", title));
  return hit ? workdayDetail(tenant, dc, site, hit.externalPath, company).catch(gone) : null;
}

/** A refusal is an answer. Being busy, or not answering at all, is not: the caller can try again later. */
const gone = (e: unknown) => {
  if (e instanceof HttpError && ![429, 503].includes(e.status)) return null;
  throw e;
};

/** Titles worth a detail request: boards that charge one request per posting read only these. */
type TitleFilter = (title: string) => boolean;
const DETAIL_CAP = 40;

const BOARDS: Record<Ats, (token: string, name?: string, keep?: TitleFilter, refused?: (e: unknown) => void) => Promise<Job[]>> = {
  greenhouse, lever, ashby, smartrecruiters, workable, recruitee, workday,
};
export const ATS_NAMES = Object.keys(BOARDS) as Ats[];
/** Boards whose application forms Resumetron fills on its own. */
export const FILLABLE: Ats[] = ["greenhouse", "lever", "ashby", "workable"];

/** Confirms a board token exists and reports how many jobs it lists. */
export async function checkBoard(ats: Ats, token: string): Promise<number> {
  // These two answer an unknown company with an empty list, not a 404, so ask for the count.
  if (ats === "smartrecruiters") {
    return (await fetchJson(`https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(token)}/postings?limit=1`)).totalFound ?? 0;
  }
  if (ats === "workday") {
    const [tenant, dc, site] = token.split("/");
    const page = await fetchJson(`https://${tenant}.${dc}.myworkdayjobs.com/wday/cxs/${tenant}/${site}/jobs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ appliedFacets: {}, limit: 1, offset: 0, searchText: "" }),
    });
    return page.total ?? (page.jobPostings ?? []).length;
  }
  return (await BOARDS[ats](token)).length;
}

/**
 * The job board a posting URL belongs to, when it's one Resumetron reads:
 * an aggregator's link to an employer's own board turns into that whole board.
 */
export function boardFromUrl(raw: string): { ats: Ats; token: string } | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  const first = u.pathname.split("/").filter(Boolean)[0];
  if (/(^|\.)greenhouse\.io$/.test(host)) {
    const t = u.pathname.match(/^\/v1\/boards\/([^/]+)/)?.[1] ?? u.searchParams.get("for") ?? (first !== "embed" ? first : undefined);
    return t ? { ats: "greenhouse", token: t } : null;
  }
  if (host === "jobs.lever.co" && first) return { ats: "lever", token: first };
  if (host === "jobs.ashbyhq.com" && first) return { ats: "ashby", token: decodeURIComponent(first) };
  if ((host === "jobs.smartrecruiters.com" || host === "careers.smartrecruiters.com") && first) return { ats: "smartrecruiters", token: first };
  if (host === "apply.workable.com" && first && first !== "j") return { ats: "workable", token: first };
  const rec = host.match(/^([\w-]+)\.recruitee\.com$/);
  if (rec) return { ats: "recruitee", token: rec[1] };
  const wd = host.match(/^([\w-]+)\.(wd\d+)\.myworkdayjobs\.com$/);
  if (wd) {
    const parts = u.pathname.split("/").filter(Boolean);
    const site = /^[a-z]{2}-[A-Z]{2}$/.test(parts[0] ?? "") ? parts[1] : parts[0];
    if (site && site !== "wday") return { ats: "workday", token: `${wd[1]}/${wd[2]}/${site}` };
  }
  return null;
}

/** A company's name without the words that come and go: "The Acme Group, Inc." is "acme". */
const bareName = (s: string) => companyKey(s).split(" ").filter((w) => !/^(the|careers?|jobs?|international|holdings?|group|company|usa?|global)$/.test(w)).join(" ");

/** The employer's name as its own board gives it. Undefined when the board doesn't say. */
async function boardName(ats: Ats, token: string): Promise<string | undefined> {
  const id = encodeURIComponent(token);
  const titled = async (url: string) => decodeEntities((await (await politeFetch(url)).text()).match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] ?? "").trim();
  switch (ats) {
    case "greenhouse":
      return (await fetchJson(`https://boards-api.greenhouse.io/v1/boards/${id}`)).name;
    case "smartrecruiters":
      return (await fetchJson(`https://api.smartrecruiters.com/v1/companies/${id}/postings?limit=1`)).content?.[0]?.company?.name;
    case "workable":
      return (await fetchJson(`https://www.workable.com/api/accounts/${id}`)).name;
    case "recruitee":
      return (await fetchJson(`https://${id}.recruitee.com/api/offers/`)).offers?.[0]?.company_name;
    case "lever":
      return titled(`https://jobs.lever.co/${id}`);
    case "ashby":
      return titled(`https://jobs.ashbyhq.com/${id}`);
    case "workday":
      return undefined;
  }
}

/** Whether two names are one employer's: "Acme" and "The Acme Group, Inc.", or "Hot Dog" and "Hot Dog & Bun", but not "National" and "National League of Cities". */
export function sameEmployer(a: string, b: string): boolean {
  const [short, long] = [bareName(a), bareName(b)].sort((x, y) => x.length - y.length);
  if (!short) return false;
  return short.replace(/ /g, "") === long.replace(/ /g, "") || (short.includes(" ") && long.startsWith(`${short} `));
}

/** Likely board tokens for a company name: "Acme Robotics, Inc." -> acmerobotics, acme-robotics. */
function tokenGuesses(company: string): string[] {
  const words = company
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/\b(inc|llc|ltd|corp|corporation|co|pbc|plc|gmbh)\b\.?/g, " ")
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (!words.length) return [];
  return [...new Set([words.join(""), words.join("-")])].filter((t) => t.length >= 3);
}

// ---------------- keyword search ----------------

type Page = { jobs: Job[]; more: boolean };

async function usajobs(cfg: NonNullable<Config["sources"]["usajobs"]>, query: string, location: string, page: number): Promise<Page> {
  const key = process.env[cfg.apiKeyEnv];
  const email = process.env[cfg.contactEmailEnv];
  if (!key || !email) throw new Error(`set ${cfg.apiKeyEnv} and ${cfg.contactEmailEnv} to search USAJOBS`);
  const params = new URLSearchParams({ Keyword: query, ResultsPerPage: "50", Page: String(page), DatePosted: "30" });
  if (location) params.set("LocationName", location);
  const data = await fetchJson(`https://data.usajobs.gov/api/search?${params}`, {
    headers: { "User-Agent": email, "Authorization-Key": key },
  });
  const jobs = (data.SearchResult?.SearchResultItems ?? []).map((item: any) => {
    const d = item.MatchedObjectDescriptor;
    const pay = d.PositionRemuneration?.[0];
    // A job open in several towns is only labeled "Multiple Locations", and lists them separately.
    const places = [...new Set((d.PositionLocation ?? []).map((p: any) => p.LocationName).filter(Boolean))];
    const place = /multiple locations/i.test(d.PositionLocationDisplay ?? "") && places.length ? places.join("; ") : (d.PositionLocationDisplay ?? "");
    return job({
      source: "usajobs",
      company: d.OrganizationName,
      title: d.PositionTitle,
      location: place,
      remote: isRemote(d.PositionLocationDisplay) || d.UserArea?.Details?.RemoteIndicator === true,
      url: d.PositionURI,
      applyUrl: d.ApplyURI?.[0] ?? d.PositionURI,
      description: [d.UserArea?.Details?.JobSummary, ...(d.UserArea?.Details?.MajorDuties ?? []), d.QualificationSummary]
        .filter(Boolean)
        .join("\n"),
      postedAt: d.PublicationStartDate,
      salaryMin: pay?.RateIntervalCode === "PA" ? Number(pay.MinimumRange) : undefined,
      salaryMax: pay?.RateIntervalCode === "PA" ? Number(pay.MaximumRange) : undefined,
      // USAJOBS applications go through a login.gov account: prepared, then finished by you.
      autoApplicable: false,
    });
  });
  const pages = Number(data.SearchResult?.UserArea?.NumberOfPages ?? 1);
  return { jobs, more: page < pages };
}

async function adzuna(cfg: NonNullable<Config["sources"]["adzuna"]>, query: string, location: string, page: number): Promise<Page> {
  const id = process.env[cfg.appIdEnv];
  const key = process.env[cfg.appKeyEnv];
  if (!id || !key) throw new Error(`set ${cfg.appIdEnv} and ${cfg.appKeyEnv} to search Adzuna`);
  const params = new URLSearchParams({ app_id: id, app_key: key, results_per_page: "50", what: query, max_days_old: "30", sort_by: "date" });
  if (location) params.set("where", location);
  const data = await fetchJson(`https://api.adzuna.com/v1/api/jobs/${cfg.country}/search/${page}?${params}`);
  const results = data.results ?? [];
  const jobs = results.map((j: any) =>
    job({
      source: "adzuna",
      company: j.company?.display_name ?? "Unknown",
      title: htmlToText(j.title ?? ""),
      location: j.location?.display_name ?? "",
      remote: isRemote(j.location?.display_name, j.title, j.description),
      url: j.redirect_url,
      applyUrl: j.redirect_url,
      html: j.description ?? "", // Adzuna returns a snippet only
      postedAt: j.created,
      salaryMin: j.salary_min,
      salaryMax: j.salary_max,
      autoApplicable: false,
    }),
  );
  return { jobs, more: results.length === 50 && page * 50 < (data.count ?? 0) };
}

async function himalayas(query: string, page: number): Promise<Page> {
  const data = await fetchJson(`https://himalayas.app/jobs/api/search?${new URLSearchParams({ q: query, page: String(page) })}`);
  const jobs = (data.jobs ?? []).map((j: any) => {
    const regions: string[] = j.locationRestrictions ?? [];
    return job({
      source: "himalayas",
      company: j.companyName,
      title: j.title,
      location: regions.length ? `Remote (${regions.join(", ")})` : "Remote",
      remote: true,
      remoteRegions: regions,
      url: j.guid ?? j.applicationLink,
      applyUrl: j.applicationLink ?? j.guid,
      html: j.description ?? j.excerpt ?? "",
      postedAt: j.pubDate ? new Date(j.pubDate * 1000).toISOString() : undefined,
      salaryMin: j.salaryPeriod === "annual" ? j.minSalary ?? undefined : undefined,
      salaryMax: j.salaryPeriod === "annual" ? j.maxSalary ?? undefined : undefined,
      autoApplicable: false,
    });
  });
  return { jobs, more: (data.offset ?? 0) + jobs.length < (data.totalCount ?? 0) };
}

/** One listing, through the site's search: its pages can't be read directly. Null when the search no longer has it. */
async function himalayasPosting(url: string): Promise<Job | null> {
  // With the employer's name, or a common title would be lost among hundreds.
  const [, , company, , title] = new URL(url).pathname.split("/");
  return (await himalayas(`${title} ${company}`.replace(/-\d+(?= )/, "").replaceAll("-", " "), 1)).jobs.find((j) => canonicalUrl(j.url) === canonicalUrl(url)) ?? null;
}

/** Openings read from employers' boards at once. */
const READ_AT_ONCE = 10;

/** What the model reads for one job title. Titles get a third of a run's tokens, so there is always enough left to judge and apply. */
const TOKENS_PER_TITLE = 45;

/** Live sources for one campaign. `root` is the workspace, which holds the day's copy of the job index and the Himalayas sign-in. */
export function liveSources(cfg: Config, camp: { goal: Goal; home: Home; root: string; rank: TitleRank; wantsPerson: (url: string) => boolean; log: (s: string) => void; meter: Meter }): SourceSet {
  const directory = cfg.sources.directory
    ? new Directory({ dir: join(camp.root, "cache"), goal: camp.goal, home: camp.home, maxAgeDays: cfg.matching.maxAgeDays * 2, titles: Math.floor(cfg.quota.maxTokensPerRun / 3 / TOKENS_PER_TITLE), workday: workdayReady(cfg), rank: camp.rank, wantsPerson: camp.wantsPerson, log: camp.log, registry: cfg.sources.registry ? new Registry({ path: join(camp.root, "cache", "boards.json.gz"), minutes: 3, log: camp.log }) : undefined })
    : undefined;
  return {
    async employerPosting(company, title, skip, refused) {
      const hit = await directory?.find(company, title);
      if (!hit) return null;
      if (skip?.(hit[3])) throw new Error("its site is left alone for now");
      return readOpening(hit[3], hit[0], hit[1], hit[2]).then((job) => job ?? null).catch((e) => {
        refused?.(hit[3], e);
        if (tooMany(e)) throw e;
        return null;
      });
    },
    readTitlesAgain: directory && (() => directory.readAgain()),
    openings: directory && (async (limit, pick, skip, refused) => {
      const site = (url: string) => new URL(url).hostname.split(".").slice(-2).join(".");
      const jobs: Job[] = [];
      const unanswered: Opening[] = [];
      const refusing = new Set<string>(); // the rest of a site that doesn't answer waits, and other sites' openings go first
      for (;;) {
        const found = await directory.next(limit, pick, (url) => refusing.has(site(url)) || Boolean(skip?.(url)));
        const before = unanswered.length;
        while (found.length) {
          const read = found.splice(0, READ_AT_ONCE).map(async (o) => {
            if (refusing.has(site(o[3]))) return void unanswered.push(o);
            return readOpening(o[3], o[0], o[1], o[2]).catch((e) => {
              if (/HTTP 4(04|10)/.test(errorMessage(e))) return;
              unanswered.push(o);
              refused?.(o[3], e);
              if (/HTTP 429/.test(errorMessage(e))) refusing.add(site(o[3]));
            });
          });
          jobs.push(...(await Promise.all(read)).filter((j) => j != null));
        }
        if (jobs.length || unanswered.length === before) break;
      }
      await directory.finish(unanswered);
      return jobs;
    }),
    leftOut: async () => (await directory?.leftOut()) ?? { onWorkday: 0, elsewhere: 0 },
    alive: checkLiveness,
    sweep: (ats, token, company, keep, refused) => BOARDS[ats](token, company, keep, refused),
    posting: singlePosting,
    applyLink: himalayasLinks(himalayasToken(camp.root)),
    // Any other site could have an address that looks like one of these systems' own.
    opening: async (url, company, title) => (boardFromUrl(url) || isSinglePostingUrl(url) || isHimalayasUrl(url) || /^https:\/\/apply\.workable\.com\//i.test(url) ? readOpening(url, company, title) : undefined),
    async page(url) {
      const res = await fetch(url, { headers: { "User-Agent": "resumetron-9000", Accept: "text/html" }, signal: AbortSignal.timeout(20_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
      return (await res.text()).slice(0, 2_000_000);
    },
    lookup: cfg.sources.lookup ? createLookup(cfg.sources.lookup, camp.meter) : undefined,
    async search(source, query, location, page) {
      switch (source) {
        case "usajobs":
          return usajobs(cfg.sources.usajobs!, query, location, page);
        case "adzuna":
          return adzuna(cfg.sources.adzuna!, query, location, page);
        case "himalayas":
          return himalayas(query, page);
      }
    },
    async findBoard(company) {
      for (const token of tokenGuesses(company)) {
        // Workday can't be guessed: its datacenter and site names are arbitrary.
        for (const ats of ["greenhouse", "lever", "ashby", "smartrecruiters", "workable", "recruitee"] as const) {
          try {
            if ((await checkBoard(ats, token)) > 0 && sameEmployer((await boardName(ats, token)) ?? "", company)) return { ats, token };
          } catch {} // 404: no such board
        }
      }
      return null;
    },
  };
}

/** Sources that search by place. The others are already limited to places the seeker can work. */
export const searchesByPlace = (source: SearchSource) => source === "usajobs" || source === "adzuna";

/** The keyword sources usable with this config and goal. */
export function searchSources(cfg: Config, remoteOk: boolean): SearchSource[] {
  const out: SearchSource[] = [];
  if (cfg.sources.usajobs) out.push("usajobs");
  if (cfg.sources.adzuna) out.push("adzuna");
  if (remoteOk && cfg.sources.himalayas) out.push("himalayas");
  return out;
}
