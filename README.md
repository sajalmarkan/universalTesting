# Universal Website QA Agent (MVP)

A local Node.js app that uses Playwright to explore an authorized website, optionally signs in with credentials entered in the UI, asks an AI model (Google Gemini by default, or OpenAI) to propose bounded browser actions, captures evidence, and produces a JSON/HTML report.

## Important limitations

- This is an MVP for exploratory QA, not a guarantee of finding every bug.
- The AI sees a sanitized inventory of visible page controls and page text, and (for the UI check) screenshots of screens after sign-in, never your password. Credentials are used only by the local Playwright process to fill login fields. No screenshot is taken for the AI during sign-in.
- By default, the runner blocks localhost/private-network targets and refuses obviously destructive or transactional actions.
- Use only sites you own or are explicitly authorized to test. Prefer staging with disposable test data.
- Login pages vary. If the heuristic login helper cannot identify fields reliably, add a site-specific login adapter rather than giving the model credentials.
- Model-generated actions are suggestions. The runner validates them against a fixed action schema and safety policy.
- Everybody signs in (see *Accounts* below). Do not put the tool on the internet without HTTPS in front of it.

## Accounts: one super admin, every user with their own AI keys

- **First start.** Open http://127.0.0.1:3100 on the computer the tool runs on and create the **super admin** account. AI keys that were in `.env` until then become the super admin's own keys; after that, keys in `.env` are not used.
- **Two addresses.** Users sign in at `/login` (http://127.0.0.1:3100/login). The super admin signs in at `/admin/login` and manages the users at `/admin`. Each sign-in page accepts only its own kind of account, and the admin pages send any other user back to testing.
- **Registering.** Anybody who can open the tool can create their own account at `/register` (linked from `/login`), and is then taken to *My account* to add a key. `ALLOW_REGISTRATION=false` in `.env` turns this off; `REGISTRATION_NEEDS_APPROVAL=true` makes each new account wait until the super admin switches it on at `/admin`. Emails are not verified (the tool sends no email).
- **AI services.** A user can save a key for Google Gemini, OpenRouter, Groq, Claude, OpenAI, Mistral, xAI Grok, DeepSeek or Together AI. One key is enough; a test does not start without one.
- **Forgot password.** Both sign-in pages have *Forgot your password?*. With a mail server set in `.env` (`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`, and `PUBLIC_URL` for the link) the person gets an email with a link that works once, for one hour. Without it, the request shows on `/admin` as *Asked for a new password* and the super admin sets a new one. A forgotten super admin password without email: run `npm run reset-password -- the@email` on the tool's computer; it prints a new password.
- **Which key runs the tests.** On the testing page, under the title, each user picks which of their saved keys runs their tests and whether the test switches to their other saved keys when that one cannot answer. The same choices are on *My account*.
- **Admin and user in one browser.** The two sign-ins are kept apart, so the super admin (`/admin`, `/admin/testing`, `/admin/account`) and a user (`/`, `/account.html`) can be open in two tabs of the same browser at the same time. Signing out on one side leaves the other signed in. Two different *users* at once still need two browsers (or a private window).
- **Where results are stored.** Every user's results are kept apart. On disk: `reports/user-<id>/`, holding one folder per run (Excel, Word, screenshots, HTML) and each run's saved outcome; `<id>` is the user's `id` in the `users` table. In MySQL: the `runs` table has one row per run with its owner (`user_id`), kind, target, status, number of bugs, error, finish time and folder. A deleted user's results move to the super admin's folder.
- **Users.** The super admin opens **/admin**, adds a user (email and a first password) and gives them both. There is no public sign-up.
- **Each user's own keys.** A user signs in, opens **My account**, pastes their own key (Gemini, OpenRouter, OpenAI, Groq or Claude), presses **Test the key**, and chooses the one their tests run on. A test uses only the keys of the user who started it. Keys are stored encrypted in the MySQL database and the user's own page shows only the last 4 characters.
- **Runs and reports.** Every user sees only their own runs, results and report files. The super admin sees everybody's, with the owner's email, in the previous-runs list of the testing page. When another person signs in on the same browser, the form, saved sites, saved scenarios and help chat the person before left there are removed.
- **The super admin sees every user's AI keys.** On `/admin`, **View keys** shows a user's saved keys in full; each look is written to the tool's log. The *My account* page tells users this.
- **Super admin only.** *Review & test code*, *Frontend + backend*, the folder window and uploading a file from the tool's computer work on that computer's own folders and programs, so other accounts cannot use them.
- **At the same time.** One run per user, and `MAX_PARALLEL_RUNS` (default 3) together.
- **Other computers.** Set `HOST=0.0.0.0` and `HEADLESS=true` in `.env`. Without HTTPS in front, passwords and keys travel unprotected on the network: use it on a trusted office network only, or put a reverse proxy with HTTPS in front and set `TRUST_PROXY=true` and `COOKIE_SECURE=true`. With the browser hidden, a robot check (CAPTCHA) cannot be solved by a person; sign-in codes are typed on the QA Agent page.
- **The database is MySQL.** Set `MYSQL_HOST`, `MYSQL_PORT`, `MYSQL_USER`, `MYSQL_PASSWORD` and `MYSQL_DATABASE` in `.env`. The tool makes the database (when the MySQL user may) and its tables (`users`, `sessions`, `api_keys`, `runs`, `run_dirs`) on the first start. The connection is in `src/db.js`.
- **Back up the database and `data/secret.key` together.** The file holds the secret that opens the locked keys; without it the saved keys cannot be read and every user must save theirs again.

## Requirements

- Node.js 20+
- A Google Gemini API key (free at https://aistudio.google.com/apikey) or an OpenAI API key
- Windows, macOS, or Linux

## Start it with a double-click (Windows)

Double-click **Start QA Agent.cmd** in this folder. It installs what is needed the first time, starts the tool in a small minimised window called *QA Agent* and opens http://127.0.0.1:3100 in your browser. If the tool is already running, it only opens the page. To stop the tool, close the *QA Agent* window. Double-click **Create desktop shortcut.cmd** once to get a *QA Agent* icon on your desktop.

## Setup (Windows PowerShell)

```powershell
cd universal-website-qa-agent
npm install
npx playwright install chromium
Copy-Item .env.example .env
notepad .env
npm start
```

AI keys are no longer set in `.env`: each user saves their own on the **My account** page (see *Accounts* above). The rest of this paragraph describes the services and models that can be chosen there. Formerly: set `AI_PROVIDER=gemini` and `GEMINI_API_KEY` in `.env` (model in `GEMINI_MODEL`). To use Groq instead, set `AI_PROVIDER=groq`, `GROQ_API_KEY` (from https://console.groq.com/keys) and `GROQ_MODEL` (a model that accepts pictures, for example `qwen/qwen3.8-27b`). To use Claude instead, set `AI_PROVIDER=claude`, `ANTHROPIC_API_KEY` (a paid key from https://platform.claude.com/settings/keys) and `CLAUDE_MODEL` (for example `claude-opus-5-5`). To use OpenRouter instead (one key for the models of many companies), set `AI_PROVIDER=openrouter`, `OPENROUTER_API_KEY` and `OPENROUTER_MODEL` (for example `openai/gpt-4o`). To use OpenAI instead, set `AI_PROVIDER=openai`, `OPENAI_API_KEY` and `OPENAI_MODEL`. Then open http://127.0.0.1:3100 (the tool uses port 3100; change it with `PORT` in `.env`).

## Run a scan

**Step by step.** Each tab shows one step at a time: the steps are listed at the top (for example *Website → What to test → Sign-in → Extras*), with **Back** and **Next** at the bottom of each step; the last step has the Start button. A ✓ marks a finished step. *Before you start* on the right lists what is still missing, and a click there opens the right step. Prefer the long form? Click **Show all on one page** (the choice is remembered).

**Fill shared things in once.** The account (sign in, register or none, with the sign-in code choice), *Anything specific to check?*, *Enter and save test data*, the code checks and the requirement document are in the **Sign-in** and **Extras** steps at the end of each tab: they are the same fields on every tab, so what you fill in on *Test a website* is already there on *Frontend + backend* (and the code checks are shared by *Review & test code* and *Frontend + backend*). One requirement document serves every test.

**Verification codes (OTP) when registering.** Choose *Register*, then under **Verification code (OTP)** pick **Fetch it from the email inbox** (the tool reads the code from the yopmail inbox: the demo email it makes for the run, or your own yopmail.com address) or **I will enter it myself** (type it in the box that appears in the test browser, or on the QA Agent page). Other email addresses cannot be read by the tool, so there you always type the code. The same choice is offered for signing in, for the second user and in the frontend + backend test.

**Robot checks (CAPTCHA).** The tool never solves one, but you can, while the test runs. When a sign-up or sign-in form has a robot check ("I'm not a robot", pictures, typed characters; Google reCAPTCHA, hCaptcha, Cloudflare Turnstile or a picture with a text box), a **QA Agent · Robot check** box appears in the corner of the test browser window and the status line tells you. Solve the check in that window while the tool keeps filling in the rest of the form (it never types into a robot-check field). The tool waits only when it is about to press the button that sends the form, and goes on by itself once the check is solved (the box has a **Done** button too). You can also press **I solved it, continue** on the QA Agent page. A check's answer works once: if the site sends the form back, the tool waits for a new answer (or Done) before it sends the form again, instead of repeating the old one. If nobody solves it within 5 minutes (`ROBOT_CHECK_TIMEOUT_MS`), the form is not sent and the report says why; closing the test browser window ends the run (use **Stop and get the report** to end a run early). The tool does not try to solve a robot check by itself. To register without a person, ask the developers of the site to switch the check off in the test environment or to use the vendor's test keys (Google publishes reCAPTCHA test keys that always pass). Invisible checks need no person and are ignored. The test browser window must be visible (`HEADLESS=false`, the default).

**Test against a requirement or test-case document, in every tab.** On *Test a website* the box is in **What to test**, under **Run my test steps**, below *Describe what to test* (the last step, **Extras**, only names the document in use, with **Change the document**): pick the file (Word .docx, Excel .xlsx, .csv, .txt, .md, or a PDF; for a scanned or "Print to PDF" file that stores no text, the AI reads pictures of its pages, up to 40 pages) and press **Make steps from the document**. The AI lists every requirement with the document's own IDs (FR-01, TC-003…; R1, R2… when it has none), writes the steps that prove each one (each step starts with its ID, for example `[FR-01] …`), and marks the ones that cannot be checked through a browser (load figures, backend jobs, anything that needs deleting) as not testable, with the reason. Check the steps and start. The result, the Excel sheet *Requirements* and the Word report show every requirement as **met**, **not met**, **not verified** (a step could not be carried out) or **not testable**, with the step that decided it. The document's text is sent to the AI to plan the tests; the file is not kept. A long document is read part by part (cut at its own headings), every row of its tables of values is written into a step, and the same document always gives the same steps: the finished plan is kept in `reports/.plan-cache` on this computer until you press **Plan again** (turn off with `PLAN_CACHE=false`). Up to 60,000 characters and 200 steps. Steps made from a document are run as *Run my test steps*.

**Several documents at once.** Choose or drop up to 10 files together (20 MB in all). All of them are read first, then the steps are planned from them as one: a later document builds on the steps of the earlier ones, and a requirement ID used in two documents is renumbered so each stays separate. Up to 60,000 characters per document and 150,000 together.

**Steps already written?** When *Run my test steps* already holds steps and new ones arrive (from documents, from **Turn into steps**, or from the help chat), nothing is replaced unasked. You are asked: **Replace the earlier steps** (only the new steps are tested) or **Continue with them, add the new steps** (the new steps go after them; with documents, every tab then tests against the old and the new requirements together). When no steps are written, the new steps go straight in.

**The steps, shown before you start.** The **Extras** step lists the steps that will run (*Your test steps*), each with its expected result. **Edit the steps** takes you to *What to test*, where they are changed.

**Uploading a file in a step.** Write the file in the step, for example *Click Import and upload 10000_yopmail_users.csv from the Downloads folder*. The tool clicks the site's upload button and gives the page that file itself (the computer's file window is never shown). The file is looked for by its name in the Downloads, Desktop and Documents folders of this computer's user (the newest one when several match); a file anywhere else needs its full path in the step. Only a file the step names is ever chosen, *Enter and save test data* must be ticked, and files over 200 MB are not used.

**Not sure what to fill in, or something went wrong? Ask the AI.** The **Ask the AI** button stays at the bottom right of every tab. Say what your site is, pick a question, or describe the problem ("it is not uploading the file", "why did step 3 not pass?"). It knows what is filled in and how the last run went (the status line and the steps that did not pass, with what the tool saw), so it gives the cause and the fix right there, and can write or correct test steps: **Use these steps** under its answer puts them into *Run my test steps*. You can also send a **screenshot of the problem**: paste it into the chat (Ctrl + V), drop it there, or use the picture button next to the message box (up to 3 per message; sending a picture with no text asks "what is wrong in this picture, and how do I fix it?"). The AI reads the error on it and answers with the cause and the fix. Do not send a picture that shows a password or a code. Your messages, the pictures you add, what is filled in (the site address without what follows "?", the way of testing, the steps, the document names) and that summary of the last run are sent to the AI; passwords, codes and keys never are. The conversation is kept until the browser tab is closed.

On *Review & test code*, under **Check against a requirement document**, pick the file and press **Read the document**: for each requirement the AI says whether the code implements it, partly, not at all (in the branch, or in the most relevant files of the whole project) or goes against it, with the file and line. Code that goes against a requirement is also a finding (REQ-…). The result, the Excel sheet *Requirements* and the Word report show one row per requirement. On *Frontend + backend*, the **Requirement document** card gives the browser test its steps (instead of clicking everything) and checks both sides’ code against it: each requirement gets a browser-test result and a backend and frontend code result. The requirements and the relevant code (secrets hidden) are sent to the AI.

**Your own test steps, in your own words.** Choose *Run my test steps* and write what to test in **Describe what to test, in your own words**, for example: *open settings, then inventory management, click Inventory at the top right (it opens a new tab), try every filter and add an item*. Press **Turn into steps** to see it as numbered steps, each with an expected result, and change any of them; or just start the run, and a step written as a long story is split by itself before it runs. Signing in is done by the tool, so it is left out of the steps. When a click opens a new tab, the test carries on in that tab.

1. Enter the authorized staging URL.
2. Optionally enter a dedicated test username/password.
   If the account uses 2FA, do one of the following:
   - enter the current **2FA code** before starting (authenticator apps; codes expire in about 30 seconds, so start right away), or
   - enter the **authenticator setup key** (base32 key or `otpauth://` link) so the runner generates codes itself, or
   - leave both empty: when the site asks for a code (SMS, email, authenticator), the scan pauses and the page asks you for it. A rejected code is asked for again, up to 3 attempts. The wait is `TWO_FACTOR_TIMEOUT_MS` (default 5 minutes).
     You do not have to switch tabs: the test browser window shows a **QA Agent · Enter the code** box in the corner of the site's code screen. Type the code there and press Enter, or type it in the site's own box and press its button; the tool notices either. The box on the QA Agent page works too, and whichever is used first wins.
     When a code is asked for, it plays a short sound, the tab title flashes "🔑 Code needed", and if you are in another window a desktop notice appears (allow notifications when the browser asks); clicking it brings you to the code box. Pasting a code sends it at once.
   - a **yopmail.com test account** needs nothing typed for codes sent by email: before signing in, the tool opens the account's public yopmail inbox in the test browser, notes any older code there, and reads the new code itself. The code box still appears, so you can type the code if that is quicker; whichever comes first is used. If yopmail shows a "confirm you are human" check, tick it in the test browser or type the code.
3. Leave **Allow form submissions and state-changing actions** off for a safe discovery pass.
4. Start scan and keep the browser window open.
5. Review the report. Downloadable reports are saved under `reports/`.

The server holds submitted credentials only in request memory and does not write them to disk or send them to the model. Do not enable request-body logging. Browser state is isolated per scan and closed at completion.

## Safety configuration

- `ALLOW_PRIVATE_TARGETS=false` blocks localhost, private IPv4 ranges and local hostnames.
- To test a local app you control, set `ALLOW_PRIVATE_TARGETS=true` in `.env` and restart. Never enable this on a publicly reachable server.
- Form submissions and state-changing actions are blocked unless the UI consent box is checked for that scan.
- The runner also blocks actions whose labels suggest deletion, payment, purchase, logout, sending, publishing, or other risky operations. Review the code and tailor this policy before use.
- Never run against production with mutations enabled.
- Code-based 2FA is completed with the code or setup key you supply. Push approvals, security keys, CAPTCHA and third-party SSO are not handled; use an approved test-environment auth flow for those. Do not attempt to bypass these controls.
- The Playwright trace starts after sign-in, so the password and 2FA code are not recorded in `trace.zip`.

## How the AI verifies data

After sign-in the AI decides what to test. Its main job is checking that derived data agrees with its source, without being told which data to check:

- It treats dashboards, totals, counters and per-staff / per-stage breakdowns as derived data, and list pages as the source.
- For each derived value it opens the source page and checks it. Example: a staff dashboard shows each staff member with a total of leads; the AI opens the Leads page, finds how many leads each staff member has (filter, search, counter, or paging through), and compares.
- It also checks sort order, that parts add up to totals, that names match on both pages, and that filters return what they claim.

Every comparison is listed on the **Data checks** sheet of the Excel file as MATCH, MISMATCH or UNVERIFIED with both values. Every mismatch also becomes a row on the **Issues** sheet with steps to reproduce.

The optional **What should the AI test?** box points the AI at something specific first; the result is reported as PASSED, FAILED or INCONCLUSIVE. It then continues with its own checks if steps remain.

The AI reads data only: it clicks, scrolls, and types into search or filter boxes. It does not fill or submit forms unless the mutation box is ticked.

Limits to know about:

- Each step is one AI decision. `MAX_STEPS` (default 40, maximum 100) bounds a scan; a large application needs several scans or specific instructions.
- The AI sees up to `PAGE_TEXT_LIMIT` characters of each page (default 14000). On long tables it relies on the page's own filters, counters and pagination.
- It reads what a user would see on screen. It does not query your database or API.
- A working AI key is required (Gemini free tier has a daily request limit; OpenAI needs credits): every action after sign-in is chosen by the AI.

## Excel issue sheet

Every scan writes `reports/<run id>/issues.xlsx` (also linked from the results panel). The **Issues** sheet has one row per problem: ID, title, severity, type, status, page URL, numbered steps to reproduce, expected result, actual result, evidence, recommendation, occurrences and time. The **Scan summary** sheet holds the target, sign-in outcome, pages visited and the action history.

Rows come from two sources:

- problems the browser observed directly: HTTP 4xx/5xx responses, failed requests, console errors, uncaught JavaScript errors, and a sign-in that did not complete. These are recorded even when the AI is unavailable.
- AI findings, marked as "supported by evidence" or "needs verification".

The same problems are printed in the server terminal as they happen, prefixed with `[scan] ERROR`.

## Every flow, end to end (builders: forms, pages, workflows)

When the app lets users build something that other people then use (a form builder, a page builder, a booking page), the AI tests it end to end:

1. It lists all the flows first (for example a **Company form** and an **Agent form**) and tests each one, not only the first.
2. It reads how each one is set up: the fields and which are required, the **Logic** rules, what happens after submit, the share link. It compares the tabs with each other.
3. It opens what the end user gets: the preview, or the public link shown on the **Publish & Embed** / **Share** tab or copied by a **Copy link** button. Links on other sub-addresses of the same site (for example `forms.example.com` while testing `app.example.com`) may be opened; other websites are not.
4. With **Enter test data in forms and save it** ticked, it uses the form like a real user: submits it empty (are the required messages shown?), tries every logic rule (does the field appear, hide or become required as set?), fills it in and submits it, checks the after-submit message, and checks the entry arrived in the app with the same values. **Without that tick, it only checks that the form opens and shows the right fields**, and the report says what was not tested.
5. The report gives every flow a result: works, has bugs, or not tested (and why).

Real **Publish**, **Unpublish**, **Delete** and **Send** buttons are never pressed (unless a step of your own test steps says to). The **Publish & Embed** tab, which only shows the link, is opened.

**Other paths after your own test steps.** Written steps (or a requirements document) follow one path: at each choice they take one option, for example Form Type **Company**. After the last written step, everything the steps did not cover is planned and run as extra steps marked "[Other path: …]", and the summary gives each path a result:

- **Every combination of the options that change the flow.** Each screen a step ends on is recorded: its choices (drop-down lists, option buttons, tabs, and option cards side by side), its buttons and its fields. The combinations are worked out by the tool itself, so none is dropped: Form Type **Company / Agent** × Form Layout **Single Page / Multi Step / One per Step** is 6 combinations, minus the one your steps already ran. Each combination is run to the end and checked: what is shown must match the options taken.
- **Every other option once** (choices that are only a detail).
- **Every button the steps did not press** on those screens (Cancel, Close (X), Change, Back, Continue with nothing chosen): does it do what it says?
- **Every field rule**: a required field left empty, only spaces, one character more than the maximum length.
- **Another way to the goal** of each step that failed or could not be done.

 At most `BRANCH_MAX_STEPS` extra steps (default 250) and `BRANCH_MAX_COMBOS` combinations (default 24); turn off with `BRANCH_TESTS=false`. During written steps, every screen reached also gets the UI checks and the AI screen review.

Links to other websites are not opened, but they are checked: a link whose page does not exist or whose server fails is reported as "A link does not work".

## Frontend or backend

Every bug says which side it belongs to, so it can go to the right developer. You see it as a label in the bug list on the page (which can be narrowed to one side), as the columns "Frontend or backend" and "Why frontend / backend" in the Excel file, and in the bug list and bug details of the Word file.

- **Frontend**: the part that runs in the browser. Layout and text problems, a button that does nothing, an error in the page's own program.
- **Backend**: the server and its data. The server answered with an error 500, did not answer, is slow, or has a wrong server setting.
- **Frontend (likely) / Backend (likely)**: the evidence points one way but does not prove it. The reason says what to check.
- **Not clear**: the test saw the wrong result but not which side caused it (for example the server refused what the page sent). The reason says how a developer can tell.

For a failed test step, the tool looks at the requests the server refused while that step ran: a server failure makes it a backend bug and names the request; no failed request makes it a likely frontend bug.

## UI bugs: how they are found

When **UI** is among the test types, every new screen is checked: each page, and each panel or dialog that opens on it (up to `UI_SCREENS_PER_PAGE`, default 20, per page address). Three kinds of check run:

- **Layout checks in the browser** (no AI): content cut off at the window edge (a side panel running off screen), text cut off by its box, buttons or fields covered by another element, text drawn over other text, fields sticking out of their card, side-by-side fields of different heights, low-contrast and very small text, broken images, raw values such as `undefined` or `NaN`, icon buttons with no name, fields with no label.
- **The same layout checks at phone width** (390 px), once per page. Turn off with `PHONE_CHECK=false`.
- **AI visual review**: the AI is shown a screenshot of the screen and reports what a tester would see: misalignment, inconsistent styles, wrong capitalisation, spelling mistakes, placeholder text, cut-off or confusing parts. Only bugs it is at least `AI_UI_MIN_CONFIDENCE` sure of (default 70 of 100) are kept. At most `AI_UI_REVIEW_MAX` screens per scan (default 12; each is one AI request). Turn off with `AI_UI_REVIEW=false`.

The AI also gets a short text of the earlier screens of the same app, so it can spot things that are missing or different between screens: for example a **Logic** tab that lists only 1 of the 3 fields shown on the **Fields** tab.

All bugs are written in plain, everyday words, for a reader who is not technical: what the user sees, where, why it is a problem, and what should be there instead. Technical details (error codes, addresses) come after the plain explanation.

Every UI bug is in the Excel sheet and Word report with a screenshot, the problem marked with a red box. The *Type* column says which check found it ("UI (automatic check)" or "UI (AI visual check)").

## Click timing

Set these in `.env` (milliseconds) if the site is slow:

- `CLICK_TIMEOUT_MS` (default 10000): how long to wait for a button or link to become clickable.
- `AFTER_CLICK_WAIT_MS` (default 2500): pause after every click before the next step.
- `PAGE_SETTLE_TIMEOUT_MS` (default 15000): how long to wait for a page to finish loading after a click.

## What the report contains

- URL and timestamps
- visited pages and action history
- console errors and failed HTTP responses
- screenshots and Playwright trace
- AI observations and likely issues (marked as unverified unless supported by concrete evidence)

## Project layout

```text
src/
  server.js          Express UI/API and input validation
  runner.js          Playwright scan lifecycle and evidence collection
  auth.js            Sign-in helper, 2FA code entry, TOTP generation
  ai-planner.js      AI (Gemini / OpenAI) planning and evidence-based analysis
  safety.js          URL and action policy
  report.js          HTML/JSON report writer
  excel.js           Excel issue sheet with steps to reproduce
public/
  index.html
  app.js
reports/              Generated scan artifacts
```

## Troubleshooting

- `GEMINI_API_KEY is missing` / `OPENAI_API_KEY is missing`: add the key to `.env` and save; the server restarts by itself.
- Browser missing: run `npx playwright install chromium`.
- `Target host is not allowed`: use a public staging host or enable `ALLOW_PRIVATE_TARGETS=true` only for a local authorized test setup.
- Login not detected: test with a dedicated account; implement a site-specific adapter in `auth.js`.
- AI response parse errors: try another model available to your account and inspect server logs. Do not log credentials.

## Review and test code (a project on this computer)

Switch to **Review & test code** at the top of the page.

1. **Project folder**: the full path of your clone of the repository, for example `D:\Projects\my-app`. Use **Browse…**, paste it and press Enter, or pick it under **Used before**. The folder is read by itself: it shows the branch you are on and lists the branches, including the pushed ones (`origin/…`). **Refresh branches** reads them again after someone pushes. The branches you pick and your choice of checks are remembered for next time.
2. **What to review**:
   - **My branch's changes**: what your branch added or changed compared with the branch it was made from (*Compare with*, for example `dev`). Committed and uncommitted work are both included. Use it before `git push`.
   - **A pushed branch**: a branch someone already pushed, for example a developer's `feature/…` branch. Pick it under *Branch to review* and pick the branch it was made from under *Compare with* (for example `origin/dev`). *Get the latest pushed code first* runs `git fetch` (download only). Your own branch and uncommitted work are not touched.
   - **Uncommitted changes**: only what changed since your last commit.
   - **Whole project**: every source file.
3. **Checks** (reading the code): secrets and risky code always run on this computer. *Vulnerable packages* reads `package-lock.json` and asks the npm registry (package names and versions only). *AI review* is off by default: when on, the changed code (with secrets blanked out) is sent to the AI service in `.env`.
4. **Run and test the code** (Node.js projects):
   - *Install, lint, type check, build and unit tests*: makes a temporary copy of the code (a git worktree in the system temp folder), runs `npm ci`, then the project's own `lint`, type check (`typecheck` script or `tsc --noEmit`), `build` and `test` scripts. It reports what fails, failing test names, test coverage of the changed files (jest), changed code with no new tests, and projects with no tests at all. The copy is deleted afterwards; your folder, `node_modules` and branch are never touched.
   - *AI writes and runs extra unit tests*: for up to 5 changed files the AI writes tests in the project's framework (vitest, jest, mocha or node:test), runs them, and when one fails it decides whether the code or the test is wrong. Only code bugs become findings. The tests are saved under `reports/review_<date>/generated-tests/` so they can be added to the project. Sends the changed files (secrets blanked out) to the AI service.
   - *Settings file for the tests*: optional `KEY=value` file the tests need (for example a test database). Never use production settings. The values are masked in every output and report.
   - The code runs with a clean environment: this tool's keys from `.env` are not passed to it. Only run branches from your own team: running a branch runs its code (and its packages' install scripts) on this computer.
   - Time limits: `TEST_INSTALL_TIMEOUT_MS` (default 15 minutes), `TEST_STEP_TIMEOUT_MS` (10 minutes per check), `AI_TEST_TIMEOUT_MS` (3 minutes per AI test file), `AI_TEST_MAX_FILES` (5).

The result lists each finding with severity, type, file and line, the code or test output, why it is a problem and how to fix it. Security findings are `SEC-…`, findings from running the code are `TST-…`. A *Checks run* table shows each step with the end of its output. Everything is saved as an Excel sheet (Findings, Summary, Files reviewed, Checks run, AI unit tests) and a Word report under `reports/review_<date>/`. Nothing is ever committed or pushed.

## Test frontend + backend together

Switch to **Frontend + backend** at the top of the page. For a backend branch and a frontend branch (two repositories):

1. **Backend** and **Frontend**: choose each folder (Browse…, paste, or a **Used before** button; it is read by itself), pick the **Branch to test** (a pushed `origin/…` branch, or *This folder as it is*, including uncommitted work) and what to **Compare with** (for example `origin/dev`).
   - **Settings file for the backend** (optional): `KEY=value` lines it needs to start, such as a TEST database address. Never production. The values are masked in every output and report. Leave it empty to use **dummy test settings**: the setting names are read from the branch's `.env.example` and its code; secrets get random values, outside services (email, storage, payments, webhooks) point to an address where nothing listens, and harmless example values are kept. When the backend uses MongoDB, a temporary empty MongoDB is started for the run (needs `npm install mongodb-memory-server-core` once; the MongoDB program, about 70 MB, downloads on first use). SQL databases cannot be created automatically: give a settings file with a test database. When a file is given, only the settings missing from it get dummy values. The same applies to the frontend's settings file.
   - *Start settings* (optional): the npm script that starts each app (default: `dev`, then `start`), the port, and for the frontend the name of the setting that holds the backend address (default: found automatically, for example `VITE_API_URL`, `REACT_APP_API_URL`, `NEXT_PUBLIC_API_URL`).
2. **Browser test**: an optional test account, what to check, and whether test data may be created.
3. **Checks on each side**: the same options as *Review & test code*.

What happens:
1. Each side is reviewed and tested on its own (code review, install, lint, type check, build, unit tests, optional AI tests), in a temporary copy.
2. **API match check**: the frontend's API calls (fetch / axios / `api.get(…)`) are compared with the backend's routes (Express-style routers with `app.use` mounts, NestJS decorators). It reports calls with no matching route, wrong methods, and routes the backend branch removed while the frontend still calls them.
3. Both apps are started from their copies: the backend with the settings file and a port (the one the frontend expects when possible). The frontend is pointed at it through its API address setting (passed as a variable and written to `.env.local` in the copy), and backend settings such as `CLIENT_URL` / `CORS_ORIGIN` are set to the frontend's address.
4. The browser test runs against the frontend, starting with the screens the frontend branch changed. API errors from the backend are marked *Browser test · backend API*, with the backend's error output.
5. Both apps are stopped and the copies deleted. One Excel and Word report holds every finding, prefixed `BE-` (backend), `FE-` (frontend), `API-` (match check), `WEB-` (browser test) and `RUN-` (could not start). The page also links the backend and frontend output and the browser test's own reports with screenshots.

Time limits: `BACKEND_START_TIMEOUT_MS` (3 minutes) and `FRONTEND_START_TIMEOUT_MS` (4 minutes). Node.js projects only; the browser test needs the AI key in `.env`.
#   u n i v e r s a l T e s t i n g  
 #   u n i v e r s a l T e s t i n g  
 