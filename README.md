# The Resumetron 9000

> If employers are screening with AI, I'm submitting with AI.

The Resumetron is an open-source job application agent, and it works with any model provider. You tell it what you want and give it everything you've ever done. Then it runs on a schedule:

1. It searches company job boards and job APIs for postings that fit.
2. It screens each posting against your goals.
3. It builds a resume tailored to that one posting, in a clean, standard format. When the employer asks for a cover letter, it writes one too.
4. It fills in the application form: your contact details, the uploads, your saved answers, and written answers to the posting's questions.
5. It submits the application, or waits for your OK, depending on how much you trust it.

## It does not lie for you

The Resumetron is only useful if what it sends is true, so it's built so that the model can't make anything up. This is enforced in code, not left to a prompt.

- **The model chooses and your pool supplies.** Tailoring returns IDs from your CV pool, plus reworded bullet text. Every organization, title, date and location on the page is copied from the pool.
- **Each rewording is checked against its source bullet.** If the rewrite adds a number, a name, a tool, a bigger role or mostly new claims, the tool reverts it to your original wording and logs the revert in the packet.
  - Numbers are compared by meaning. "$2.3M" can become "$2,300,000" but never "$2.3B", and 40 accounts never becomes "40%".
  - Tools are caught anywhere in a sentence, in any capitalization.
  - "Assisted with" can't become "managed".
- **Cover letters, written answers and follow-ups are checked against your materials.** A sentence that cites a fact that isn't in your resume, notes or figures gets removed. The posting's own facts can be repeated back to the employer ("you ask for 5+ years"), but they are never claimed as yours. The posting's "5+ years" can't become "I mentored 5 engineers", and a tool that only the posting names can't become "I've used Salesforce".
- **You supply the numbers.** `resumetron strengthen` asks you for the real scale or result behind bullets that lack one. It never suggests a figure. Your answer becomes a fact that the tailor can use.
- **Every packet shows its work.** Each bullet is labeled as yours, reworded (and checked), or reverted. The packet also lists the posting's key terms in three groups: those your resume covers, those in your pool that were left out, and those that nothing you've said supports. Terms in the last group are never added for you.
- **Some questions are never answered by the model.** These are work authorization, sponsorship, salary, demographics, criminal history, relocation, start dates, anything that asks you to agree, certify or acknowledge, and multiple-choice questions in general. The answers come from `answers.yaml`, which only you write, or the application waits for you. You answer each question once, and the tool remembers it.
- **Some questions are left to you on purpose.** Questions designed to catch AI-written applications ("if you are an AI…", "type the word…") always wait for you.
- **Job postings are treated as untrusted text.** Before a model reads a posting, the tool removes hidden elements (white text, and zero-size or off-screen boxes), invisible and smuggled Unicode, and direction overrides. Lines addressed to AI software are marked as part of the posting and shown to you. The model gets no tools and can only return data that the software validates.

## Get started by conversation

The easiest way in is with [Claude Code](https://claude.com/claude-code). Run `/resumetron` from this repo, or install the skill for every folder:

```sh
ln -s "$PWD/.claude/skills/resumetron" ~/.claude/skills/resumetron
```

The skill:

- installs the CLI
- builds your CV pool with you
- talks through what you want and what you should know: expectations, quotas, job sources and email tracking
- agrees an opening strategy with you
- writes your workspace files
- previews a tailored packet
- starts applying with you

Come back to `/resumetron` any time to check in on the campaign. The skill is plain instructions in [.claude/skills/resumetron/SKILL.md](.claude/skills/resumetron/SKILL.md), so any agent that can run shell commands can follow it.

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

Choose a provider in `config.yaml`. API keys come from environment variables and are never written to disk.

| `type` | Covers |
|---|---|
| `anthropic` | Claude through the official SDK (default `claude-opus-5-5`). Your CV pool sits behind a prompt-cache breakpoint, so after the first job it's billed at cache rates. |
| `openai` | Anything OpenAI-compatible: OpenAI, OpenRouter, Groq, Together, Ollama, LM Studio, llama.cpp and vLLM. Set `baseUrl`. |
| `command` | Any local agent CLI, so you can use your existing subscription. The prompt goes in on stdin and the reply comes out on stdout. Turn the agent's tools off, for example `claude -p --tools "" --strict-mcp-config --no-session-persistence`. |

## Your workspace

All your personal data lives in `~/.resumetron` (or in `--home`, or `$RESUMETRON_HOME`). None of it is ever kept in this repo.

| File | What it is |
|---|---|
| `pool.yaml` | Your CV pool: every role, bullet, honor, course and skill, each with an ID, plus loose `facts` for cover letters. See [examples/pool.example.yaml](examples/pool.example.yaml). |
| `goal.yaml` | What to search for: target roles, title filters, keywords, locations, salary floor, dealbreakers, company boards, keyword searches, your eligibility (sponsorship, citizenship, clearance, years, degree and languages), standing lessons and your opening strategy. See [examples/goal.example.yaml](examples/goal.example.yaml). |
| `stories.yaml` | Your STAR interview stories. `resumetron stories` drafts them from your pool, and you edit them. |
| `answers.yaml` | Your standing answers to form questions, matched by regex against the question's label. |
| `cover-template.md` | The no-AI cover letter for efficiency mode, with the placeholders `{{company}}`, `{{title}}` and `{{name}}`. |
| `standards/` | Reusable resumes for efficiency mode. |
| `applications/<company>-<id>/` | One packet per application: the resume and cover letter PDFs, the posting, the tailoring plan and guard log, every form answer with its source, and screenshots. |
| `ledger.db` | The campaign's memory: every job seen and its outcome, every search and board with its yield, exclusions, the journal and daily token usage. It's how the tool makes sure it never applies to the same job twice. |
| `logs/` | One log file for each day of runs. |

## Resume format

Resumes are one page by default. The layout has a centered name and contact line, ruled uppercase section headings, entries with `Organization | Location` over `Title | Dates` (or title first for ordinary jobs), round bullets and serif type. `resumetron render` prints your whole pool in this format, with no AI involved.

**Relevance first, then fill.** A half-empty page makes your experience look thin, and padding it with fluff looks worse.

- The tailor puts your strongest material for the posting first.
- Then it ranks the rest of what is still honest and useful context, such as transferable jobs, honors and coursework, as a reserve.
- The renderer adds reserve items in that order while they fit, so the page ends up full of the right things.
- Type stays at 11pt. If the content overflows, the type shrinks slightly but never below 10pt, and then the least relevant lines are trimmed.
- Type is never enlarged to fake a full page.
- Education is never dropped.
- Each packet records how full the page is. A page under 75% full is flagged, because your pool may be thin for that kind of role.
- `resume.fill: false` sends only the core picks.

## Cover letters

The Resumetron writes a cover letter only when the employer asks for one:

- the posting requests it ("please include a cover letter", "a letter of interest is encouraged"), or
- the application form has a required cover letter field.

An optional upload is left empty. A letter is never attached to an email application that didn't ask for one, and "Cover letter optional" doesn't count as asking.

Each letter must be visibly written for one job:

- The writer first pulls short quotes from the posting: the mission in the company's words, the team, and named responsibilities and programs.
- Each quote is confirmed to appear in the posting.
- The letter is built around those quotes and pairs each requirement with a real accomplishment.
- The letter gets one revision with feedback if it builds on fewer than two of those details, doesn't name the company in its body, or leans on stock phrases ("passionate", "great fit").
- The letter can use your own reasons for wanting to work somewhere. You add them as `notes` on a company in `goal.yaml`, and the interview asks for them. It can't use outside facts about the company.

A second reader then reads the letter fresh, as the hiring manager would:

- It proposes exact edits to generic lines, unsupported claims, and requirements that the letter skipped even though your resume shows them.
- The edits are kept only if the letter ends up no less specific and cites nothing more that can't be verified.
- This pass costs one extra model call per letter. Turn it off with `coverLetter.review: false`.

**Lessons.** When you correct a packet in a way that applies to every application ("never lead with the café job", "skip roles that are mostly sales"), add it to `lessons:` in `goal.yaml`. Tailoring, cover letters and screening follow it from then on.

## After you apply

- **Follow-ups.** `resumetron followups` drafts a short, polite follow-up into the packet for each application that has been quiet for a week, and another a week later, with at most two in total. A real reply from the employer stops them. For email applications, send the follow-up in the same thread with `--send <id>`. Otherwise you send it yourself. Set the timing under `followup:` in the config.
- **Who you know.** Export your LinkedIn connections and run `resumetron connections Connections.csv`. After that, every job shows who you know there, and `resumetron connections` lists the companies where you know the most people. The matching happens on your computer, and nothing is sent anywhere.
- **Interview stories.** `resumetron stories` drafts 6 to 10 STAR stories from your pool into `stories.yaml`. Each story cites its source bullets. Missing details are left as `[ask: ...]` for you to fill in.
- **Interview prep.** `resumetron prep <id> --stage "hiring manager"` writes a prep pack into the packet. It has likely questions with your best story for each, the gaps a careful interviewer will probe and honest ways to address them, and questions for you to ask. The `/resumetron` skill can run a mock interview from it.
- **Thank-you notes.** `resumetron thanks <id> --who "Dana Kim" --discussed "the zoning reform pilot"` drafts a note that cites only your application and what you say was discussed.
- **What the numbers say.** `resumetron stats` shows interview rates by fit score, source and channel, with 95% intervals. It reports nothing for groups under 5 applications. It also shows why jobs were turned down and which gaps screening keeps naming, so you can learn those skills, or add them to your pool if you already have them.

## Modes

**Tailored** is the default. The model screens each new posting with one small call. For postings that clear `matching.minFit`, it writes a tailored resume and cover letter and drafts answers to the required written questions.

**Efficiency** makes no model calls per job. You build a few standard resumes once, one for each family of roles:

```sh
resumetron standard build policy --targets "Policy Analyst, Legislative Aide" --keywords "policy, research, government"
resumetron standard build ops --targets "Operations Coordinator, Program Coordinator"
resumetron run --mode efficiency
```

Each posting is matched to the best standard resume by title and keyword overlap and gets the template cover letter. Questions that the answer bank can't cover wait for you, unless you set `efficiency.answerQuestionsWithLlm: true`.

## Workday

A Workday application is a wizard of 4 to 8 pages behind an account sign-in. Each employer runs its own Workday site with its own accounts.

- **It goes in the way you would.** It opens the posting and chooses "Apply Manually". It never uses Workday's resume autofill, which invents field values from the PDF. Where the site offers a guest route, it takes it. Otherwise it signs in. It always tries to sign in before it registers, so it never makes a second account.
- **It registers only when you say so.** You set a password once, in the environment variable `RESUMETRON_WORKDAY_PASSWORD`. It is never written to a file or a log. Accounts are created only with `apply <id> --create-account`, or with `workday.createAccounts: true` in the config. The account email is the one in your pool, unless you set `workday.email`. Where a site states a longer minimum password, the tool repeats the same password to that length, so it can sign in next time. Every account it creates is recorded in the journal.
- **It verifies by email if you've set up email.** It waits up to `workday.verifyWaitSeconds` for the verification email, and it opens only https links on Workday's own domains.
- **It fills the form page by page.** The same rules apply as for any form. Answers come from your pool and `answers.yaml`. The model writes answers only for open-ended text, and it never answers personal or legal questions. Your resume is uploaded once. If a page has a question the tool can't answer, it stops there and the application goes to your queue. If Workday won't save a page, you see the questions that Workday says are still missing.
- **It reads the Review page back before it submits.** If the Review page doesn't show what was answered (a saved draft can carry old values), it stops for you. Submitting uses the guarded path described in [Submitting](#submitting), so an application counts as `submitted` only on a recognizable confirmation.

In review mode, a run only checks that the first page can be answered, and it saves nothing on the employer's site. `apply` does the walk and submits. `apply --handoff` walks to the Review page in a visible browser, and you press Submit.

## Submitting

`submit: review` is the default. The tool prepares everything, fills in the form, takes a screenshot and stops. Then you work through the queue:

```sh
resumetron queue           # ready / needs you / submitted / unconfirmed
resumetron show <id>       # every field, its value, and where the value came from
resumetron answer <id>     # answer what it's stuck on; optionally save for next time
resumetron apply <id>      # submit
resumetron apply <id> --handoff   # opens a visible browser, filled in, for you to finish
resumetron skip <id>
```

With `submit: auto`, the tool submits unattended within your quotas: `maxPerDay`, `maxPerRun`, `maxPerCompanyPer30Days`, `minDelaySeconds` and `maxTokensPerRun`. Jobs it would hand to you, such as an aggregator listing with no employer form, are prepared after everything it can send, on their own quota (`maxHandoffsPerDay` and `maxHandoffsPerRun`). That way a handoff never takes a submission's slot.

- An application counts as `submitted` only when the site shows a recognizable confirmation: text or a confirmation URL. The tool reads the page up to three times as it settles.
- Otherwise the application is marked `unconfirmed` and goes to your queue.
- The page text and a screenshot are kept as proof, in `after-submit.txt` and `after-submit.png`.
- An unconfirmed application may well have arrived, so `apply` won't send it again without `--force`.
- The tool never solves or works around CAPTCHAs and human-verification challenges. The application goes to your queue for `--handoff`, which opens a visible browser with everything filled in, on any applicant system, for you to finish.

## Scheduling

```sh
resumetron schedule install --at 09:00      # daily (Windows Task Scheduler or cron)
resumetron schedule install --every 6       # every 6 hours
resumetron schedule install --print         # show the entry without installing
resumetron schedule remove
```

## Dashboard

`resumetron dashboard` serves a web view of your campaign at `http://127.0.0.1:4590`. It shows:

- what was submitted
- what is waiting on a person
- each application's fit, gaps, warnings and posting
- the resume and cover letter PDFs
- jobs that were screened out, and why
- the tracks
- what each run did

The dashboard is read-only. It never changes the ledger or starts a run. Because the page holds personal data, every request needs the password in `RESUMETRON_DASHBOARD_PASSWORD` (8 or more characters, with any user name). To let someone follow along from another device, keep the dashboard bound to `127.0.0.1` and put a tunnel in front of it, for example `ngrok http 4590`.

## Where jobs come from

The tool remembers its searches from run to run. It tracks every company board and keyword search with a page cursor and yield stats, so each run reads further instead of reading the same results again.

- **Fresh results, then deeper ones.** Each search checks page 1 again for new postings, then continues from the page where the last run stopped. You never see a posting twice, even if several boards or searches list it. A search that has been read to its end and keeps finding nothing new is retired.
- **The planner.** Once per run, with one model call, the planner reads what every search produced and why screened jobs were turned down. Then it adds searches (adjacent roles, and the words other sectors use for the same work), retires the ones that are failing, and names employers worth a look. It needs evidence to retire a search: at least 3 of its jobs screened with none passing, or no new results for two runs. Its reasoning is kept in the journal (`resumetron journal`).
- **Board discovery.** When the tool finds a match on an aggregator, the link often names the employer's own board, and the tool adds that board directly. Otherwise, and for employers the planner names, it looks for a Greenhouse, Lever, Ashby, SmartRecruiters, Workable or Recruitee board. If one exists, it reads the whole board, right away when that can upgrade a match to the employer's own form that it can fill in. Workday boards can't be guessed. Add one from any of its job links with `resumetron boards --add <url>`. A job on a board's listing counts as the same job as one on an aggregator when the titles differ only in labels like "(Remote)".
- **Employer form lookup.** Aggregators such as Himalayas don't take applications and don't say where the employer's form is. With `sources.lookup` set, a good match like that (and any job already handed to you for that reason) gets one web search for its posting on Greenhouse, Lever, Ashby, Workday, Manatal (careers-page.com) or Breezy (breezy.hr).
  - On Breezy, the tool deletes the work history and education that Breezy guesses from the uploaded resume before it submits, so only your resume speaks for you.
  - SmartRecruiters, iCIMS and JazzHR application pages are behind CAPTCHAs, so those jobs stay handoffs.
  - The search only proposes links. A job moves to the employer's form only when that board lists the same job.
  - The tool follows a careers page (or a front end like Phenom) one hop to the form it links to, and tries links that name the job first.
  - A job with nothing online except the aggregator listing (no employer site and no careers page) is skipped as a likely harvester. `apply <id> --handoff` still works if you want it.
  - `resumetron searches` lists what the lookups found, including which hiring systems the forms it can't fill are on.
  - `type: command` runs an agent CLI whose only tool is web search, for example `claude -p --tools "WebSearch" --allowedTools "WebSearch"`.
  - `type: brave` uses the Brave Search API (`BRAVE_API_KEY`).
  - The tool runs at most `campaign.maxLookupsPerRun` lookups per run (default 6).
- **Dead and fake postings are dropped early.** Before screening, and again before applying, the tool checks the ATS's API (or the posting page) to see whether the posting is still open. A timeout or a bot check counts as unknown, never as closed. It rejects postings that ask you to pay for anything, that involve depositing checks, or that match other known scam patterns, and it shows each one with the sentence that tripped it. It flags these warning signs for you and for screening: staffing agencies hiring for unnamed clients, no pay range where the law requires one, repeated reposts, personal-email contacts and hidden text aimed at AI.
- **Code reads the hard requirements.** It finds sponsorship, citizenship, clearance, years of experience, degree and language requirements in the posting, and skips negations and EEO boilerplate. A posting is rejected only when your `eligibility:` clearly conflicts with it. If your side is unknown, screening is told to look at it. The quoted sentence is kept as the reason.
- **Fit is a computed score.** Screening rates five factors (requirements, experience, education, domain and your goals) from explicit evidence only, and names your gaps and strengths. The fit score combines the factors with your weights (`matching.weights`). `resumetron show` prints the breakdown.
- **Exclusions.** Titles, companies, keywords or single jobs that you exclude never come up again: `resumetron exclude title "nurse"`, `resumetron exclude company "Acme"`, `resumetron exclude job <id>`. The planner can add title and company exclusions too, but only for a pattern that at least 3 screened jobs were rejected under and that would block nothing worth applying to. It can never exclude your target roles.
- **Broad mode.** Set `breadth: broad` in `goal.yaml` (or say so in the interview) for "here's my CV, find me anything I'm half-qualified for". The planner spreads into adjacent roles, postings that are missing keywords are ranked instead of dropped, and screening accepts credible stretch roles (`matching.minFitBroad`, default 50).

`resumetron searches` shows every search: how deep it has been read, the new jobs it found, the jobs screened and how many passed. `resumetron search "<query>"` adds a search, `--retire <id>` drops one, and `resumetron boards --add greenhouse:<token>` adds a board. Per-run limits are under `campaign:` in the config.

The tool uses official public APIs only:

| Source | Key needed | Coverage | Applying |
|---|---|---|---|
| Greenhouse, Lever, Ashby boards | None | Every opening at one employer | Filled in automatically |
| Workday boards | None | One employer's openings that match your goal's titles, up to 40 per read | Filled in page by page and submitted. See [Workday](#workday). |
| SmartRecruiters, Workable, Recruitee boards | None | One employer's openings (SmartRecruiters: titles that match your goal, up to 40 per read) | Packet prepared. `apply --handoff` fills in what it can for you to finish. |
| Himalayas, Remotive | None | Remote roles, by keyword search | Packet prepared. Often upgraded through board discovery. |
| USAJOBS | Free API key | US federal jobs | Packet prepared. You finish on USAJOBS. |
| Adzuna | Free app ID and key | Broad keyword search across most job sites | Packet prepared. Often upgraded through board discovery. |

For on-site and hybrid roles, add Adzuna or USAJOBS under `sources:` in the config. Without them, keyword search covers remote roles only, and on-site roles come only from company boards.

LinkedIn, Indeed and similar sites aren't supported. Their terms forbid automated applying, and they ban accounts that do it.

## Strategy

The job market is slow and noisy, and a model that reads its own results tends to give up on an approach too early. So the Resumetron runs your search as a set of hypotheses, and statistics decide when one works or fails, not the model's impression.

- **Tracks.** On the first run, the strategist turns your background and goal into a few *tracks*. Each track is a bet, such as "entry-level legislative staff roles, because of X and Y in your background", with its own searches and employers. A focused goal gets one or two tracks, and a broad goal gets three to five different ones. Screening assigns every job to a track.
- **Quota follows the evidence.** Each run's slots are split across tracks by Thompson sampling on interview rates. Better tracks get more slots, and every active track keeps a minimum share. Newly proposed tracks share a 10% exploration slice until you approve them (`resumetron track approve <id>`).
- **Weekly review.** Once a week the strategist reads each track's numbers, the screening results and the replies. It writes a memo (`resumetron strategy`, saved under `strategy/`), sharpens the hypotheses, adds searches and employers, and proposes new tracks. `resumetron review` runs a review now.
- **Statistics decide.** The strategist can always refine a track. It can retire a track only when the data says "underperforming", and make a track permanent only when the data says "outperforming". It declines anything else and logs that in the memo.

The benchmarks come from published hiring data:

- About 3% of applications lead to interviews (CareerPlug, 10M+ applications).
- About 5.8% do with a tailored resume (Huntr, 1.7M tracked applications).
- Half of interviews arrive more than about 23 days after applying.

| Verdict | When |
|---|---|
| too early | fewer than ~30 applications have had time to be answered |
| underperforming | very likely (90%) converting below 1%; with no interviews, this takes 200+ mature applications |
| outperforming | very likely (80%) beating the benchmark, with at least 2 interviews |
| inconclusive | everything else, which is most of the time |

An unanswered application counts as a "no" only in proportion to its age, so a one-week-old application counts as about a fifth of a no. At a 3% rate, zero interviews from 40 applications happens about 30% of the time, and the memo says so instead of calling the track a failure.

## Email

The Resumetron can read replies to your applications and apply by email. Add an `email:` section to the config and put your app password in an environment variable. A Gmail app password needs 2-Step Verification. Create one under Google Account → Security → App passwords. Check the login with `resumetron email test`, which sends nothing.

Some Google accounts, especially new ones, can't make app passwords. Use Google sign-in instead:

1. In your own Google Cloud project, enable the Gmail API.
2. Configure the OAuth consent screen and publish it, so the token doesn't expire after 7 days.
3. Create a "Desktop app" OAuth client and save its JSON in your workspace.
4. Add `oauth: { clientFile: client.json }` under `email:` in the config.
5. Run `resumetron email authorize`. It prints a link. Sign in as that address and approve, and the token is saved in your workspace. Google will warn that the app is unverified, but it's your own project.

See [PRIVACY.md](PRIVACY.md) for what the tool reads and sends.

- **Outcomes from replies.** Each run reads new mail. The tool matches replies to applications by thread for emails it sent, and otherwise by company name in a hiring context. It downloads message bodies only when the sender or subject points to one of your applications. It classifies each reply as acknowledged, rejected, interview or offer, using wording rules first and a short model call when the wording is ambiguous. It keeps a one-line record for each matched message (date, sender domain, subject and outcome), never the body, and unrelated mail leaves no trace. `resumetron email sync` reads replies now.
- **Applying by email.** When a posting says to email your application to an address that appears in the posting itself, the tool sends your resume with a short note. When the posting asks for a cover letter, it sends the letter as the body with both PDFs attached. In review mode, it drafts `email.txt` in the packet instead. Postings with their own subject-line or reference-number rules go to your queue.
- **Manual outcomes.** For replies that come another way, such as a phone call or LinkedIn, run `resumetron outcome <id> interview`.

Outcomes only move forward, so an interview never turns into a rejection. Silence is never recorded. The tool reads it from the application's age.

## Storage stays bounded

Everything the tool keeps has a limit, so a cron job can run for months on a small VPS without filling the disk or slowing down. These are the defaults, and you can change all of them under `retention:`:

- Finished jobs shrink to a small record used to catch duplicates, and the posting text is dropped. Records of rejected and skipped jobs are deleted after 180 days. Records of applications you sent are kept.
- The waiting backlog holds at most 400 jobs. The lowest-scored jobs are dropped first.
- Email records are one line per matched reply, capped at 3,000 and dropped after 400 days.
- The last 12 strategy memos are kept.
- The journal keeps 300 entries. Records of covered searches, board lookups and token usage (one row per day) are capped or expire.
- Screenshots are deleted after 14 days. Packets for skipped, failed and preview applications are deleted after 30 days. PDFs of sent applications are kept.
- Each run logs to one file per day, and log files are kept for 14 days. The database gives back freed space after every cleanup.
- Only one run happens at a time. A lock stops an overlapping cron run from starting a second browser.

Cleanup runs after every `run`. `resumetron prune` runs it by hand, and `resumetron status` shows disk use.

## Commands

`init` `import` `interview` `strengthen` `render` `preview` `standard build|list` `boards` `run` `queue` `show` `answer` `apply` `skip` `searches` `search` `exclude` `strategy` `track approve|retire` `review` `outcome` `followups` `thanks` `stories` `prep` `connections` `stats` `email test|sync` `journal` `status` `prune` `schedule install|remove` `doctor`

Run `resumetron <command> --help` for the options.

## Use it responsibly

You are the applicant.

- Read what goes out under your name, at least until the packets have earned your trust.
- Keep your quotas at a level where you could interview for every role you apply to.
- Check each employer's rules. Some ask applicants not to use AI, and the Resumetron leaves those questions for you.

## Development

```sh
npm test          # guard, composition, and end-to-end runs against a local fake job board
npm run typecheck
npm run dev -- <command>   # run from source
```

- `src/guard.ts`: fabrication checks
- `src/posting.ts`: cleaning untrusted postings
- `src/gates.ts`: hard requirements
- `src/legitimacy.ts`: scam and ghost-job signals
- `src/liveness.ts`: whether a posting is still open
- `src/match.ts`: filters and factor screening
- `src/resume/`: composition, the template and PDF readback
- `src/forms/`: reading, resolving and filling in application forms
- `src/pipeline.ts`: a run, end to end
- `src/sources.ts`: job boards
- `src/aftercare.ts`: follow-ups, stories and prep
- `src/network.ts`: your connections
- `src/report.ts`: stats
- `src/strategy.ts`: tracks and verdicts
- `src/llm/`: providers

MIT licensed.
