import type { EmployerChecker } from "./employer.ts";
import type { BrowserHost } from "./browser.ts";
import type { Config } from "./config.ts";
import type { Mailbox } from "./mailbox.ts";
import type { Ledger } from "./ledger.ts";
import type { Llm, Meter } from "./llm/index.ts";
import type { Researcher } from "./outreach.ts";
import type { AnswerBank, Goal, Pool, Standard } from "./schema.ts";
import type { SourceSet } from "./sources.ts";
import type { Workspace } from "./workspace.ts";

/** Everything a command works with, loaded once. */
export interface Ctx {
  ws: Workspace;
  cfg: Config;
  pool: Pool;
  goal: Goal;
  bank: AnswerBank;
  standards: Standard[];
  ledger: Ledger;
  llm: Llm;
  /** Counts another model against the same token limit as `llm`. */
  meter: Meter;
  browser: BrowserHost;
  log: (s: string) => void;
  sources?: SourceSet;
  mailbox?: Mailbox;
  researcher?: Researcher;
  /** Looks an employer up before it gets anything about the person; the web search in `sources.lookup` unless given. */
  checker?: EmployerChecker;
}
