# AGENTS.md - The Resumetron 9000

Open-source, provider-agnostic job application agent: a TypeScript CLI on Node 22.18+. It runs from source through Node's type stripping (`npm run dev`) and is built to `dist/` with `tsc`. README.md describes the product; this file is for working on it.

## Invariants (do not weaken)

- **No fabrication.** Resume facts come from the pool by ID (`src/resume/compose.ts`). Model text is checked by `src/guard.ts`. Reverts and removals are logged in each packet's `packet.json`, never silently dropped.
- **Personal questions are never answered by a model.** These are anything matching `SENSITIVE` in `src/forms/resolve.ts`, and choices that are promises or preferences (`PROMISE`). They come from `answers.yaml` or the user. Widen both freely, but never narrow them to make a test pass. The model may pick an option in any other choice field only with a quote from the seeker's own material that proves it, and code looks the quote up before using the answer.
- **No CAPTCHA solving, bot-detection evasion, or scraping of sites whose terms forbid it.** Blocked applications go to the user's queue.
- **`submitted` means the site confirmed it.** Anything less is `unconfirmed`. For an email application, it means the SMTP server accepted the message.
- **Email goes only to published work addresses.** That means an address in the posting (`applyByEmailAddress` in `src/email.ts`), or one that code found, as written, on a page about that employer (`verified` in `src/outreach.ts`). Never guess an address or take one from a data broker. Nobody is written to twice, except for follow-ups in the same thread, which stop at any reply.
- **Self-service hiring pages need the employer's word.** Anyone can post under any company's name on Manatal or Breezy, so those postings count only when the employer's own site links to them (`linkForm` in `src/campaign.ts`).
- **What comes back by email.** Inbox sync downloads only bodies whose headers point at an application and stores metadata for matched messages only, never bodies. Tests use a fake `Mailbox`; never send real mail from a test.
- **The posting is about the job, not the candidate.** Prose checks (`checkProse`) take the posting as a separate argument: its numbers may be restated to the employer, never claimed in the first person, and a tool only the posting names is never claimed. Don't fold the posting back into the candidate's allowed facts.
- **Code reads hard requirements and scams, and quotes them.** `src/gates.ts` rejects only on a clear conflict with the seeker's stated `eligibility`; unknown never rejects. `src/legitimacy.ts` rejects only scam patterns. Every rejection keeps the posting sentence that caused it. A liveness check that can't decide is "unknown", never "closed".
- **Workday accounts are the user's to authorize.** `src/forms/workday.ts` signs in before it ever registers, registers only with `allowCreate` (from `--create-account` or `workday.createAccounts`), never uses Workday's resume autofill, follows only https Workday links from email, and redacts the password from every detail it returns. The walk refuses a footer button labeled Submit; only `pressSubmit` after the Review read-back may press it.
- **A choice field is only ever set to an option that matches the answer** (`matchOption`). Never fall back to "the first option" or pressing Enter in a filtered list.
- **Job status changes follow `TRANSITIONS` in `src/ledger.ts`.** Add a transition there deliberately rather than passing `force`, which is for things the user records themselves.
- **Statistics decide, the model proposes.** Verdicts on tracks (`trackStats` in `src/strategy.ts`) are computed against the cited benchmarks in `src/benchmarks.ts`. The strategist cannot retire or cement against them (`applyReview`). Change a benchmark only with a cited source.
- **Personal data stays out of the repo.** The workspace is `~/.resumetron`. Tests and examples use the fictional pool in `examples/`.

## Private state

`ai_state/` and `docs/` (including the product spec in `docs/spec/`) are private: gitignored, kept only on the owner's machine, absent from public clones. If `ai_state/` exists, read `ai_state/CURRENT.md` and `ai_state/CONSTRAINTS.md` before starting work, and follow them. Never put personal data, real employers or applications, or business plans in a tracked file.

## Working here

- Use erasable TypeScript only (no enums or parameter properties), and import local files with `.ts` extensions.
- Run `npm test` (a real headless Chromium against a local fake board) and `npm run typecheck` before committing.
- Live boards can be read for smoke checks: GET requests and form extraction are fine. Never submit a real application from a test or a smoke check.

## Git

Commit directly to `main` and push when a change is complete. Stage only your own paths, and review the staged diff for personal data before committing. Commit with the repo's configured owner identity, with no co-author or tool attribution trailers.
