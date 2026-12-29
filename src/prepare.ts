import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./config.ts";
import type { Ctx } from "./context.ts";
import { type Packet, packetDir, resumePathIn } from "./packets.ts";
import { readAsks } from "./instructions.ts";
import { withAnswers } from "./forms/judge.ts";
import { compose, docToText } from "./resume/compose.ts";
import { checkReadability, keywordCoverage, pdfText } from "./resume/verify.ts";
import { type Job, type Pool, type ResumeDoc, type Standard, TailorPlan, bullets } from "./schema.ts";
import { newClaims, tailorPlan, templateCoverLetter, writeCoverLetter } from "./tailor.ts";
import { safeFileName, shortHash } from "./util.ts";

// Writes the documents for one application into its folder.

/** The settings that change how the documents come out, as one key. */
export const lookOf = (cfg: Pick<Config, "mode" | "resume" | "coverLetter">) => shortHash(JSON.stringify([cfg.mode, cfg.resume, cfg.coverLetter]));

/** Builds the resume, cover letter, and notes for one job in its own folder. */
export async function preparePacket(ctx: Ctx, job: Job, mode: Config["mode"], standard?: Standard): Promise<Packet> {
  const { pool, cfg } = ctx;
  const dir = packetDir(ctx.ws.applications, job);
  mkdirSync(dir, { recursive: true });

  const asks = await readAsks(ctx.llm, job);
  const plan = standard ? standard.plan : await tailorPlan(ctx.llm, pool, ctx.goal, job);
  const { doc, issues } = compose(pool, plan, standard ? undefined : await newClaims(ctx.llm, pool, plan));
  const resumePath = resumePathIn(dir, pool.contact.name);
  const rendered = await ctx.browser.renderResume(
    doc,
    resumePath,
    cfg.resume.maxPages,
    cfg.resume.fill ? { pool, reserve: plan.reserve } : undefined,
  );
  const resumeText = docToText(rendered.doc);
  if (rendered.fillRatio < 0.75) {
    ctx.log(`  note: the page is only ${Math.round(rendered.fillRatio * 100)}% full; your pool may be thin for this kind of role`);
  }
  // Read the PDF back the way an ATS does, and see which of the posting's terms made it in.
  const readability = checkReadability(await pdfText(resumePath).catch(() => ""), rendered.doc);
  if (!readability.ok) ctx.log(`  resume parsing: ${readability.problems.join("; ")}`);
  const coverage = keywordCoverage(resumeText, docToText(pool), job, ctx.goal.keywords);
  const provenance = bulletProvenance(rendered.doc, pool, issues.map((i) => i.where));

  writeFileSync(join(dir, "job.md"), `# ${job.title}\n\n${job.company} | ${job.location}\n\n${job.url}\n\nApply: ${job.applyUrl}\n\n${job.description}\n`);
  writeFileSync(
    join(dir, "packet.json"),
    JSON.stringify(
      {
        job: { id: job.id, company: job.company, title: job.title, url: job.url, applyUrl: job.applyUrl },
        asks,
        mode,
        look: lookOf(cfg),
        standard: standard?.name,
        plan,
        guard: { revertedBullets: issues, removedCoverSentences: [] },
        provenance,
        readability,
        keywords: coverage,
        postingFlags: job.flags,
        render: {
          fontPt: rendered.fontPt,
          fillRatio: Math.round(rendered.fillRatio * 100) / 100,
          reserveAdded: rendered.added,
          trimmedUnits: rendered.trimmed,
        },
      },
      null,
      2,
    ),
  );
  if (issues.length) ctx.log(`  guard: reverted ${issues.length} bullet rewrite(s)`);
  const packet: Packet = { dir, resumePath, resumeText, asks };
  // Letters are written only for employers who ask; a form that requires one gets it when the form is read.
  return asks.letter && !asks.noAi ? addCoverLetter(ctx, job, packet, mode) : packet;
}

/** Writes the cover letter into a packet and records its checks in packet.json. */
export async function addCoverLetter(ctx: Ctx, job: Job, packet: Packet, mode: Config["mode"]): Promise<Packet> {
  const { pool, cfg } = ctx;
  let removed: string[] = [];
  let coverCheck: { hooks: string[]; problems: string[]; unanswered?: string } | undefined;
  const coverMode = mode === "efficiency" ? cfg.coverLetter.efficiency : cfg.coverLetter.tailored;
  let paragraphs: string[] | undefined;
  if (coverMode === "generated") {
    const letter = await writeCoverLetter(ctx.llm, withAnswers(pool, ctx.bank), ctx.goal, job, packet.resumeText, { review: cfg.coverLetter.review });
    paragraphs = letter.paragraphs;
    removed = letter.removed;
    coverCheck = { hooks: letter.hooks, problems: letter.problems, unanswered: letter.unanswered };
    // A doubtful sentence is cut. Too little left, or one that couldn't be found, and your own template goes instead.
    const unsound = letter.invented.length > 0 || letter.paragraphs.join(" ").split(/\s+/).length < 60 || !/^(dear|hello|hi|to|greetings|good (morning|afternoon))\b/i.test(letter.paragraphs[0]);
    if (unsound) paragraphs = undefined;
    if (letter.problems.length) ctx.log(`  cover letter ${unsound ? "replaced with your template" : "checked, and anything untrue was cut"}: ${letter.problems.join("; ")}`);
  }
  if (coverMode !== "off" && !paragraphs && existsSync(ctx.ws.coverTemplate)) {
    paragraphs = templateCoverLetter(readFileSync(ctx.ws.coverTemplate, "utf8"), job, pool);
  }
  if (!paragraphs) return packet;
  const coverPath = join(packet.dir, `${safeFileName(pool.contact.name)}_Cover_Letter.pdf`);
  await ctx.browser.renderCover(pool.contact, paragraphs, coverPath);
  const meta = join(packet.dir, "packet.json");
  if (existsSync(meta)) {
    const data = JSON.parse(readFileSync(meta, "utf8"));
    data.guard = { ...data.guard, removedCoverSentences: removed };
    data.cover = coverCheck;
    writeFileSync(meta, JSON.stringify(data, null, 2));
  }
  if (removed.length) ctx.log(`  guard: removed ${removed.length} cover sentence(s)`);
  return { ...packet, coverPath, unanswered: coverCheck?.unanswered, coverText: `${paragraphs.join("\n\n")}\n\nSincerely,\n${pool.contact.name}` };
}

/**
 * Where each bullet's wording came from: "yours" (your pool's exact text), "reworded" (changed by
 * the tailor and passed every guard check), or "reverted" (the tailor's change failed a check,
 * so your wording was used).
 */
function bulletProvenance(doc: ResumeDoc, pool: Pool, reverted: string[]): { id: string; label: "yours" | "reworded" | "reverted"; text: string }[] {
  const original = new Map([...bullets(pool)].map(({ bullet: b }) => [b.id, b.text]));
  return [...bullets(doc)].map(({ bullet: b }) => ({
    id: b.id,
    label: reverted.includes(b.id) ? "reverted" : b.text === original.get(b.id) ? "yours" : "reworded",
    text: b.text,
  }));
}

/** Tailors a plan for a role family instead of a single posting, for efficiency mode. */
export async function buildStandardPlan(ctx: Ctx, targets: string[], keywords: string[]): Promise<TailorPlan> {
  const description = `A representative posting for: ${targets.join("; ")}.\nKey requirements: ${keywords.join(", ") || "as typical for these roles"}.\n${ctx.goal.summary}`;
  return TailorPlan.parse(await tailorPlan(ctx.llm, ctx.pool, ctx.goal, { title: targets[0], description }));
}
