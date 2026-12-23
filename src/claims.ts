import { z } from "zod";
import { type Llm, completeJson } from "./llm/index.ts";

const Invented = z.object({ invented: z.array(z.object({ id: z.string(), claim: z.string() })) });

/** Finds what a written answer or letter says about the applicant that they never said. Returns text id -> what was made up. */
export async function inventedIn(llm: Llm, texts: Map<string, string>, theirs: string): Promise<Map<string, string>> {
  if (!texts.size) return new Map();
  const { invented } = await completeJson(
    llm,
    {
      purpose: "claims",
      fast: true,
      maxTokens: 6000,
      system:
        "You check what was written in a person's name for an employer. You are given everything the person has said about themselves, and the texts. An interviewer will ask them about any of it. " +
        "List each text that states something about their life or work that they didn't say or plainly mean: an event, duty, skill, tool, number, result, length of time, a favorite or an opinion about their past work, or a detail such as the gender of a customer. " +
        "These are fine: other words for the same thing, leaving things out, saying they want this job or like what this employer does, saying how their experience would help, and what the text says about the employer. " +
        "In \"claim\", quote the words and say in a few words what is made up.",
      messages: [{ role: "user", content: `<said>\n${theirs}\n</said>\n\n<texts>\n${JSON.stringify([...texts].map(([id, text]) => ({ id, text })))}\n</texts>` }],
    },
    Invented,
    `{"invented": [{"id": "<text id>", "claim": "<the words, and what is made up>"}]}`,
  );
  return new Map(invented.map((x) => [x.id, x.claim]));
}
