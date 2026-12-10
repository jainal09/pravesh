<p align="center"><img src="docs/images/hero.png" width="100%" alt="Pravesh: the organiser dashboard on a laptop, with the scanner and an attendee's pass on phones"></p>

<p align="center"><b>QR check-in for campus events that runs on Cloudflare's free plan.</b><br>
Personal passes, a phone scanner, an offline help desk and a live dashboard.<br>
Built for about 500 people in a hall with no Wi-Fi and a busy mobile network.</p>

<p align="center"><a href="https://pravesh.quizcon.workers.dev"><b>Live demo</b></a> &nbsp;·&nbsp; <a href="#deploy-it-yourself">Deploy your own</a> &nbsp;·&nbsp; <a href="REQUIREMENTS.md">The spec</a></p>

---

Pravesh (प्रवेश, "entry") was made for **QUIZCON at Bhaikaka University**: a quiz and a conference
over two days, with breakfast, morning tea, lunch and evening tea counters, each open for a set time. Every
registrant gets a personal pass link. Volunteers scan it at the door and at each counter, and a
person can check in **once per window**, so nobody eats lunch twice and nobody is turned away by
mistake.

|  |  |
|---|---|
| **21 KB** | The whole attendee pass, QR code and university logo included, in a single request |
| **Works offline** | The pass and the help desk keep working with no signal at all |
| **₹0 a month** | 500 attendees use about half of Cloudflare's free daily allowance |
| **Nothing to install** | Volunteers open a link on their own phones. No app, and no web fonts or front-end framework to download |

## One colour per event

Every event has a sign colour and a letter, like the lines on a metro map: **Q** Quiz, **C**
Conference, **B** Breakfast, **M** Morning tea, **L** Lunch, **E** Evening tea. The same colour shows on the attendee's
pass, on the sign over the volunteer's counter and on the organiser's dashboard, so everyone reads
the same thing at a glance.

## The pass

<img src="docs/images/pass.png" width="260" align="right" alt="An attendee pass: university logo, name, QR code, registration code and a coloured stripe for each event">

Each registrant gets a link to their own pass, sent from the organiser's Google account.

- A ticket with their name, a large QR code and a short **registration code** (QC-0747; volunteers type just the digits) for when a camera
  will not read the screen.
- One coloured stripe for each event they registered for, so a volunteer can see what they are
  allowed into without scanning.
- Right after a scan the pass shows the result, for example **"High tea: enjoy your meal"**.
- Once opened it is saved on the phone and opens again with no network at the venue.
- Light by default, with a dark mode behind the lightbulb button. The QR code always stays black on
  white, so it scans either way.

<br clear="right">

## The scanner

<p>
<img src="docs/images/scanner.png" width="250" alt="The scanner at the High tea counter, reading the QR on an attendee's pass">
&nbsp;
<img src="docs/images/scan-ok.png" width="250" alt="Full-screen green: Enjoy your meal, Parth Desai, High tea">
&nbsp;
<img src="docs/images/scan-err.png" width="250" alt="Full-screen red: Already had high tea, Nikhil Modi, at 15:31 by gate-2">
</p>

Volunteers log in on their own phone and pick a counter. The top of the screen becomes the sign
for that counter in its colour, with whether it is open now. When the camera reads a pass, the
whole screen answers: **green** to let them in, **red** with the time they were first checked in
for a second attempt, **amber** when the counter is closed. A short beep means OK and a low buzz
with a vibration means a problem, so a volunteer can keep their eyes on the queue.

The server makes every decision, so two volunteers at two doors can never let the same person in
twice.

## Manual check-in (help desk)

<img src="docs/images/manual.png" width="100%" alt="Manual check-in on a laptop: the High tea counter sign, a name search, and each person's status">

The help desk on a laptop. It downloads everyone once, then searches names, emails and
registration codes instantly and keeps checking people in **with no connection at all**. Check-ins
sync in the background when the network returns. If two offline laptops check in the same person,
the earlier one counts and the other is flagged on the dashboard for review.

## The dashboard

<img src="docs/images/dashboard.png" width="100%" alt="The dashboard overview: totals, registrations per event, today's windows with progress bars, and the latest check-ins">

For organisers: how many have arrived, for what, and who is still to come.

- **Overview:** totals, registrations per event, each check-in window with a progress bar in the
  event's colour, and the people who just checked in. It refreshes itself every minute.
- **Registrants:** search by name, email or registration code. Each row shows what the person
  registered for and what they have **checked in for, by day**. Open a person for their full
  form, their pass and every scan, including rejected ones.
- **Windows:** the days and the time each counter is open. A change takes effect on the next scan.
- **Import:** drop in the registration workbook, every sheet of it, as often as it changes. New
  people are added, and people whose row changed are updated. Nobody is removed.
- **Duplicates, Accounts, Data:** review flagged check-ins, add volunteers, export CSVs, and
  delete all personal data after the event.

<img src="docs/images/registrants.png" width="100%" alt="The registrants list: what each person registered for, and what they checked in for on each day">

## Pass emails

<img src="docs/images/email.png" width="100%" alt="The Email page: the Conference Mailer sheet's status and the CSV fallback">

Passes are emailed from the organiser's own Google Workspace account by the
[Conference Mailer](mailer/README.md): a Google Sheet with a small Apps Script. Every 10 minutes it
asks Pravesh who still needs an email, sends those emails and reports back, staying inside
Google's daily limit. No password is stored anywhere. If the university blocks scripts, the same
list exports as a CSV for any mail merge tool.

## On phones, and in the dark

<p>
<img src="docs/images/phone-people.png" width="240" align="left" alt="The registrants list on a phone, each person as a card">
<img src="docs/images/dark.png" width="560" alt="The dashboard and a pass in dark mode">
</p>

<br clear="left">

Every page works from a 320 px phone to a wide monitor. On a phone, the dashboard's tables turn
into cards with a label in front of each value. Anyone can switch to dark mode with the lightbulb;
each device remembers its choice.

## How it works

- **Registrations** come from an Excel workbook that the organisers keep up to date and upload
  again whenever it changes. The dashboard reads it in the browser:
  - It reads every sheet that lists people, so one sheet per event or per college works, and
    someone listed twice counts once.
  - It guesses the columns and remembers them.
  - It fixes obvious email typos (`gmail.con`).
  - It gives each person on a shared email their own pass.
  - Then it shows what will be added and updated before anything changes.
- **Checkpoints** are time windows per day: breakfast, conference, quiz, morning tea, lunch, evening tea. Organisers drag a day's windows into the order they want; the scanner, desk and Overview list them that way. A person
  can check in once per window, and a second scan shows the original time and who scanned it.
- **The scanner is online only**, and the server decides every result. **Manual check-in (the help desk laptop) works
  offline first**: check-ins are saved on the laptop and synced, and the earliest one wins.
- **The pass** is one HTML response with its styles, script, data and logo inlined. A small
  service worker keeps a copy for the venue. While it is open it checks for a new scan result,
  quickly at first and then less often, and only while the screen is on.

Stack: one Cloudflare Worker (Hono, TypeScript) serving static files and a JSON API, and a D1
(SQLite) database in APAC. Pages are plain TypeScript and CSS built with esbuild, using the fonts
already on the device. The full spec is in [REQUIREMENTS.md](REQUIREMENTS.md).

## Deploy it yourself

You need Node 20+ and a free Cloudflare account.

```bash
git clone https://github.com/jainal09/pravesh && cd pravesh && npm ci
npx wrangler login
npx wrangler d1 create pravesh --location apac   # put the printed database_id in wrangler.jsonc
npm run deploy                                    # build, apply migrations, deploy
npm run create-admin -- <username> --remote       # prints the password once
npx wrangler secret put MAILER_KEY                # optional: switches on the email sheet (mailer/README.md)
```

Open `https://pravesh.<your-subdomain>.workers.dev/login`. Pushes to `main` deploy automatically
through GitHub Actions once the API token secret is set; see [docs/deploy.md](docs/deploy.md).

To use your own branding, replace `src/pages/static/org-logo.webp` with your logo and set the
event name under **Dashboard → Data → Settings**.

Local development: `npm run db:migrate:local`, `npm run create-admin -- admin`, `npm run dev`.
Tests: `npm test`.

## Free-tier budget

The free plan allows 100,000 Worker requests and 10 ms of CPU per request each day, plus 5 M D1
rows read and 100 k rows written. Static files are free and do not count. Estimate for one event
day with 500 attendees and 5 checkpoints:

| Source | Requests/day |
|---|---|
| Pass page opens (500 × 5) | 2,500 |
| Pass status checks (only while the pass is on screen: each check is held up to 20 s until a scan, so ~3 a minute; ~8 per open) | 20,000 |
| Scans, including retries and duplicates | 2,700 |
| Manual check-in sync (2 laptops, every 45 s for 12 h) | 1,900 |
| Dashboards (3 admins, every 60 s while visible) and scanner setup | 3,000 |
| Mailer sheet (one check every 10 min, plus reporting sent emails) | 200 |
| **Total** | **≈ 31,000 (31 %)** |

D1 stays far below its limits (≈ 0.7 M rows read, ≈ 35 k rows written; a held status check reads one row every 1.5 s) because the dashboard reads
counters instead of counting tables, and every lookup uses an index. Passwords use PBKDF2-SHA256
with 50,000 iterations, which fits the 10 ms CPU limit; raise `PBKDF2_ITERATIONS` on a paid plan.

If a limit is hit on the day, upgrade to **Workers Paid ($5/month)** in the Cloudflare dashboard;
the limits lift within minutes. The dashboard shows today's approximate usage.

The screenshots use sample data: the names are made up and every email address is at example.com.

## License

MIT
