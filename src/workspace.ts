import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import YAML from "yaml";
import { z } from "zod";
import { Config } from "./config.ts";
import { jobName } from "./latest.ts";
import { AnswerBank, GoalFile, Pool, Standard, StoryBank } from "./schema.ts";

export interface Workspace {
  root: string;
  config: string;
  pool: string;
  goal: string;
  answers: string;
  coverTemplate: string;
  standards: string;
  applications: string;
  ledger: string;
  stories: string;
}

export function workspaceAt(home?: string): Workspace {
  const root = resolve(home ?? process.env.RESUMETRON_HOME ?? join(homedir(), ".resumetron"));
  return {
    root,
    config: join(root, "config.yaml"),
    pool: join(root, "pool.yaml"),
    goal: join(root, "goal.yaml"),
    answers: join(root, "answers.yaml"),
    coverTemplate: join(root, "cover-template.md"),
    standards: join(root, "standards"),
    applications: join(root, "applications"),
    ledger: join(root, "ledger.db"),
    stories: join(root, "stories.yaml"),
  };
}

/** Settings in the file that nothing reads. A misspelled "enabled" would leave on what the person meant to turn off. */
function unknownKeys(written: unknown, read: unknown, at = ""): string[] {
  if (Array.isArray(written)) return Array.isArray(read) ? written.flatMap((w, i) => unknownKeys(w, read[i], `${at}[${i + 1}]`)) : [];
  if (!written || !read || typeof written !== "object" || typeof read !== "object") return [];
  return Object.entries(written).flatMap(([k, v]) => {
    const path = at ? `${at}.${k}` : k;
    return k in read ? unknownKeys(v, (read as Record<string, unknown>)[k], path) : [path];
  });
}

/** Every name a file may use, at any depth. */
const namesIn = (schema: z.ZodType): Set<string> => {
  const names = new Set<string>();
  const walk = (v: unknown): void => {
    if (!v || typeof v !== "object") return;
    if ("properties" in v && v.properties && typeof v.properties === "object") for (const name of Object.keys(v.properties)) names.add(name);
    for (const x of Object.values(v)) walk(x);
  };
  walk(z.toJSONSchema(schema, { unrepresentable: "any" }));
  return names;
};
/**
 * A setting left blank ("keywords:") counts as one that isn't there. Any other blank name is the end of an answer
 * with a comma and no quotes ("{ answer: No, not until 2028 }"), and it stays, so the file is refused.
 */
const withoutBlanks = (v: unknown, names: Set<string>): unknown =>
  Array.isArray(v)
    ? v.map((x) => withoutBlanks(x, names))
    : v && typeof v === "object"
      ? Object.fromEntries(Object.entries(v).flatMap(([k, x]) => (x === null && names.has(k) ? [] : [[k, withoutBlanks(x, names)]])))
      : v;

function readYaml<S extends z.ZodType>(path: string, schema: S, hint: string): z.output<S> {
  if (!existsSync(path)) throw new Error(`${path} does not exist. ${hint}`);
  const refuse = (why: string) => new Error(`${path} has a mistake: ${why}`);
  let written: unknown;
  try {
    written = withoutBlanks(YAML.parse(readFileSync(path, "utf8")) ?? {}, namesIn(schema));
  } catch (e) {
    throw refuse(e instanceof Error ? e.message : String(e));
  }
  const read = schema.safeParse(written);
  if (!read.success) throw refuse(read.error.issues.map((i) => `${i.path.join(".") || "the file"}: ${i.message}`).join("; "));
  const unknown = unknownKeys(written, read.data);
  if (unknown.length) throw refuse(`there is no setting called ${unknown.map((k) => `"${k}"`).join(", ")}. Check the spelling, or remove it. Text with a comma in it needs quotes: answer: "No, not until 2028"`);
  return read.data;
}

export function writeYaml(path: string, value: unknown): void {
  writeFileSync(path, YAML.stringify(value, { lineWidth: 0 }));
}

/** YAML reads "yes" and "no" as words, and people write them for true and false. */
const yesNo = (v: unknown): unknown =>
  v === "yes" ? true : v === "no" ? false : v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, yesNo(x)])) : v;
export const loadConfig = (ws: Workspace) => readYaml(ws.config, z.preprocess(yesNo, Config), "Run `resumetron init` first.");
export const loadPool = (ws: Workspace) => readYaml(ws.pool, Pool, "Run `resumetron import <files>` first.");
export const loadGoal = (ws: Workspace) => readYaml(ws.goal, GoalFile, "Run `resumetron interview` first.");
export function loadAnswers(ws: Workspace): AnswerBank {
  const bank = existsSync(ws.answers) ? readYaml(ws.answers, AnswerBank, "") : { answers: [] };
  if (!bank.answers.some((a) => a.latestJob)) return bank;
  const now = jobName(loadPool(ws));
  return { answers: bank.answers.filter((a) => !a.latestJob || a.latestJob === now) };
}

export const loadStories = (ws: Workspace): StoryBank => (existsSync(ws.stories) ? readYaml(ws.stories, StoryBank, "") : { stories: [] });

export function loadStandards(ws: Workspace): Standard[] {
  if (!existsSync(ws.standards)) return [];
  return readdirSync(ws.standards)
    .filter((f) => f.endsWith(".yaml"))
    .map((f) => readYaml(join(ws.standards, f), Standard, ""));
}

/**
 * Claude Code as a plain model: no tools (postings are untrusted text), and none of its own
 * system prompt or your personal instructions, which would add thousands of tokens to every call.
 */
const CLAUDE = 'claude -p --output-format json --strict-mcp-config --no-session-persistence --disable-slash-commands --setting-sources "" --system-prompt "Do the one task you are given and reply with only what it asks for."';

export interface FoundProvider {
  name: string;
  yaml: string;
  /** Set when the provider can also search the web, for finding employers' own postings and contacts. */
  lookup?: string;
}

/** The first model provider this computer is already set up for. */
export function findProvider(): FoundProvider | undefined {
  const onPath = (cmd: string) => spawnSync(process.platform === "win32" ? "where" : "which", [cmd], { stdio: "ignore", windowsHide: true }).status === 0;
  if (onPath("claude"))
    return {
      // With a key set, Claude Code uses it in place of the subscription.
      name: process.env.ANTHROPIC_API_KEY
        ? "Claude Code. ANTHROPIC_API_KEY is set, so Claude Code bills that key for each request and not your subscription. To use the subscription, unset the key"
        : "your Claude subscription, through Claude Code",
      yaml: `  type: command\n  # Uses your Claude Code default model for resumes and form questions. Add --model to choose one.\n  command: ${CLAUDE} --tools ""\n  fastCommand: ${CLAUDE} --tools "" --model sonnet   # screens postings`,
      lookup: `${CLAUDE} --model sonnet --tools "WebSearch" --allowedTools "WebSearch"`,
    };
  if (process.env.ANTHROPIC_API_KEY) return { name: "the Claude API, with ANTHROPIC_API_KEY", yaml: "  type: anthropic\n  model: claude-opus-5-6\n  fastModel: claude-haiku-5-5   # screens postings" };
  if (process.env.OPENAI_API_KEY) return { name: "the OpenAI API, with OPENAI_API_KEY", yaml: "  type: openai\n  model: gpt-5\n  apiKeyEnv: OPENAI_API_KEY" };
  return undefined;
}

const starterConfig = (p: FoundProvider | undefined) => `# The Resumetron 9000. Everything not listed here has a sensible default; the README lists every setting.
# API keys and passwords are read from environment variables, never stored here.

provider:            # Claude Code, the Claude API, or anything OpenAI-compatible (see the README)
${p?.yaml ?? "  type: anthropic\n  model: claude-opus-5-6"}

submit: review       # review = you approve each application | auto = sends them itself, within quota

quota:
  maxPerDay: 15
  maxPerRun: 5${p?.lookup ? "\n  maxTokensPerRun: 1000000   # web searches included" : ""}
${
  p?.lookup
    ? `
sources:
  lookup:            # finds employers' own postings and hiring contacts; web search is its only tool
    type: command
    command: ${p.lookup}
`
    : ""
}
# Reads employers' replies, applies and follows up by email. Use an app password, not your main one.
# email:
#   provider: gmail            # gmail, or custom with imap and smtp hosts
#   address: you@gmail.com
#   passwordEnv: RESUMETRON_EMAIL_PASSWORD
`;

const DEFAULT_ANSWERS = `# What you say to the questions application forms ask. Work authorization, pay, demographics,
# criminal history and legal questions are answered only from what you write here.
# "match" says in a few words what the answer is about. Write each answer with its limits.

answers: []

# Examples:
# answers:
#   - match: authorized to work in the United States
#     answer: "Yes"
#   - match: need visa sponsorship
#     answer: "No"
#   - match: hours
#     answer: Full-time on weekdays. No weekends.
#   - match: gender, race, veteran status, disability
#     answer: Decline to answer
`;

const DEFAULT_COVER = `Dear {{company}} Hiring Team,

I am writing to apply for the {{title}} position at {{company}}. My enclosed resume outlines my background, and I would welcome the chance to discuss how I can contribute to your team.

Thank you for your time and consideration.
`;

export function initWorkspace(ws: Workspace, provider = findProvider()): string[] {
  mkdirSync(ws.standards, { recursive: true });
  mkdirSync(ws.applications, { recursive: true });
  const created: string[] = [];
  for (const [path, body] of [
    [ws.config, starterConfig(provider)],
    [ws.answers, DEFAULT_ANSWERS],
    [ws.coverTemplate, DEFAULT_COVER],
  ] as const) {
    // Written before any AI provider was found, and not changed since: it takes the one there is now.
    const waiting = path === ws.config && provider && existsSync(path) && readFileSync(path, "utf8") === starterConfig(undefined);
    if (!existsSync(path) || waiting) {
      writeFileSync(path, body);
      created.push(path);
    }
  }
  return created;
}
