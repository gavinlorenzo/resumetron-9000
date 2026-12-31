# Privacy

The Resumetron 9000 is software you run on your own computer. It has no server and no account with us, and it sends nothing to the project's authors.

## What stays on your computer

Your CV pool, goals, standing answers, application packets, ledger and logs live in your workspace folder (`~/.resumetron` by default). Credentials stay in environment variables or, for Google sign-in, in a token file in that workspace.

## What leaves your computer, and to whom

- **The model provider you choose** (for example Anthropic, OpenAI, or a local model) receives the text needed for each step: job postings, your CV pool, and drafts.
- **Job boards and employers** receive the applications you approve or allow it to submit, and the searches it runs against public job APIs.
- **Your own mailbox**, when you connect one:
  - It looks at the sender and subject of new messages, and opens only those that point at one of your applications: they reply to an email it sent, name the employer or the job, or come from a hiring system such as Greenhouse. It also opens account-verification emails. When a subject sounds like an interview but names no employer, it notes the subject in the log on your computer and leaves the message unopened. It also reads job alerts from LinkedIn, Indeed, ZipRecruiter, Glassdoor and Monster, for the job titles and companies in them. It tells them apart by the address they come from, and leaves those sites' other mail unopened unless it names an employer or a job you applied to. All but LinkedIn's are read by the AI model you connected. It keeps a one-line record of each one (date, sender domain, subject, outcome), never the body.
  - With `email.enterCodes` on, it opens the email with Greenhouse's security code right after it submits an application there, and enters the code.
  - It sends mail to employers only when your settings allow it, and only to an address in the job posting or one published on a public page about that employer. It also sends you a daily summary, and a copy of each employer's message that may need you, with the links in it: interview requests, offers, tests and forms, a rejection after an interview, a warning that a posting is fake, replies about unpaid work, and replies it can't place. They go to your own address, or to the ones you set as `outreach.summaryTo` and `outreach.repliesTo`.
- **Himalayas**, if you connect an account with `resumetron himalayas`: the tool asks for the application links of jobs that suit you, and Himalayas records them in your account.
- **Web search and public pages.** To find an employer's own posting and hiring contacts, and to check that an employer isn't a fake, the search tool you configure receives the company name, job title, location and posting, never anything about you.
- **GitHub** serves the daily job index and a list of employers' job boards. The downloads are the same for everyone, and they are searched on your computer. The boards on that list are read from the employers' hiring systems, which see your IP address and nothing about you.

## Google sign-in

When you connect Gmail with Google sign-in, the app asks for Gmail access (`https://mail.google.com/`) so it can do the reading and sending above. The token stays in your workspace on your computer and is used only by your copy of the app. Its use of information received from Google APIs follows the [Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy), including the Limited Use requirements. To revoke access, remove the app at https://myaccount.google.com/permissions and delete the token file.

## Contact

Open an issue at https://github.com/gavinlorenzo/resumetron-9000/issues.
