import type { Goal, Job } from "./schema.ts";
import { normalize } from "./util.ts";

// Where a job can be done from, read from its location line. A remote job is often open only to
// some countries or states, and saying so costs nothing here, where a model call would.

export const STATES: Record<string, string> = {
  AL: "Alabama", AK: "Alaska", AZ: "Arizona", AR: "Arkansas", CA: "California", CO: "Colorado", CT: "Connecticut", DE: "Delaware",
  DC: "District of Columbia", FL: "Florida", GA: "Georgia", HI: "Hawaii", ID: "Idaho", IL: "Illinois", IN: "Indiana", IA: "Iowa",
  KS: "Kansas", KY: "Kentucky", LA: "Louisiana", ME: "Maine", MD: "Maryland", MA: "Massachusetts", MI: "Michigan", MN: "Minnesota",
  MS: "Mississippi", MO: "Missouri", MT: "Montana", NE: "Nebraska", NV: "Nevada", NH: "New Hampshire", NJ: "New Jersey",
  NM: "New Mexico", NY: "New York", NC: "North Carolina", ND: "North Dakota", OH: "Ohio", OK: "Oklahoma", OR: "Oregon",
  PA: "Pennsylvania", RI: "Rhode Island", SC: "South Carolina", SD: "South Dakota", TN: "Tennessee", TX: "Texas", UT: "Utah",
  VT: "Vermont", VA: "Virginia", WA: "Washington", WV: "West Virginia", WI: "Wisconsin", WY: "Wyoming", PR: "Puerto Rico",
};
/** US state codes as dropdowns spell them: "GA" -> "Georgia". */
export const fullState = (s?: string) => (s ? (STATES[s.trim().toUpperCase()] ?? s) : undefined);

const ABROAD =
  /\b(?<!\bnew )(ghana|uganda|rwanda|ethiopia|tanzania|zimbabwe|zambia|cameroon|senegal|tunisia|algeria|kazakhstan|armenia|azerbaijan|uzbekistan|belarus|moldova|albania|macedonia|bosnia|slovakia|slovenia|iceland|luxembourg|cyprus|kuwait|bahrain|iraq|cambodia|myanmar|guatemala|honduras|el salvador|nicaragua|ecuador|bolivia|paraguay|uruguay|venezuela|dominican republic|canada|mexico|brazil|argentina|colombia|chile|peru|costa rica|latam|latin america|united kingdom|uk|england|scotland|ireland|france|germany|spain|portugal|italy|netherlands|belgium|switzerland|austria|sweden|norway|denmark|finland|poland|romania|ukraine|greece|turkey|czech(ia| republic)|hungary|bulgaria|serbia|croatia|estonia|latvia|lithuania|israel|egypt|nigeria|kenya|south africa|morocco|uae|united arab emirates|dubai|saudi arabia|qatar|india|pakistan|bangladesh|sri lanka|nepal|china|hong kong|taiwan|japan|korea|singapore|malaysia|indonesia|thailand|vietnam|philippines|australia|new zealand|europe|eu|emea|apac|asia|africa|ontario|quebec|british columbia|alberta|toronto|vancouver|london|berlin|paris|bangalore|bengaluru|hyderabad|mumbai|pune|chennai|manila|sydney|melbourne)\b/i;
/** Country codes that are not also US states, in capitals: "-REMOTE, AU-". */
const ABROAD_CODE = /(?:^|[\s,(/-])(AU|NZ|GB|IE|SG|PH|MY|JP|KR|MX|BR|FR|ES|NL|PL|PT|SE|DK|FI|CH|ZA|NG|KE|PK|AE)(?=$|[\s,)/;-])/;
const abroadIn = (text: string) => text.match(ABROAD)?.[0] ?? text.match(ABROAD_CODE)?.[1];
const HERE = /\b(united states|usa|us|u\.s\.?(a\.?)?|america|americas|north america|nationwide|anywhere|worldwide|global(ly)?)\b/i;
const isUs = (country?: string) => /^(united states( of america)?|usa|us|u\.?s\.?a?\.?|america)$/i.test(country?.trim() || "United States");

/** "Washington, IL" and "Delaware, OH" are towns. The state they are in, or undefined. */
const townNamedForAState = (text: string): string | undefined => {
  const [, town, code] = text.trim().match(/^([A-Za-z ]+),\s*([A-Z]{2})$/) ?? [];
  return town && STATES[code] && STATES[code] !== town && Object.values(STATES).includes(town) ? STATES[code] : undefined;
};

/** US states named in a location: full names anywhere, codes only in capitals ("Atlanta, GA", "Remote - TX"). */
export function statesIn(text: string): string[] {
  const town = townNamedForAState(text);
  if (town) return [town];
  const out = new Set<string>();
  let rest = text;
  // Longest names first, so "West Virginia" isn't also read as "Virginia".
  for (const name of Object.values(STATES).sort((a, b) => b.length - a.length)) {
    const re = new RegExp(`\\b${name}\\b`, "gi");
    if (re.test(rest)) {
      out.add(name);
      rest = rest.replace(re, " ");
    }
  }
  for (const m of rest.matchAll(/(?:^|[\s,(/-])([A-Z]{2})(?=$|[\s,)/;-])/g)) if (STATES[m[1]]) out.add(STATES[m[1]]);
  return [...out];
}

/** Whether a location names states and nothing smaller: "Remote - Texas, Ohio", but not "Remote (Austin, TX)". */
function onlyStates(text: string): boolean {
  if (townNamedForAState(text)) return false;
  let rest = ` ${text} `;
  for (const [code, name] of Object.entries(STATES)) rest = rest.replace(new RegExp(`\\b${name}\\b`, "gi"), " ").replace(new RegExp(`\\b${code}\\b`, "g"), " ");
  return !normalize(rest).split(" ").some((w) => w && !/^(remote|remotely|us|usa|u|s|united|states|of|america|only|or|and|in|home|based|office|virtual|work|from|residents?|the)$/.test(w));
}

/** Ways people write a place that job postings don't: "Greater Springfield, IL", "within 30 miles of Peoria", "NYC". */
function plainPlace(l: string): string {
  const t = l.trim().replace(/\s*\([^)]*\)$/, "").replace(/\s+\d{5}(-\d{4})?$/, "").replace(/^(the )?(greater|metro|downtown|suburban|near|around|anywhere in|all of|state of|within .{1,20} of|commutable to|(north|south|east|west|central)(ern)?(?= (illinois|georgia|texas|ohio|florida|california|new york|pennsylvania|michigan|indiana|iowa)\b))\s+/i, "")
    .replace(/\s+(metro(politan)?( area)?|area|region|(and )?(the )?suburbs)(?=,|$)/i, "").replace(/^(nyc|new york city)(,.*)?$/i, "New York, NY").replace(/\bsaint\b/gi, "St").replace(/\bft\.?\s/gi, "Fort ");
  const named = Object.values(STATES).find((s) => new RegExp(`^[^,]+\\s${s}$`, "i").test(t));
  if (named && !/^new york city$/i.test(t)) return `${t.slice(0, -named.length).trim()}, ${named}`;
  // "springfield il", but not "Work in" or "Made in".
  return t.replace(/^([^,]+[^,\s])\s+([a-z]{2})$/i, (all, city, code) => (STATES[code.toUpperCase()] && (code === code.toUpperCase() || !/^(in|or|me|hi|ok|oh)$/.test(code)) ? `${city}, ${code.toUpperCase()}` : all));
}

/** A county or a region: postings name a town instead, so it would match next to nothing. */
export const tooVague = (l: string) => /^\d{5}$/.test(l.trim()) || (/\b(county|parish|bay area|tri-?state|valley|midwest|northeast|southeast|southwest|northwest|new england|\w+land area|chicagoland|dfw|socal|norcal|suburbs)\b/i.test(l) && !/^(sun|castro|apple|simi|moreno|spring|golden|west) valley\b/i.test(l));

const DC = /\bwashington,? d\.?\s?c\b|\bdistrict of columbia\b|^d\.?c\.?$/i;

/** A location that is a whole state, by its name or code. */
export const wholeState = (l: string) => statesIn(l).length > 0 && onlyStates(l) && !DC.test(l) && !/^new york, /i.test(l);

/** "Cicero and Berwyn, IL" is two towns, and the state holds for both. */
const townsIn = (written: string): string[] => {
  const parts = written.split(/\s+(?:or|and)\s+|\s*[/&]\s*/i).filter((t) => !/^(the )?(suburbs|surrounding|nearby)\b/i.test(t));
  const state = parts.at(-1)?.match(/,\s*[^,]+$/)?.[0] ?? "";
  return parts.map((t) => (state && !t.includes(",") && !statesIn(t).length ? t + state : t));
};

type Place = Pick<Goal, "locations" | "remoteOk" | "remoteOnly">;
export interface Home {
  country?: string;
  state?: string;
}

/** Cities that need no state, so "Chicago, New York" is two cities and not a Chicago in New York State. */
const KNOWN_CITY = /\b(chicago|boston|san francisco|los angeles|seattle|denver|dallas|houston|austin|atlanta|miami|philadelphia|phoenix|detroit|minneapolis|nashville|charlotte|san diego|washington,? d\.?c\.?)\b/i;
/** "New York, NY (Remote)" names the city, where the job is run from, and not the state someone has to live in. */
const CITY_LIKE_ITS_STATE = /\bnew york( city)?,? (ny|new york)\b/i;
/** The places in a line that names several: "Boston; Chicago; New York". */
const placesIn = (loc: string) => (KNOWN_CITY.test(loc) && /,\s*new york\b(?!,? (ny|city))/i.test(loc) ? loc.split(/\s*[;|,]\s*|\s+\/\s+/) : oneByOne(loc)).filter(Boolean);
/** "Chicago/New York", "Dallas/Fort Worth, TX": a state at the end holds for the cities before it. */
function oneByOne(loc: string): string[] {
  return loc.split(/\s*[;|]\s*/).flatMap((part) => {
    const cities = part.split(/\s*\/\s*|\s+or\s+/);
    const state = part.match(/,\s*([A-Z]{2})$/)?.[1];
    return cities.map((c) => (state && !statesIn(c).length ? `${c}, ${state}` : c));
  });
}

/** Why this job can't be done from where the seeker is or wants to be, or null. */
export function placeProblem(job: Pick<Job, "location" | "title" | "remote" | "remoteRegions">, goal: Place, home: Home): string | null {
  const us = isUs(home.country);
  const loc = job.location.replace(/\bNYC\b/g, "New York, NY");
  if (job.remote && goal.remoteOk) {
    if (job.remoteRegions?.length && home.country) {
      const c = normalize(home.country);
      const has = (hay: string, needle: string) => ` ${hay} `.includes(` ${needle} `); // whole words only
      const ok = job.remoteRegions.some((r) => has(normalize(r), c) || has(c, normalize(r)) || (us && HERE.test(r)));
      if (!ok) return `remote only from ${job.remoteRegions.slice(0, 4).join(", ")}`;
    }
    if (!us) return null;
    // "Customer Success Associate - India", "Help Desk Technician - Arizona or Texas"
    const said = job.title.match(/(?:\s[-–—|]|\(|,)\s*([^-–—|(]+)$/)?.[1] ?? "";
    if (abroadIn(said) && !HERE.test(said)) return `remote only from ${abroadIn(said)}`;
    const only = statesIn(said);
    if (only.length && onlyStates(said) && home.state && !only.includes(fullState(home.state)!)) return `remote only from ${only.join(", ")}`;
    // Large employers list one remote job per state: "Work at Home Agent (NM)".
    const inTitle = job.title.match(/\(?\b([A-Z]{2})\)\s*$/)?.[1];
    const states = inTitle && STATES[inTitle] ? [STATES[inTitle]] : statesIn(loc);
    const mine = fullState(home.state);
    const either = /\bor (fully )?remote\b/i.test(loc); // "Washington, DC or Remote"
    if (mine && states.length && !either && !states.includes(mine) && (inTitle || (onlyStates(loc) && !DC.test(loc) && !CITY_LIKE_ITS_STATE.test(loc)))) return `remote only from ${states.slice(0, 4).join(", ")}`;
    const abroad = abroadIn(loc);
    if (abroad && !states.length && !HERE.test(loc)) return `remote only from ${abroad}`;
    return null;
  }
  // A posting that names only the country is usually open to people anywhere in it. The judge reads which it is.
  if (goal.remoteOk && home.country && (normalize(loc) === normalize(home.country) || (us && /^(the )?(united states( of america)?|u\.?s\.?(a\.?)?)$/i.test(loc.trim())))) return null;
  if (goal.remoteOnly) return "not remote";
  if (!goal.locations.length) return null;
  const several = placesIn(loc);
  if (several.length > 1) return several.some((one) => !placeProblem({ ...job, location: one }, goal, home)) ? null : `location "${loc}" not in your list`;
  // "Buffalo, New York" is in the state, not the city, and "Seattle, Washington" is not in DC.
  const text = normalize(loc.replace(new RegExp(`,\\s*(${Object.values(STATES).join("|")})\\b`, "gi"), ",").replace(/\bsaint\b/gi, "St").replace(/\bft\.?\s/gi, "Fort "));
  const states = statesIn(loc);
  const abroad = us && !states.length && !HERE.test(loc) ? abroadIn(loc) : undefined;
  const near = goal.locations.flatMap(townsIn).some((written) => {
    const l = plainPlace(written);
    if (DC.test(l)) return DC.test(loc);
    if (us && HERE.test(l) && !statesIn(l).length) return !abroad; // "United States": anywhere in it
    // "Athens, Greece" is not the Athens in Georgia.
    if (abroad && (statesIn(l).length || !abroadIn(l))) return false;
    // A town given without a state is in the seeker's own.
    const named = statesIn(l);
    const wanted = named.length || !us || !home.state ? named : [fullState(home.state)!];
    // "Cleveland, GA" is the Cleveland in Georgia; a goal that is only a state takes all of it.
    // A posting that names no state ("Columbus Metropolitan Area") is taken to be in the seeker's own.
    const here = states.length || !us || !home.state ? states : [fullState(home.state)!];
    if (wanted.length && (named.length || states.length) && !here.includes(wanted[0])) return false;
    // "Raleigh-Durham" is two cities, and Winston-Salem is one.
    const city = l.replace(/,.*$/, "");
    const cities = [city, ...city.split(/\s*[-–]\s*/).filter((c) => c.length > 3), ...(/^new york( city)?$/i.test(city.trim()) ? ["Manhattan", "Brooklyn", "Queens", "Bronx"] : [])].map(normalize);
    return wholeState(l) ? states.includes(named[0]) : cities.some((c) => ` ${text} `.includes(` ${c} `));
  });
  return near ? null : `location "${loc}" not in your list`;
}
