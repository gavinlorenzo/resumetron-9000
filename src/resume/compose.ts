import { type GuardIssue, checkBullet } from "../guard.ts";
import type { Pool, ResumeDoc, Section, TailorPlan } from "../schema.ts";

/**
 * Builds a resume from a tailoring plan. Every dated, titled, or named field is copied
 * from the pool; the plan contributes only selection, order, and checked bullet wording.
 * `claims` names bullets whose new wording says more than the original (see `newClaims`).
 */
export function compose(pool: Pool, plan: TailorPlan, claims: Map<string, string> = new Map()): { doc: ResumeDoc; issues: GuardIssue[] } {
  const issues: GuardIssue[] = [];
  const byKey = new Map(pool.sections.map((s) => [s.key, s]));
  const sections: Section[] = [];

  for (const ps of plan.sections) {
    const src = byKey.get(ps.key);
    if (!src) {
      issues.push({ where: ps.key, problem: "plan names a section the pool lacks; skipped", text: "" });
      continue;
    }
    if (sections.some((s) => s.key === src.key)) continue;

    if (src.type === "experience") {
      const entries = [];
      for (const pe of ps.entries) {
        const entry = src.entries.find((e) => e.id === pe.id);
        if (!entry) continue;
        const roles = [];
        for (const pr of pe.roles ?? entry.roles.map((r) => ({ id: r.id, bullets: r.bullets }))) {
          const role = entry.roles.find((r) => r.id === pr.id);
          if (!role) continue;
          const bullets = [];
          for (const pb of pr.bullets) {
            const original = role.bullets.find((b) => b.id === pb.id);
            if (!original) continue;
            const context = `${entry.org} ${entry.location ?? ""} ${role.title}`;
            const problems = pb.text === original.text ? [] : checkBullet(pb.text, `${original.text} ${original.metric ?? ""}`, context);
            if (!problems.length && pb.text !== original.text && claims.has(original.id)) problems.push(`adds a claim: ${claims.get(original.id)}`);
            if (problems.length) {
              issues.push({ where: original.id, problem: `${problems.join("; ")}; kept original wording`, text: pb.text });
              bullets.push(original);
            } else {
              bullets.push({ ...original, text: pb.text });
            }
          }
          roles.push({ ...role, bullets });
        }
        if (roles.length) entries.push({ ...entry, roles });
      }
      if (entries.length) sections.push({ ...src, entries });
    } else if (src.type === "education") {
      const entries = ps.entries.map((pe) => src.entries.find((e) => e.id === pe.id)).filter((e) => e !== undefined);
      if (entries.length) sections.push({ ...src, entries });
    } else {
      const entries = [];
      for (const pe of ps.entries) {
        const entry = src.entries.find((e) => e.id === pe.id);
        if (!entry) continue;
        const items = pe.items
          ? pe.items.map((id) => entry.items.find((i) => i.id === id)).filter((i) => i !== undefined)
          : entry.items;
        if (items.length) entries.push({ ...entry, items });
      }
      if (entries.length) sections.push({ ...src, entries });
    }
  }

  // Education is never dropped, only moved.
  for (const s of pool.sections) {
    if (s.type === "education" && !sections.some((x) => x.key === s.key)) sections.push(s);
  }
  return { doc: { contact: pool.contact, sections }, issues };
}

/**
 * Adds one pool unit (bullet, role, entry, inline item, or section) to the document,
 * bringing along whatever headers it sits under. Added text is always the pool's own wording.
 * Returns false when the ID is unknown or already shown.
 */
export function addUnit(doc: ResumeDoc, pool: Pool, id: string): boolean {
  const sectionFor = (ps: Section): Section => {
    let s = doc.sections.find((x) => x.key === ps.key);
    if (!s) {
      s = { ...structuredClone(ps), entries: [] } as Section;
      doc.sections.push(s);
    }
    return s;
  };
  for (const ps of pool.sections) {
    if (ps.key === id) {
      if (doc.sections.some((x) => x.key === id)) return false;
      doc.sections.push(structuredClone(ps));
      return true;
    }
    for (const pe of ps.entries as any[]) {
      const has = (list: any[], x: any) => list.some((y) => y.id === x.id);
      const entryIn = (s: Section, emptyKey: "roles" | "items" | null) => {
        let e = (s.entries as any[]).find((x) => x.id === pe.id);
        if (!e) {
          e = emptyKey ? { ...structuredClone(pe), [emptyKey]: [] } : structuredClone(pe);
          (s.entries as any[]).push(e);
        }
        return e;
      };
      if (pe.id === id) {
        const s = sectionFor(ps);
        if (has(s.entries, pe)) return false;
        (s.entries as any[]).push(structuredClone(pe));
        return true;
      }
      if (ps.type === "experience") {
        for (const pr of pe.roles) {
          if (pr.id === id) {
            const e = entryIn(sectionFor(ps), "roles");
            if (has(e.roles, pr)) return false;
            e.roles.push(structuredClone(pr));
            return true;
          }
          const pb = pr.bullets.find((b: any) => b.id === id);
          if (pb) {
            const e = entryIn(sectionFor(ps), "roles");
            let r = e.roles.find((x: any) => x.id === pr.id);
            if (!r) {
              r = { ...structuredClone(pr), bullets: [] };
              e.roles.push(r);
            }
            if (has(r.bullets, pb)) return false;
            r.bullets.push(structuredClone(pb));
            return true;
          }
        }
      }
      if (ps.type === "inline") {
        const pi = pe.items.find((i: any) => i.id === id);
        if (pi) {
          const e = entryIn(sectionFor(ps), "items");
          if (has(e.items, pi)) return false;
          e.items.push(structuredClone(pi));
          return true;
        }
      }
    }
  }
  return false;
}

/** When a job ended, in months, from "June 2022 - Aug 2024" or "2023 - Present"; undefined when it can't be read. */
function endOf(dates: string): number | undefined {
  if (/present|current|now|ongoing/i.test(dates)) return Infinity;
  const end = [...dates.matchAll(/(?:\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+|\b(\d{1,2})\/)?\b((?:19|20)\d{2})\b/gi)].pop();
  if (!end) return undefined;
  const month = end[1] ? "janfebmaraprmayjunjulaugsepoctnovdec".indexOf(end[1].toLowerCase()) / 3 + 1 : Number(end[2] ?? 12);
  return Number(end[3]) * 12 + month;
}

/** Jobs in each section newest first, as readers expect. A section with a date it can't read keeps its order. */
export function newestFirst(doc: ResumeDoc): ResumeDoc {
  const sorted = <T>(list: T[], dates: (x: T) => string[]): T[] => {
    const ends = new Map(list.map((x) => [x, dates(x).map(endOf)]));
    if ([...ends.values()].some((e) => !e.length || e.includes(undefined))) return list;
    const last = (x: T) => Math.max(...(ends.get(x) as number[]));
    return [...list].sort((a, b) => (last(a) === last(b) ? 0 : last(b) - last(a)));
  };
  return {
    ...doc,
    sections: doc.sections.map((s) =>
      s.type === "experience" ? { ...s, entries: sorted(s.entries.map((e) => ({ ...e, roles: sorted(e.roles, (r) => [r.dates]) })), (e) => e.roles.map((r) => r.dates)) } : s,
    ),
  };
}

/** The plan that reproduces the pool exactly, in pool order. */
export function identityPlan(pool: Pool): TailorPlan {
  return {
    rationale: "full pool",
    reserve: [],
    sections: pool.sections.map((s) => ({
      key: s.key,
      entries:
        s.type === "experience"
          ? s.entries.map((e) => ({ id: e.id, roles: e.roles.map((r) => ({ id: r.id, bullets: r.bullets.map((b) => ({ id: b.id, text: b.text })) })) }))
          : s.type === "inline"
            ? s.entries.map((e) => ({ id: e.id, items: e.items.map((i) => i.id) }))
            : s.entries.map((e) => ({ id: e.id })),
    })),
  };
}

/**
 * Removes the least important remaining unit so the page can fit: the plan lists things
 * most-relevant first, so trimming works from the end. Returns false when nothing is left to cut.
 */
export function trimOnce(doc: ResumeDoc): boolean {
  for (let si = doc.sections.length - 1; si >= 0; si--) {
    const s = doc.sections[si];
    if (s.type === "education") continue;
    if (s.type === "experience") {
      const entry = s.entries[s.entries.length - 1];
      const role = entry.roles[entry.roles.length - 1];
      if (role.bullets.length > 1) role.bullets.pop();
      else if (entry.roles.length > 1) entry.roles.pop();
      else if (s.entries.length > 1) s.entries.pop();
      else doc.sections.splice(si, 1);
      return true;
    }
    const entry = s.entries[s.entries.length - 1];
    if (entry.items.length > 1) entry.items.pop();
    else if (s.entries.length > 1) s.entries.pop();
    else doc.sections.splice(si, 1);
    return true;
  }
  return false;
}

export function docToText(doc: ResumeDoc): string {
  const lines: string[] = [doc.contact.name];
  for (const s of doc.sections) {
    lines.push("", s.heading.toUpperCase());
    if (s.type === "experience") {
      for (const e of s.entries) {
        lines.push(`${e.org}${e.location ? ` | ${e.location}` : ""}`);
        for (const r of e.roles) {
          lines.push(`${r.title} | ${r.dates}${r.meta ? ` | ${r.meta}` : ""}`);
          for (const b of r.bullets) lines.push(`- ${b.text}`);
        }
      }
    } else if (s.type === "education") {
      for (const e of s.entries) lines.push(`${e.degree}, ${e.date}`, `${e.school}${e.location ? `, ${e.location}` : ""}`, ...e.left, ...e.right);
    } else {
      for (const e of s.entries) lines.push(`${e.label ? `${e.label}: ` : ""}${e.items.map((i) => (i.note ? `${i.text} (${i.note})` : i.text)).join(", ")}`);
    }
  }
  return lines.join("\n");
}

/** Pool as compact JSON with IDs, for prompts. */
export const poolForPrompt = (pool: Pool) => JSON.stringify({ sections: pool.sections, facts: pool.facts });
