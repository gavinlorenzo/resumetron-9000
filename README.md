# The Resumetron 9000

> If employers are screening with AI, I'm submitting with AI.

The Resumetron is an open-source job application agent. Give it your resume and tell it what you want. It then runs on a schedule and:

1. finds openings on employers' own job boards
2. judges each one against your background and goals
3. writes a one-page resume for that job, and a cover letter if the employer asks for one
4. fills in the application and sends it
5. finds out who is hiring, emails them if the employer publishes their address, and follows up
6. reads the replies and tells you about interviews and offers

It works with a Claude subscription, an API key or a local model.

## Get started

You need [Node](https://nodejs.org) 22.18 or later.

```sh
npm install -g https://github.com/gavinlorenzo/resumetron-9000/releases/latest/download/resumetron-9000.tgz
```

**With Claude Code.** Run `resumetron skill`, then start Claude Code and type `/resumetron`. It asks for your resume and three questions, and shows you finished applications before anything is sent.

**By hand.**

```sh
resumetron init resume.pdf      # finds your AI provider, reads your resume, asks what you want
resumetron run --dry-run        # a full pass that sends nothing
resumetron queue                # what it found and what needs you
resumetron finish               # send the ones whose site wants to see a person, one after another
```

<details>
<summary>What to know before you install it</summary>

The skill is also on skills.sh, where Snyk's automated audit rates it a critical risk, so `npx skills add` warns you or refuses to install it. The audit found no malicious intent. It lists what the tool really does:

- It installs a package from this GitHub repository, which one person maintains.
- With your permission, it opens accounts on employers' Workday sites, sends applications and email in your name, and runs on a schedule.
- It reads job postings and emails that other people wrote. They are given to the model as data, and code checks what comes back, but no such check is perfect.

Sending, email, accounts and the schedule are off until you turn them on, and the source is here to read.
</details>

To send applications you've looked over, run `resumetron apply <id> <id>`, or `resumetron apply --ready` for all that are ready.

When you're happy with what you see, run `resumetron skip <id>` on any application you don't want sent, set `submit: auto` in `~/.resumetron/config.yaml` and run `resumetron schedule install --every 6`. Until then, every application waits for `resumetron apply <id>`.

Many forms agree to something when they are sent. It asks you about background checks, drug tests, arbitration and the like unless you've said yes to them, but it can miss terms shown as an image or worded in an unusual way.

## It does not lie for you

Code enforces these rules. They don't depend on the model following a prompt.

- **Every fact comes from you.** The model picks from your CV pool and may reword a bullet. Code rejects new wording that adds a number, a name, a tool or a leadership word, and a second model compares every reworded line with yours for anything code can't see. If either finds an added claim, your own wording is used.
- **Personal questions are yours.** Work authorization, sponsorship, pay, demographics, criminal history, relocation, start dates and legal agreements are answered only from what you said. A model reads each question closely, because "without sponsorship" and "in Canada" change the answer, and names the statement of yours that settles it. The answer is used only if that statement exists. A resume leaves things out, so when a form asks about a tool, a certificate or experience that isn't in yours, you get the question, unless you told the tool to answer "No" to those. Everything else that isn't settled comes to you too.
- **You can see why.** `resumetron show <id>` lists every answer with the statement or the part of your background behind it.
- **One answer is enough.** `resumetron answer` lists each open question once, and your answer releases every application that was waiting on it. An answer about one posting, such as its schedule or pay, is used only there.
- **Checks for human applicants are left to you.** That includes questions meant to catch AI, and sites that ask for a human check. The one exception is off unless you turn it on: with `email.enterCodes: true`, the tool reads the code Greenhouse emails for some applications and enters it. Greenhouse sends the code to check that a person is applying, so employers may object to a tool entering it.
- **`submitted` means the employer's site confirmed it**, or, for a job with no form, that the application was emailed to the employer's hiring address. Without a confirmation the application is marked `unconfirmed`, and it isn't sent again.
- **Employers are checked before they get anything about you.** Postings that ask for money, and employers that advertise a wall of easy remote jobs, are turned down. With web search on, an employer is also looked up first, once, when the job is remote or its page is on a system where anyone can open one. A sign that it may be a fake holds the application for you to decide, and `resumetron show` says what was found. Such an employer gets no email either, and is left out of the daily email.
- **Postings are untrusted text.** Hidden text is removed before a model reads them, and that model has no tools.

## Where jobs come from

| Source | Key | Coverage | How it applies |
|---|---|---|---|
| Job index | None | About a million openings on employers' own boards, updated daily by the open-source [job-board-aggregator](https://github.com/Riley-Dorrington/job-board-aggregator). The AI reads the new titles closest to your goals and picks the ones worth opening | On Greenhouse, Lever, Ashby, Paylocity, BambooHR, Workable and Workday |
| Employer registry | None | Greenhouse, Lever, Ashby, Paylocity, Pinpoint and Breezy employers the job index leaves out, from the list kept by the [career-ops](https://github.com/career-ops-hq/career-ops) contributors ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)). Runs read a few of their boards at a time, so getting through them all takes weeks | Fills in and sends the form |
| Greenhouse, Lever, Ashby, Paylocity, BambooHR and Workday boards | None | Employers it discovers. You can name ones on Greenhouse, Lever, Ashby and Workday yourself | Fills in and sends the form. On Workday, expect to pass a human check and press Submit yourself |
| Workable boards | None | Employers you name or it discovers | Fills in the form, and you pass its human check with `resumetron finish` |
| SmartRecruiters and Recruitee boards | None | Employers you name or it discovers | By email, or you finish it |
| Himalayas | None | Remote jobs | Gets the employer's application link once you connect a free account with `resumetron himalayas`. Otherwise it searches the web for the employer's own form or address. It also fills in Breezy, Manatal and Pinpoint forms that the employer's own site links to, or whose employer a web search shows to be real |
| USAJOBS | Free | US federal jobs | You finish it |
| Adzuna | Free | Most job sites | Finds the employer's own form or address |

The index is downloaded whenever it is updated, and the openings in places you could work are picked out on your computer. The AI then reads their titles. LinkedIn, Indeed, ZipRecruiter and Glassdoor aren't searched, because they refuse automated visitors and ban accounts that apply automatically. City, county and state job sites such as GovernmentJobs.com aren't searched either. Their job alert emails work, though: send them to the address you connect under [Email](#email). Each job that is also in the index joins the search. For the others, the tool looks for the employer's own job board and reads that.

Himalayas shows the employer's application link only to people who are signed in, and gives out up to 50 a day. It marks each of those jobs as applied in its own tracker, whether or not the application goes out.

When a good match has no form the tool can fill in, it looks for the employer's own posting, follows the employer's website to its application form, and then looks for a published address to send the application to. If it finds neither, the job is listed under "Good matches" in `resumetron queue`, with links and contacts. Outside of tech, expect to finish more of the good matches yourself than it can send, because many employers use hiring systems it can't fill in, such as iCIMS and Taleo. SmartRecruiters forms are left to you because they block automated browsers, and Resumetron doesn't try to get around that.

**What it turns down for free.** Code rejects postings that are closed, too old, in the wrong place, or that clearly require a clearance, degree or language you've said you don't have. The model checks licenses and the other requirements. It rejects postings that ask you to pay or deposit a check. It also ignores a Manatal or Breezy page unless the employer's own website links to it or a web search shows the employer is real, because fake employers use those pages.

**What the model judges.** It rates requirements, experience, education, field and your goals, and code combines the ratings into a fit score. Screening stops once about three days of applications are waiting, so you don't pay to judge jobs that would expire.

## Email

Email lets the Resumetron apply by email, write to the people hiring, follow up and read replies. Use a separate address for your job search if you can.

```yaml
email:
  provider: gmail                 # or custom, then set imap and smtp
  address: you@gmail.com
  passwordEnv: RESUMETRON_EMAIL_PASSWORD
```

Put an app password (Google Account → Security → App passwords) in that environment variable and run `resumetron email test`. Outlook, Hotmail and Microsoft 365 accounts don't work, because Microsoft no longer lets apps sign in with a password.

- **Contacts.** This part needs Claude Code, or another command with web search, as `sources.lookup`. After a strong application goes out, a web search looks for the hiring manager and recruiters. An address is used only when it appears on a public page about that employer. Addresses are never guessed, and nobody gets a second first email.
- **Follow-ups.** One goes out after 7 quiet days and another 7 days later, in the same email thread. Any reply stops them.
- **One email a day to forward.** It has the five best jobs that need you to apply yourself, each with the link, pay, why it fits, what to prepare for, people to contact, and a resume written for it. It ends with what was sent for you that day. On a day with no such job there is no email. It needs an email account set up, and it comes to you even if you have the tool send nothing to employers. Set `outreach.summaryTo` to send it to another address.
- **News from employers right away.** Interview requests, offers, tests to take and anything else that needs you are passed on by the next run, with their links. Set `outreach.repliesTo` to send them to an address you read every day.
- **Privacy.** Only messages about your applications, and job alerts from job sites, are opened. See [PRIVACY.md](PRIVACY.md).

With `submit: review`, nothing is emailed to an employer unless you send it.

<details>
<summary>If your Google account can't make app passwords</summary>

1. In your own Google Cloud project, enable the Gmail API.
2. Configure the OAuth consent screen and publish it, so that the token doesn't expire after 7 days.
3. Create a "Desktop app" OAuth client and save its JSON file in your workspace.
4. Add `oauth: { clientFile: client.json }` under `email:`.
5. Run `resumetron email authorize` and open the link it prints. Google warns that the app is unverified, because it is your own project.
</details>

## Workday

Most employers on Workday need an account on their own site. Choose a password just for these accounts and put it in `RESUMETRON_WORKDAY_PASSWORD`. Set `workday.createAccounts: true` as well, and Workday jobs join the search. Until then the search leaves them out, and `apply <id> --create-account` handles a single one. The tool signs in before it registers, verifies the account by email, fills in each page, and checks Workday's Review page against your answers before it submits.

Expect to send these yourself. Workday usually asks an automatic browser for a human check before it shows the form, and in our own long search it has never let one through. After a check, the tool leaves Workday alone for one to seven days and hands you what is waiting there: `resumetron finish` opens each application filled in, and you pass the check and press Submit.

## Strategy

The search runs as a set of tracks. Each track is a bet, such as "entry-level legislative jobs, because of the city hall internship". Tracks that get interviews get more of the daily quota, and every active track keeps a share. A weekly review writes a memo and proposes changes, but only the numbers can retire a track or make it permanent. About 3% of applications lead to an interview (about 6% with a tailored resume), and half of interviews come after more than 23 days, so the verdict stays "too early" for a while.

## After you apply

| Command | What it does |
|---|---|
| `outcome <id> interview` | records news that didn't come by email |
| `stories` | drafts interview stories from your pool |
| `prep <id> --stage "phone screen"` | likely questions, your best story for each, and gaps to expect |
| `thanks <id> --who "Dana Kim" --discussed "the zoning pilot"` | drafts a thank-you note |
| `connections Connections.csv` | shows who you know at each employer, from LinkedIn's data export |
| `stats` | interview rates by fit, source and channel |
| `dashboard` | a password-protected web page showing everything above |

## Settings

Your data lives in `~/.resumetron` (or `--home`, or `$RESUMETRON_HOME`): `pool.yaml`, `goal.yaml`, `answers.yaml`, `config.yaml`, one folder for each application, and the `ledger.db` database. See the examples for [pool.yaml](examples/pool.example.yaml) and [goal.yaml](examples/goal.example.yaml). API keys and passwords come from environment variables.

| In `config.yaml` | Default | |
|---|---|---|
| `provider.type` | `anthropic` | or `openai` for anything OpenAI-compatible (set `baseUrl`), or `command` for an agent CLI |
| `provider.fastModel`, `fastCommand` | | a cheaper model for screening postings and sorting mail |
| `submit` | `review` | `auto` sends without asking |
| `quota.maxPerDay`, `maxPerRun` | 15, 5 | applications |
| `quota.maxPerCompanyPer30Days` | 2 | |
| `quota.maxTokensPerRun` | 700,000 | 1,000,000 when it runs through Claude Code, where web searches count too |
| `resume.design` | `classic` | `classic`, `modern` or `clean`. `resumetron render --design modern` shows how one looks |
| `matching.minFit`, `minFitBroad` | 70, 50 | lowest fit score worth applying to |
| `outreach.enabled`, `minFit`, `maxPerDay` | true, 70, 10 | emails to people hiring |
| `followup.afterDays`, `max` | 7, 2 | |
| `email.enterCodes` | false | enters the code Greenhouse emails to check that a person is applying |
| `sources.lookup` | | web search for employers' postings and contacts |

[src/config.ts](src/config.ts) has the full list. Old postings, screenshots and logs are cleaned up after every run.

**Without AI for each job.** `resumetron standard build` makes a few reusable resumes, and `mode: efficiency` matches each posting to one of them with no model calls.

## Development

```sh
git clone https://github.com/gavinlorenzo/resumetron-9000 && cd resumetron-9000
npm install                  # also builds dist/
npm test                     # end-to-end runs against a local fake job board
npm run dev -- <command>     # runs from source
```

You are the applicant, so read what goes out under your name, and keep the quota at a level where you could interview for every job you apply to.
