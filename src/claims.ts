import { z } from "zod";
import { type Llm, completeJson } from "./llm/index.ts";

const Invented = z.object({ invented: z.array(z.object({ id: z.string(), sentence: z.string(), claim: z.string() })) });

export interface Claim {
  /** The sentence it is in, as written. */
  sentence: string;
  claim: string;
}

/** Finds what a written answer or letter says about the applicant that they never said. Returns text id -> what was made up in it. */
export async function inventedIn(llm: Llm, texts: Map<string, string>, theirs: string): Promise<Map<string, Claim[]>> {
  if (!texts.size) return new Map();
  const { invented } = await completeJson(
    llm,
    {
      purpose: "claims",
      fast: true,
      maxTokens: 6000,
      system:
        "You check what was written in a person's name for an employer. You are given everything the person has said about themselves, and the texts. An interviewer will ask them about any of it. " +
        "List each text that states something about their life or work that they didn't say or plainly mean: an event, duty, skill, tool, number, result, length of time, a favorite, a belief or value, a personal reason, or an opinion about their past work, how they went about a task (\"I compared them side by side\", \"I checked each one by hand\"), or a detail such as the gender of a customer. " +
        "These are fine: other words for the same thing, leaving things out, saying plainly that they want this job, saying how their experience would help, and what the text says about the employer. " +
        "Why they want it is a fact about them: \"what draws me most\", \"it appeals to me because\" or \"I have always cared about\" is made up unless they said so themselves. " +
        "The exception is interest that rests on their record: saying the work interests them because it uses, builds on or leads toward something they said they did, studied or are aiming for is fine, as long as that part is true. " +
        "Give one entry for each such sentence. In \"sentence\", copy the whole sentence exactly. In \"claim\", quote the words and say in a few words what is made up.",
      stable: `<said>\n${theirs}\n</said>`,
      messages: [{ role: "user", content: `<texts>\n${JSON.stringify([...texts].map(([id, text]) => ({ id, text })))}\n</texts>` }],
    },
    Invented,
    `{"invented": [{"id": "<text id>", "sentence": "<copied exactly>", "claim": "<the words, and what is made up>"}]}`,
  );
  const found = new Map<string, Claim[]>();
  for (const { id, ...c } of invented) found.set(id, [...(found.get(id) ?? []), c]);
  return found;
}

export const claimList = (claims: Claim[]) => claims.map((c) => c.claim).join("; ");
