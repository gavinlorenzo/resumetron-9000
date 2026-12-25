import { companyKey } from "./ledger.ts";
import { normalize } from "./util.ts";

export const domainOf = (addr: string) => addr.split("@")[1]?.toLowerCase() ?? "";

/** "acme" for acme.com, mail.acme.com and acme.co.uk. */
export const siteName = (host: string): string => {
  const parts = host.toLowerCase().split(".");
  const name = (parts.at(-2)?.length ?? 0) <= 3 && parts.length > 2 && (parts.at(-1)?.length ?? 0) === 2 ? parts.at(-3)! : (parts.at(-2) ?? "");
  return name.replace(/[^a-z0-9]/g, "");
};
/** A name anyone could register to pose as a company: "acmecareers.com" and "acme.xyz" for Acme. Nothing personal goes there without the person. */
export function lookalike(host: string, company: string): boolean {
  const name = siteName(host);
  const joined = companyKey(company).replace(/ /g, "");
  return !/\.(com|org|net|edu|gov|mil|us|io|ai|co|[a-z]{2}\.us|ca|co\.uk|org\.uk|com\.au)$/i.test(host) || (name !== joined && name.startsWith(joined) && !/^(inc|corp|llc|hq|usa?)$/.test(name.slice(joined.length)));
}

const PERSONAL = /^(gmail|googlemail|yahoo|hotmail|outlook|live|msn|aol|icloud|me|proton|protonmail|gmx|comcast|att|verizon)$/;
/** Whether an address belongs to this employer, by the way companies shorten their names: "acmerobotics.com", "acme.io" and "nlc.org". */
/** "first.com" isn't First Student: a common word alone names nobody. */
export const COMMON_WORD = /^(first|american?|national|united|city|state|county|global|general|international|universal|advanced|premier|central|southern|northern|eastern|western|pacific|atlantic|modern|smart|community|public|home|health|family|people|world|best|next|open|direct|professional|university|college|school|bank|care)$/;
/** Whether an address is on a company's domain. `whole`: its first word alone isn't enough, since delta.com isn't Delta Dental. */
export function sentFrom(from: string, company: string, whole = false): boolean {
  const domain = siteName(domainOf(from));
  if (domain.length < 3 || PERSONAL.test(domain)) return false;
  const words = companyKey(company).split(" ").filter(Boolean);
  const joined = words.join("");
  const initials = normalize(company).split(" ").filter((w) => !/^(of|and|the|for|in|a)$/.test(w)).map((w) => w[0]).join("");
  const alone = !COMMON_WORD.test(domain);
  return domain === joined || (domain.length >= 4 && (words.some((_, i) => (i > 0 || (alone && !whole)) && words.slice(0, i + 1).join("") === domain) || (domain.startsWith(joined) && /^(hq|inc|careers?|jobs|corp|group|co|usa?|llc|health|team|labs|app|online)$/.test(domain.slice(joined.length))))) || (words.length >= 3 && domain === initials);
}

/** Whether a page is on the employer's own domain: "acmerobotics.com" for "Acme Robotics, Inc.", but not "acme.com", which could be anyone's. */
export const ownSite = (url: string, company: string): boolean => {
  const host = new URL(url).hostname;
  return sentFrom(`@${host}`, company, true) && !lookalike(host, company);
};
