<p align="center"><img src="src/pages/static/logo.svg" width="56" alt=""></p>

<h1 align="center">Pravesh</h1>

<p align="center">Featherweight QR check-in for campus events, on the free Cloudflare plan.<br>
Built for <b>QUIZCON</b> at Bhaikaka University.</p>

---

Pravesh (प्रवेश, "entry") gives every registrant a personal pass link with a QR code, and lets
volunteers check people into sessions and meals from a phone browser, **once per time window**.
It is designed for a hall with no Wi-Fi and a congested mobile network.

| Part | Who | What it does |
|---|---|---|
| **Pass** `/p/<token>` | Attendees | Name and QR in one ~10 KB request. Shows "Lunch: enjoy your meal" right after a scan. Works offline once opened. |
| **Scanner** `/scan` | Volunteers | Phone camera, every scan checked by the server. Big green for OK, big red for a duplicate. |
| **Manual** `/manual` | Help desk | Laptop fallback. Loads everyone once, works with no network, syncs in the background. |
| **Dashboard** `/admin` | Organizers | Excel import, time windows, live numbers, registrants and history, mail-merge export, accounts. |

<p><img src="docs/images/dashboard.png" width="74%" alt="Dashboard overview"> <img src="docs/images/pass.png" width="24%" alt="Attendee pass"></p>

Live demo: **https://pravesh.quizcon.workers.dev** (filled with sample data).

## How it works

- **Registrations** come from a Google Form exported to Excel. The dashboard parses the file
  in the browser, maps the columns, and imports only new rows (deduplicated by email). Upload it
  again as often as you like.
- **Checkpoints** are time windows per day: breakfast, conference, quiz, lunch, high tea. A person
  can be checked in once per window. A second scan shows the original time and who scanned it.
- **The scanner is online-only** and the server decides every result. **Manual mode is
  offline-first**: check-ins are saved locally and synced. When two offline laptops check in the
  same person, the earliest check-in wins and the other is flagged on the dashboard.
- **Pass links are emailed from the organiser's own Google Workspace account** by the
  [Conference Mailer](mailer/README.md), a Google Sheet with an Apps Script that asks the site who
  still needs an email every 10 minutes, sends it, and reports back. No password is stored. A CSV
  export for any mail merge tool is the fallback.

Stack: one Cloudflare Worker (Hono, TypeScript) serving static assets and a JSON API, and a D1
(SQLite) database in APAC. Pages use vanilla TypeScript and the system font, with no frameworks.
The full spec is in [REQUIREMENTS.md](REQUIREMENTS.md).

## Deploy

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

Local development: `npm run db:migrate:local`, `npm run create-admin -- admin`, `npm run dev`.
Tests: `npm test`.

## Free-tier budget

The free plan allows 100,000 Worker requests and 10 ms of CPU per request each day, plus
5 M D1 rows read and 100 k rows written. Static files are free and do not count. Estimate for one
event day with 500 attendees and 5 checkpoints:

| Source | Requests/day |
|---|---|
| Pass page opens (500 × 5) | 2,500 |
| Pass status polls (visible tab only, back-off, stop after 10 min; ~15 per open) | 37,500 |
| Scans, including retries and duplicates | 2,700 |
| Manual sync (2 laptops, every 45 s for 12 h) | 1,900 |
| Dashboards (3 admins, 60 s poll while visible) and scanner setup | 3,000 |
| Mailer sheet (one check every 10 min, plus reporting sent emails) | 200 |
| **Total** | **≈ 48,000 (48 %)** |

D1 stays far below its limits (≈ 0.4 M rows read, ≈ 35 k rows written) because the dashboard reads
counters instead of counting tables, and every lookup uses an index. Passwords use PBKDF2-SHA256
with 50,000 iterations, which fits the 10 ms CPU limit; raise `PBKDF2_ITERATIONS` on a paid plan.

If a limit is hit on the day, upgrade to **Workers Paid ($5/month)** in the Cloudflare dashboard;
the limits lift within minutes. The dashboard shows today's approximate usage.

## License

MIT
