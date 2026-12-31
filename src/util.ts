import { createHash } from "node:crypto";

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export const shortHash = (s: string) => createHash("sha1").update(s).digest("hex").slice(0, 12);

/** Today where the person is, as YYYY-MM-DD. In UTC it would be tomorrow for much of an American evening. */
export const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

export const collapse = (s: string) => s.replace(/\s+/g, " ").trim();

/** "José" as "Jose". Letters of other scripts stay as they are. */
const plainLetters = (s: string) => (/[^\x00-\x7f]/.test(s) ? s.normalize("NFD").replace(/\p{M}/gu, "") : s);

export const normalize = (s: string) =>
  collapse(plainLetters(s).toLowerCase().replace(/[^\p{L}\p{N}+#]+/gu, " "));

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rsquo: "'", lsquo: "'",
  rdquo: '"', ldquo: '"', mdash: "-", ndash: "-", hellip: "...", bull: "-",
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, code: string) => {
    if (code[0] !== "#") return ENTITIES[code.toLowerCase()] ?? whole;
    const n = code[1]?.toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
    return Number.isFinite(n) ? String.fromCodePoint(n) : whole;
  });
}

export function htmlToText(html: string): string {
  // Greenhouse double-encodes, so entities are decoded before tags are removed.
  return decodeEntities(
    decodeEntities(html)
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
      .replace(/<\/(p|div|li|h[1-6]|ul|ol)>|<br\s*\/?>/gi, "\n")
      .replace(/<li\b[^<>]*>/gi, "- ")
      .replace(/<[^<>]+>/g, " "),
  )
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

export function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export const safeFileName = (s: string) => plainLetters(s).trim().replace(/[^\p{L}\p{N}]+/gu, "_").replace(/^_|_$/g, "");

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, host: string) {
    super(`HTTP ${status} from ${host}`);
    this.status = status;
  }
}

/** Sites that limit how fast one connection may ask, across all their employers. Going past the limit gets it blocked, by Workday for hours. */
const PACE_MS: Record<string, number> = { "myworkdayjobs.com": 1500, "workable.com": 300, "paylocity.com": 1000, "ashbyhq.com": 100 };
const turns = new Map<string, Promise<unknown>>();
const takeTurn = (site: string) => {
  const turn = (turns.get(site) ?? Promise.resolve()).then(() => sleep(PACE_MS[site]));
  turns.set(site, turn);
  return turn;
};
/** Sites that kept refusing: they aren't asked again while this process runs. */
const refusing = new Set<string>();

/** Fetches a page, or throws. A server that asks for a pause (429, 503) gets one, twice, before this gives up on it. */
export async function politeFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const { host, hostname } = new URL(url);
  const site = hostname.split(".").slice(-2).join(".");
  for (let tries = 1; ; tries++) {
    if (PACE_MS[site]) await takeTurn(site);
    if (refusing.has(host)) throw new HttpError(429, host);
    const res = await fetch(url, { ...init, headers: { "User-Agent": "resumetron-9000", ...init.headers }, signal: AbortSignal.timeout(30_000) });
    if (res.ok) return res;
    const asked = Number(res.headers.get("retry-after"));
    if ((res.status !== 429 && res.status !== 503) || tries === 3 || asked > 60) {
      if (res.status === 429) refusing.add(host);
      throw new HttpError(res.status, host);
    }
    await sleep(asked > 0 ? asked * 1000 : tries * 5000);
  }
}

export const fetchJson = async (url: string, init: RequestInit = {}): Promise<any> => (await politeFetch(url, { ...init, headers: { Accept: "application/json", ...init.headers } })).json();

export const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

const TRACKING = /^(utm_\w+|gh_src|source|src|ref|refs|referrer|lever-source|lever-origin|trk|trackingid|fbclid|gclid|mc_cid|mc_eid|_hs\w+|hsa_\w+|iis|iisn|campaign)$/i;

/**
 * One key per posting URL, however it was linked: tracking parameters, "www.", trailing
 * slashes and "/apply" removed. Workday and SmartRecruiters postings key on their requisition id,
 * since the same job is linked under many paths.
 */
export function canonicalUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return raw.trim().toLowerCase();
  }
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  const wd = host.match(/^([\w-]+)\.wd\d+\.myworkdayjobs\.com$/);
  if (wd) {
    const req = u.pathname.match(/_([A-Z]*-?\d[\w-]*)(?:\/|$)/i);
    if (req) return `workday:${wd[1]}:${req[1].toLowerCase()}`;
  }
  // One Greenhouse job is linked from two of its own hosts, an embed address and the employer's site.
  const gh = u.searchParams.get("gh_jid") ?? (host.endsWith("greenhouse.io") ? u.pathname.match(/\/jobs\/(\d+)/)?.[1] ?? u.searchParams.get("token") : null);
  if (gh) return `greenhouse:${gh}`;
  const sr = host === "jobs.smartrecruiters.com" ? u.pathname.match(/\/(\d{6,})/) : null;
  if (sr) return `smartrecruiters:${sr[1]}`;
  for (const k of [...u.searchParams.keys()]) if (TRACKING.test(k)) u.searchParams.delete(k);
  u.searchParams.sort();
  const path = u.pathname.replace(/\/(apply|application|applications)\/?$/i, "").replace(/\/+$/, "");
  const q = u.searchParams.toString();
  return `${host}${path}${q ? `?${q}` : ""}`.toLowerCase();
}

/** "05/01/2021" typed for a "DD/MM/YYYY" box, as "January 5, 2021", which no other box can read the wrong way round. Anything else is left alone. */
export function plainDate(format: string | undefined, value: string): string {
  const day = format && /^\d{1,2}[/.-]\d{1,2}[/.-]\d{4}$/.test(value.trim()) ? inFormat("YYYY-MM-DD", value, format) : undefined;
  return day ? new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", { dateStyle: "long", timeZone: "UTC" }) : value;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** A date written the way a box wants it. `writtenIn` says whether its day or month comes first: "August 5, 2021" is "08/2021" for "MM/YYYY". Undefined when it lacks a part the box asks for. */
export function inFormat(format: string, value: string, writtenIn = format): string | undefined {
  const text = value.trim();
  const parts: Record<string, number> = {};
  const words = text.match(/^(?:(\d{1,2})(?:st|nd|rd|th)? )?([a-z]{3,9})\.? (?:(\d{1,2})(?:st|nd|rd|th)?,? )?(\d{4})$/i);
  const iso = text.match(/^(\d{4})-(\d{1,2})(?:-(\d{1,2}))?$/);
  const numbers = text.match(/^(\d{1,2})[/.-](?:(\d{1,2})[/.-])?(\d{4})$/);
  if (words) Object.assign(parts, { MM: MONTHS.indexOf(words[2].slice(0, 3).toLowerCase()) + 1, DD: Number(words[1] ?? words[3]), YYYY: Number(words[4]) });
  else if (iso) Object.assign(parts, { MM: Number(iso[2]), DD: Number(iso[3]), YYYY: Number(iso[1]) });
  else if (numbers) {
    const [first, second] = [Number(numbers[1]), Number(numbers[2])];
    const dayFirst = numbers[2] !== undefined && (first > 12 || (/DD.*MM/.test(writtenIn) && second <= 12));
    Object.assign(parts, dayFirst ? { DD: first, MM: second } : { MM: first, DD: second }, { YYYY: Number(numbers[3]) });
  }
  // 31 June is a slip of the finger, and 1 July would be a date nobody gave.
  if (parts.DD && parts.DD > new Date(Date.UTC(parts.YYYY, parts.MM, 0)).getUTCDate()) return undefined;
  const fits = (part: string) => parts[part] >= 1 && parts[part] <= { MM: 12, DD: 31, YYYY: 9999 }[part]!;
  const wanted = format.match(/YYYY|MM|DD/g) ?? [];
  return wanted.length && wanted.every(fits) ? format.replace(/YYYY|MM|DD/g, (part) => String(parts[part]).padStart(part.length, "0")) : undefined;
}
