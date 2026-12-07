# The Resumetron 9000

> If employers are screening with AI, I'm submitting with AI.

The Resumetron is an open-source job application agent. It works with any model provider. You tell it what you want and give it all your past experience. Then it runs on a schedule and does five things:

1. It searches company job boards and job APIs for postings that fit.
2. It screens each posting against your goals.
3. It builds a resume tailored to that posting, in a clean, standard format. It writes a cover letter only when the employer asks for one.
4. It fills in the application form: your contact details, uploads, saved answers, and written answers to the posting's questions.
5. It submits the application, or waits for your OK. You choose, depending on how much you trust it.

## It does not lie for you

A resume agent is only useful if what it sends is true. The Resumetron is built so the model can't invent anything. The rules are enforced in code, not left to a prompt.

- **Selection.** When the model tailors a resume, it returns IDs from your CV pool and reworded bullet text. The organization, title, dates and location always come straight from the pool.
- **Rewording check.** The tool compares each reworded bullet with its source bullet. If the rewrite adds a number, a name, a tool, a bigger role or mostly new claims, the tool puts back your original wording and logs the change in the packet.
  - Numbers are compared by what they mean. "$2.3M" can become "$2,300,000", but never "$2.3B". "40 accounts" never becomes "40%".
  - Tools are detected anywhere in the sentence, in any capitalization.
  - "Assisted with" can't become "managed".
- **Cover letters, written answers and follow-ups.** The tool checks these against your materials. If a sentence cites a fact that isn't in your resume, notes or figures, the tool removes it.
  - These texts can repeat the posting's own facts back to the employer ("you ask for 5+ years"), but it never claims them as yours. The posting's "5+ years" can't become "I mentored 5 engineers". A tool that only the posting names can't become "I've used Salesforce".
- **You supply the numbers.** `resumetron strengthen` finds bullets that have no scale or result, and asks you for the real one. It never suggests a figure. Your answer becomes a fact the tailor can use.
- **The packet shows the work.** Each bullet is labeled as yours, reworded (and checked), or reverted. The packet also lists the posting's key terms in three groups: covered by your resume, in your pool but left out, and not supported by anything you said. The tool never adds the unsupported ones.
- **Questions the model never answers.** These are work authorization, sponsorship, salary, demographics, criminal history, relocation, start dates, and anything that asks you to agree, certify or acknowledge. The model also doesn't answer multiple-choice questions in general.
  - The answers come from `answers.yaml`, which only you write. If there's no answer there, the application waits for you. You answer each question once and the tool remembers it.
- **AI-detection questions** ("if you are an AI…", "type the word…") always wait for you. This is on purpose.
- **Job postings are untrusted text.** Before the model reads a posting, the tool removes hidden elements (white text, zero-size or off-screen boxes), invisible and smuggled Unicode, and direction overrides.
  - Lines addressed to AI software are marked as part of the posting and shown to you.
  - The model gets no tools. It can only return data that the software validates.

## Get started with Claude Code

The easiest way to start is with [Claude Code](https://claude.com/claude-code). Run `/resumetron` from this repo. To use the skill from any folder, install it:

```sh
ln -s "$PWD/.claude/skills/resumetron" ~/.claude/skills/resumetron
```

The skill does these steps, in order:

1. Installs the CLI.
2. Builds your CV pool with you.
3. Talks through your goals and what you should know: what to expect, quotas, job sources and email tracking.
4. Agrees an opening strategy with you.
5. Writes your workspace files.
6. Shows you a preview of a tailored packet.
7. Starts applying with you.

Come back to `/resumetron` at any time to check on your campaign.

The skill is plain instructions in [.claude/skills/resumetron/SKILL.md](.claude/skills/resumetron/SKILL.md). Any agent that can run shell commands can follow it.

## Quick start by hand

You need Node 22.18 or later.

```sh
git clone https://github.com/gavinlorenzo/resumetron-9000 && cd resumetron-9000
npm install && npm run browsers && npm run build && npm link

resumetron init                          # creates ~/.resumetron
# pick a provider in ~/.resumetron/config.yaml (see below)
resumetron import resume.pdf notes.md    # builds your CV pool
resumetron interview                     # a short chat about what you want
resumetron preview posting.txt --title "Policy Analyst" --company "Acme"   # see a tailored packet
resumetron run --dry-run                 # one full pass that never submits
resumetron queue                         # what's waiting on you
```

## Providers

Choose one provider in `config.yaml`. The tool reads API keys from environment variables and never writes them to disk.

| `type` | Covers |
|---|---|
| `anthropic` | Claude through the official SDK. The default model is `claude-opus-5-5`. Your CV pool sits behind a prompt-cache breakpoint, so after the first job it's billed at cache rates. |
| `openai` | Anything OpenAI-compatible: OpenAI, OpenRouter, Groq, Together, Ollama, LM Studio, llama.cpp and vLLM. Set `baseUrl`. |
| `command` | Any local agent CLI, so you can use a subscription you already have. The prompt goes in on stdin and the reply comes out on stdout. Turn the agent's tools off, for example: `claude -p --tools "" --strict-mcp-config --no-session-persistence`. |

## Workspace

Your personal files live in `~/.resumetron`, or wherever you point `--home` or `$RESUMETRON_HOME`. They never go in this repo.

| File | What it is |
|---|---|
| `pool.yaml` | Your CV pool: every role, bullet, honor, course and skill, each with an ID. It also holds loose `facts` for cover letters. Example: [examples/pool.example.yaml](examples/pool.example.yaml) |
| `goal.yaml` | What you're searching for: target roles, title filters, keywords, locations, salary floor, dealbreakers, company boards, keyword searches, eligibility (sponsorship, citizenship, clearance, years, degree, languages), standing lessons and your opening strategy. Example: [examples/goal.example.yaml](examples/goal.example.yaml) |
| `stories.yaml` | STAR interview stories. `resumetron stories` drafts them from your pool, and you edit them. |
| `answers.yaml` | Your standing answers to form questions. Each one is matched by regex against the question label. |
| `cover-template.md` | A cover letter with no AI, for efficiency mode. Placeholders: `{{company}}`, `{{title}}`, `{{name}}` |
| `standards/` | Reusable resumes for efficiency mode |
| `applications/<company>-<id>/` | One packet per application: resume and cover letter PDFs, the posting, the tailoring plan and guard log, every form answer with its source, and screenshots |
| `ledger.db` | The campaign's memory: every job seen and its outcome, every search and board with its yield, exclusions, the journal and daily token usage. It never applies to the same job twice. |
| `logs/` | One log file per day of runs |

## Modes

**Tailored** is the default. The model screens each new posting with one small call. For postings that clear `matching.minFit`, it writes a tailored resume and cover letter and drafts answers to required written questions.

**Efficiency** makes no model calls per job. You build a few standard resumes once, one for each family of roles:

```sh
resumetron standard build policy --targets "Policy Analyst, Legislative Aide" --keywords "policy, research, government"
resumetron standard build ops --targets "Operations Coordinator, Program Coordinator"
resumetron run --mode efficiency
```

Each posting is matched to the best standard resume by title and keyword overlap, and gets the template cover letter. Questions that your answer bank can't cover wait for you, unless you set `efficiency.answerQuestionsWithLlm: true`.

## Where jobs come from

The search remembers what it did in earlier runs. The tool tracks each company board and keyword search with a page cursor and yield statistics, so each run reads further instead of seeing the same results again.

- **New results first, then deeper pages.** Each search checks page 1 again for new postings, then continues from the page where the last run stopped. You never see a posting twice, even if several boards or searches list it. A search that has been read to its end and keeps finding nothing new is retired.
- **Planner.** Once per run, the planner makes one model call. It reads every search's output and the reasons screened jobs were rejected. It adds searches (adjacent roles, and the terms other sectors use for the same work), retires searches that fail, and names employers to check. To retire a search, it needs evidence: at least 3 of the search's jobs screened with none passing, or no new results for two runs. The planner's reasoning is kept in the journal (`resumetron journal`).
- **Board discovery.** An aggregator's match link often names the employer's own board, and the tool then adds that board directly. Otherwise, and for employers the planner names, the tool looks for a Greenhouse, Lever, Ashby, SmartRecruiters, Workable or Recruitee board. If it finds one, it reads the whole board. It does this immediately when that can upgrade a match to the employer's own fillable form. Workday boards can't be guessed, so add them from any job link with `resumetron boards --add <url>`. A board listing claims an aggregator job when the titles differ only by labels such as "(Remote)".
- **Employer form lookup.** Aggregators such as Himalayas don't take applications or say where the form is. If you set `sources.lookup`, the tool runs one web search for each good match of this kind, and for any job it already handed to you for this reason. It looks for the posting on Greenhouse, Lever, Ashby, Workday, Manatal (careers-page.com) or Breezy (breezy.hr).
  - On Breezy, the tool deletes the work history and education that Breezy guesses from your uploaded resume before it submits. That way only your resume speaks for you.
  - SmartRecruiters, iCIMS and JazzHR put their application pages behind CAPTCHAs, so those jobs stay as handoffs.
  - The web search only proposes links. A job moves to the employer's form only when that board lists the same job.
  - The tool follows a careers page (or a front end such as Phenom) one hop to the form it links to. It tries links that name the job first.
  - If a job has only the aggregator listing, with no employer site and no careers page, the tool skips it as a likely harvester. `apply <id> --handoff` still works for it.
  - `resumetron searches` lists the lookup results, including which hiring systems host forms the tool couldn't fill.
  - With `type: command`, the lookup uses an agent CLI whose only tool is web search, for example: `claude -p --tools "WebSearch" --allowedTools "WebSearch"`.
  - With `type: brave`, it uses the Brave Search API (`BRAVE_API_KEY`).
  - `campaign.maxLookupsPerRun` limits lookups per run. The default is 6.
- **Dead and fake postings are dropped early.** Before screening, and again before applying, the tool checks the ATS API (or the posting page) to see if the job is still open. A timeout or a bot check counts as unknown, never as closed. The tool rejects postings that ask you to pay for anything, deposit checks or follow other known scam patterns. It shows each one with the sentence that triggered the rejection. It flags warning signs for you and for screening: staffing agencies hiring for unnamed clients, no pay range where the law requires one, repeated reposts, personal email contacts, and hidden text aimed at AI.
- **Hard requirements are read by code.** The code finds sponsorship, citizenship, clearance, years of experience, degree and language requirements in the posting. It skips negations and EEO boilerplate. It rejects a job only when your `eligibility:` clearly conflicts. If your side is unknown, screening is told to check. The quoted sentence is kept as the reason.
- **Fit score.** Screening rates five factors (requirements, experience, education, domain and your goals) from explicit evidence only, and names gaps and strengths. The tool combines the ratings with your weights in `matching.weights`. `resumetron show` prints the breakdown.
- **Exclusions.** Titles, companies, keywords and single jobs that you exclude never come back: `resumetron exclude title "nurse"`, `resumetron exclude company "Acme"`, `resumetron exclude job <id>`. The planner can add title and company exclusions only for a pattern with at least 3 screened jobs rejected under it, and only if the exclusion blocks nothing worth applying to. The planner can never exclude your target roles.
- **Broad mode.** Set `breadth: broad` in `goal.yaml`, or say so in the interview, when you mean "here's my CV, find me anything I'm half-qualified for". The planner expands to adjacent roles. Postings are ranked instead of dropped for missing keywords, and screening accepts credible stretch roles (`matching.minFitBroad`, default 50).

To manage searches:

- `resumetron searches` lists every search with how deep it has read, new jobs found, jobs screened and how many passed.
- `resumetron search "<query>"` adds a search, and `--retire <id>` drops one.
- `resumetron boards --add greenhouse:<token>` adds a board.
- Per-run limits are under `campaign:` in the config.

### Sources

The tool uses official public APIs only.

| Source | Key needed | Coverage | Applying |
|---|---|---|---|
| Greenhouse, Lever, Ashby boards | None | Every opening at one employer | Filled in automatically |
| Workday boards | None | One employer's openings that match your goal's titles, up to 40 per read | Filled in page by page and submitted. See [Workday](#workday). |
| SmartRecruiters, Workable, Recruitee boards | None | One employer's openings (SmartRecruiters: titles that match your goal, up to 40 per read) | Packet prepared. `apply --handoff` fills in what it can for you to finish. |
| Himalayas, Remotive | None | Remote roles, by keyword search | Packet prepared. Often upgraded through board discovery. |
| USAJOBS | Free API key | US federal jobs | Packet prepared. You finish on USAJOBS. |
| Adzuna | Free app ID and key | Broad keyword search across most job sites | Packet prepared. Often upgraded through board discovery. |

For on-site and hybrid roles, add Adzuna or USAJOBS under `sources:` in the config. Without them, keyword search finds remote roles only, and on-site roles come from company boards.

LinkedIn, Indeed and similar sites aren't supported. Their terms forbid automated applying, and they ban accounts that do it.

## Strategy: tracks and statistics

The job market is slow and noisy, and a model that reads its own results tends to give up on an approach too early. So the Resumetron runs the search as a set of hypotheses. It uses statistics, not the model's impression, to decide whether each one is working or failing.

- **Tracks.** On the first run, the strategist turns your background and goal into a few tracks. A track is a hypothesis, for example "entry-level legislative staff roles, because of X and Y in your background". Each track has its own searches and employers. A focused goal gets one or two tracks. A broad goal gets three to five different ones. Screening assigns every job to a track.
- **Quota.** Each run's slots are split across tracks by Thompson sampling on interview rates. Better tracks get more slots, and every active track keeps a minimum. Newly proposed tracks share a 10% exploration share until you approve them (`resumetron track approve <id>`).
- **Weekly review.** Once a week, the strategist reads each track's numbers, screening results and replies. It writes a memo (`resumetron strategy`, saved under `strategy/`), sharpens the hypotheses, adds searches and employers, and proposes new tracks. `resumetron review` runs a review now.
- **Statistics decide.** The strategist can always refine a track. It can retire a track only when the data says "underperforming", and cement one only when the data says "outperforming". The tool declines any other request and logs it in the memo.

The benchmarks come from published hiring data:

- About 3% of applications lead to an interview (CareerPlug, more than 10 million applications).
- About 5.8% do with a tailored resume (Huntr, 1.7 million tracked applications).
- Half of interviews arrive more than about 23 days after the application.

| Verdict | When |
|---|---|
| Too early | Fewer than about 30 applications have had time to get an answer. |
| Underperforming | It's very likely (90%) that the track converts below 1%. With no interviews, this takes 200 or more mature applications. |
| Outperforming | It's very likely (80%) that the track beats the benchmark, with at least 2 interviews. |
| Inconclusive | Everything else. This is the verdict most of the time. |

An unanswered application counts as a "no" in proportion to its age. An application that's one week old counts as about one fifth of a "no". At a 3% rate, 40 applications with zero interviews happens about 30% of the time. The memo says so and doesn't call it a failure.

## Resume format

The resume is one page by default. It has a centered name and contact line, ruled uppercase section headings, entries with `Organization | Location` over `Title | Dates` (or title first for ordinary jobs), round bullets and serif type. `resumetron render` prints your whole pool in this format, with no AI.

### Page policy

A half-empty page looks like thin experience, and padding it with fluff looks worse. So the tool fills the page with relevant material:

- The tailor puts your strongest material for the posting first.
- Then it ranks the rest of your honest, useful context (transferable jobs, honors, coursework) as a reserve.
- The renderer adds reserve items in rank order while they fit, so the page ends full of relevant items.
- The type is 11pt. If the page overflows, the type shrinks slightly, but never below 10pt. After that, the least relevant lines are trimmed.
- The type is never enlarged to fake a full page.
- Education is never dropped.
- The packet records how full the page is. A page under 75% full is flagged, because your pool may be thin for that type of role.
- Set `resume.fill: false` to send only the core picks.

## Cover letters

The tool writes a cover letter only when the employer asks for one. That means the posting requests it ("please include a cover letter", "a letter of interest is encouraged") or the form has a required cover letter field. "Cover letter optional" doesn't count as asking. The tool leaves an optional upload empty, and it never attaches a letter to an email application that didn't ask for one.

Each letter must clearly be for one job:

- The writer first pulls short quotes from the posting: the mission in the company's words, the team, and named responsibilities and programs. The tool checks that each quote appears in the posting.
- The letter is built around those quotes, and pairs each requirement with a real accomplishment.
- The letter gets one revision with feedback if it uses fewer than two of those details, doesn't name the company in the body, or uses stock phrases such as "passionate" or "great fit".
- Your own reasons for wanting to work at a company are allowed. Put them in `notes` on the company in `goal.yaml`. The interview asks for them.
- Outside facts about the company aren't allowed.

A second reader then reads the letter fresh, as a hiring manager. It proposes exact edits to generic lines, unsupported claims, and requirements the letter skipped even though your resume shows them. The tool keeps an edit only if the letter stays at least as specific and cites nothing more that can't be verified. This costs one extra model call per letter. To turn it off, set `coverLetter.review: false`.

**Lessons.** If a correction applies to every application ("never lead with the café job", "skip roles that are mostly sales"), add it to `lessons:` in `goal.yaml`. Tailoring, cover letters and screening follow it from then on.

## Submitting

With `submit: review` (the default), the tool prepares everything, fills in the form, takes a screenshot and stops. Then you work through the queue:

```sh
resumetron queue           # ready / needs you / submitted / unconfirmed
resumetron show <id>       # every field, its value, and where the value came from
resumetron answer <id>     # answer what it's stuck on; optionally save for next time
resumetron apply <id>      # submit
resumetron apply <id> --handoff   # opens a visible browser, filled in, for you to finish
resumetron skip <id>
```

With `submit: auto`, the tool submits without you, within these quotas: `maxPerDay`, `maxPerRun`, `maxPerCompanyPer30Days`, `minDelaySeconds` and `maxTokensPerRun`.

Some jobs go to you to finish, for example an aggregator listing where no employer form was found. The tool prepares these after everything it can send, on their own quota (`maxHandoffsPerDay`, `maxHandoffsPerRun`). They never take a submission's slot.

- An application is marked `submitted` only when the site shows a confirmation the tool recognizes: confirmation text or a confirmation URL. The tool reads the page up to three times while it settles. Otherwise the application is marked `unconfirmed` and goes to the queue.
- The tool keeps the page text and a screenshot as proof (`after-submit.txt`, `after-submit.png`).
- An unconfirmed application may still have arrived, so `apply` won't send it again without `--force`.
- The tool never solves or bypasses CAPTCHAs or other human-verification challenges. The application goes to the queue for `--handoff`, which opens a visible browser with everything filled in, on any applicant system, for you to finish.

## Workday

A Workday application is a wizard of 4 to 8 pages behind an account sign-in. Each employer has its own Workday site and its own accounts.

**Starting an application.** The tool opens the posting and chooses "Apply Manually". It never uses Workday's resume autofill, which invents field values from the PDF. If the site offers a guest option, the tool takes it. Otherwise it signs in, and it always tries to sign in before it tries to register, so it never creates a second account.

**Creating accounts.** The tool registers only when you tell it to.

- You set the password once, in the environment variable `RESUMETRON_WORKDAY_PASSWORD`. It's never written to a file or a log.
- The tool creates accounts only with `apply <id> --create-account`, or when you set `workday.createAccounts: true` in the config.
- The account email is your pool's email, unless you set `workday.email`.
- If a site states a longer minimum password, the tool repeats the same password up to that length, so it can sign in again later.
- Every account the tool creates is recorded in the journal.

**Email verification.** If you've set up email, the tool waits up to `workday.verifyWaitSeconds` for the verification email. It opens only https links on Workday's own domains.

**Filling in pages.** The same rules apply as for any other form. Answers come from your pool and `answers.yaml`. The model writes answers only for open-ended text, and it never answers personal or legal questions. The resume is uploaded once. If a page has a question the tool can't answer, it stops there and the application goes to the queue. If Workday won't save a page, the tool shows you the questions Workday says are still missing.

**Submitting.** The tool reads back the Review page before it submits. If Review doesn't show what was answered (a saved draft can carry old values), the tool stops for you. Submitting uses the same guarded path as other applications (see [Submitting](#submitting)), so an application is marked `submitted` only on a confirmation the tool recognizes.

- In review mode, a run only checks that the first page can be answered. It saves nothing on the employer's site.
- `apply` goes through the pages and submits.
- `apply --handoff` goes through the pages up to Review in a visible browser, and you click Submit.

## Scheduling

```sh
resumetron schedule install --at 09:00      # daily (Windows Task Scheduler or cron)
resumetron schedule install --every 6       # every 6 hours
resumetron schedule install --print         # show the entry without installing
resumetron schedule remove
```

## Email

To set up email, add an `email:` section to the config and put the app password in an environment variable. A Gmail app password needs 2-Step Verification. Create one in your Google Account under Security → App passwords. Check the sign-in with `resumetron email test`, which sends nothing.

Some Google accounts, especially new ones, can't create app passwords. For these, use Google sign-in:

1. Create your own Google Cloud project and enable the Gmail API.
2. Configure the OAuth consent screen and publish it. If you don't publish it, the token expires after 7 days.
3. Create a "Desktop app" OAuth client and save its JSON in your workspace.
4. Add `oauth: { clientFile: client.json }` under `email:` in the config.
5. Run `resumetron email authorize`. It prints a link. Sign in as that address and approve. The token is saved in your workspace. Google warns that the app is unverified, but it's your own project.

For what the tool reads and sends, see [PRIVACY.md](PRIVACY.md).

**Outcomes from replies.** Each run reads new mail. The tool matches a reply to an application by thread if it sent the email, and otherwise by the company name in a hiring context. It downloads a message body only when the sender or subject points to one of your applications. It classifies each reply as acknowledged, rejected, interview or offer, using wording rules first and a short model call when the reply is ambiguous. For each matched message it keeps only a one-line record (date, sender domain, subject and outcome), never the body. Unrelated mail leaves no trace. `resumetron email sync` reads replies now.

**Applying by email.** When a posting says to email your application to an address that appears in the posting itself, the tool sends your resume with a short note. If the posting asks for a cover letter, the letter is the email body, with both PDFs attached. In review mode, the tool drafts `email.txt` in the packet. Postings with their own rules for the subject line or a reference number go to the queue.

**Recording outcomes yourself.** For a phone call or a LinkedIn message, run `resumetron outcome <id> interview`. Outcomes only move forward, so an interview never becomes a rejection. Silence is never recorded. The tool works it out from the application's age.

## After you apply

- **Follow-ups.** For each application that has had no reply for a week, `resumetron followups` drafts a short, polite follow-up into the packet. It drafts another a week later, and no more than two in total. A real reply from the employer stops them. For email applications, send the follow-up in the same thread with `--send <id>`. For others, you send it yourself. Set the timing under `followup:` in the config.
- **Connections.** Export your LinkedIn connections and run `resumetron connections Connections.csv`. Each job then shows who you know there. `resumetron connections` lists the companies where you know the most people. The tool joins local files and sends nothing anywhere.
- **Interview stories.** `resumetron stories` drafts 6 to 10 STAR stories from your pool into `stories.yaml`. Each story cites its source bullets. Missing details are left as `[ask: ...]` for you to fill in.
- **Interview prep.** `resumetron prep <id> --stage "hiring manager"` writes a prep pack into the packet. It has likely questions with the best story for each, the gaps a careful interviewer will probe with honest ways to address them, and questions for you to ask. The `/resumetron` skill can run a mock interview from it.
- **Thank-you notes.** `resumetron thanks <id> --who "Dana Kim" --discussed "the zoning reform pilot"` drafts a note that cites only the application and what you say was discussed.
- **Stats.** `resumetron stats` shows interview rates by fit score, source and channel, with 95% intervals. It reports nothing for fewer than 5 applications. It also shows why jobs were turned down, and the gaps that screening keeps naming. Learn those skills, or add them to your pool if you already have them.

## Dashboard

`resumetron dashboard` serves a web page at `http://127.0.0.1:4590`. It shows what was submitted, what's waiting on a person, each application's fit, gaps, warnings and posting, the resume and cover letter PDFs, screened-out jobs and why, your tracks, and what each run did.

The dashboard is read-only. It never changes the ledger and never starts a run. The page holds personal data, so every request needs the password from `RESUMETRON_DASHBOARD_PASSWORD` (8 or more characters, with any user name). To let someone follow along from another device, keep it bound to `127.0.0.1` and put a tunnel in front of it, for example `ngrok http 4590`.

## Storage limits

Everything the tool stores has a limit, so a cron job can run for months on a small VPS without filling the disk or slowing down. You can change the defaults under `retention:`.

- Finished jobs shrink to a small record used to avoid duplicates, and the posting text is dropped. Records of rejected and skipped jobs are deleted after 180 days. Records of sent applications are kept.
- The backlog of waiting jobs holds 400 at most. The lowest-scored jobs are dropped first.
- Email records are one line per matched reply, up to 3,000, and are dropped after 400 days.
- The last 12 strategy memos are kept.
- The journal keeps 300 entries.
- Covered searches, board lookups and token usage (one row per day) are capped or expire.
- Screenshots are deleted after 14 days.
- Packets for skipped, failed and preview applications are deleted after 30 days. PDFs of sent applications are kept.
- There's one log file per day, kept for 14 days.
- The database gives back freed space after every cleanup.
- Only one run happens at a time. A lock stops an overlapping cron run from starting a second browser.

Cleanup runs after every `run`. `resumetron prune` runs it by hand, and `resumetron status` shows disk use.

## Commands

`init` `import` `interview` `strengthen` `render` `preview` `standard build|list` `boards` `run` `queue` `show` `answer` `apply` `skip` `searches` `search` `exclude` `strategy` `track approve|retire` `review` `outcome` `followups` `thanks` `stories` `prep` `connections` `stats` `email test|sync` `journal` `status` `prune` `schedule install|remove` `doctor`

For a command's options, run `resumetron <command> --help`.

## Responsible use

You're the applicant. Read what goes out under your name, at least until the packets have earned your trust. Keep your quotas low enough that you could interview for every role you apply to. Check each employer's rules. Some ask applicants not to use AI, and the Resumetron leaves those questions for you.

## Development

```sh
npm test          # guard, composition, and end-to-end runs against a local fake job board
npm run typecheck
npm run dev -- <command>   # run from source
```

| Path | What it does |
|---|---|
| `src/guard.ts` | Fabrication checks |
| `src/posting.ts` | Cleaning untrusted postings |
| `src/gates.ts` | Hard requirements |
| `src/legitimacy.ts` | Scam and ghost-job signals |
| `src/liveness.ts` | Still-open check |
| `src/match.ts` | Filters and factor screening |
| `src/resume/` | Composition, template and PDF readback |
| `src/forms/` | Reading, resolving and filling in application forms |
| `src/pipeline.ts` | A full run, end to end |
| `src/sources.ts` | Job boards |
| `src/aftercare.ts` | Follow-ups, stories and prep |
| `src/network.ts` | Connections |
| `src/report.ts` | Stats |
| `src/strategy.ts` | Tracks and verdicts |
| `src/llm/` | Providers |

MIT licensed.
