# Pravesh — Requirements

> **Pravesh** (प्रवेश, "entry") is a lightweight QR check-in platform for a university event.
> This document is the single source of truth for building it. It is written for a coding agent:
> everything agreed so far is here, and every remaining ambiguity is listed in [§12 Open questions](#12-open-questions).
>
> Status labels used below:
> - **[DECIDED]** agreed with the project owner. Build it this way.
> - **[PROPOSED]** our recommendation, not yet confirmed. Build it this way unless told otherwise, but keep it easy to change.
> - **[OPEN]** unknown. Do not guess silently; make it configurable or ask.
>
> Last updated: 2026-12-05 (v3).

## Changes since v2

v3 settles **email delivery**, now **[DECIDED]**:
- The university uses **Gmail (Google Workspace)**, and a professor offered his university account for sending.
- Sending uses a **Google Apps Script bound to a Google Sheet**, running under that account on a ~10-minute timer. It pulls not-yet-emailed registrants from a new Pravesh API, sends each person their link, and calls back to mark them emailed. See the rewritten §10.
- **Never ask for, receive or store the professor's password.**
- New API endpoints `GET /api/email/pending` and `POST /api/email/mark-sent` (API-key auth), and a dashboard **Email** panel (§6.6).
- Shipped in this repo: `integrations/gmail-apps-script/Code.gs` and the setup guide `docs/email-setup.md`.
- Distribution (§10.5): the professor gets a **"make a copy" (`/copy`) link** to a template Sheet. Anything the professor sees is branded with the generic name **"Conference Mailer"**, never "Pravesh". The menu has **Send one test email to me**, **Start sending** and **Stop sending**, and the Sheet logs who was emailed and when.
- Removed the email route from the open questions. Acceptance criteria 16–18 added.

## Changes since v1

v2 adds admin dashboard features, all **[DECIDED]**:
- **Overview section**: total registrations, plus registrations per event/checkpoint kind (quiz, conference, breakfast, lunch, high tea). See §6.0.
- **Registrants list**: names of all registered students. See §6.0.
- **Person detail**: click a name to see full info and the history of check-ins and scans. See §6.0.
- Acceptance criteria 13–15 added.

---

## 1. Context

| Item | Detail |
|---|---|
| Client | Bhaikaka University, Gokalnagar, Karamsad – 388325, Gujarat, India ([bhaikakauniv.edu.in](https://www.bhaikakauniv.edu.in/)) |
| Event | A **quiz** and a **conference**, plus meals (**breakfast**, **lunch**, **high tea**) |
| Duration | About **2–3 days** [DECIDED, approximate] |
| Attendees | About **500** [DECIDED, approximate] |
| Registration source | Google Forms. Organizers export responses to **Excel (.xlsx)** and upload them to Pravesh. There is **no** Google Forms API integration. |
| Time zone | All times shown to users are **IST (Asia/Kolkata, UTC+05:30)**. Store timestamps in UTC. |
| Venue network | **No Wi-Fi.** Everyone is on mobile data, and a crowded hall makes the cell tower slow. This drives most design decisions. |

### Goals
1. Every registrant gets a unique link by email. The link opens a page with their personal QR code.
2. Admins scan QR codes with a phone browser to check people into the quiz, the conference, and each meal.
3. Each person can claim each meal (or session entry) **once per time window**. A second scan in the same window shows a **big error**.
4. If the network fails, check-in continues on a laptop that works offline and syncs later.
5. Admins see live numbers and manage everything from one dashboard.

### Non-goals
- No public sign-up and no attendee accounts.
- No payments, certificates, seat allocation, or agenda/CMS features.
- No editing of registrations after import (see §7).

---

## 2. Components overview

| # | Component | Who uses it | Device | Network model |
|---|---|---|---|---|
| 1 | **Attendee pass page** | Attendees | Their own phone | Online, polls for scan feedback |
| 2 | **Scanner** | Admins/volunteers | Phone camera in browser | **Real-time online**, every scan validated by the server [DECIDED] |
| 3 | **Manual check-in (fallback)** | Admins | Laptop | Loads everything once, works offline, syncs in background [DECIDED] |
| 4 | **Admin dashboard** (includes Excel upload, windows, stats, email) | Admins | Laptop/phone | Online |

All four are parts of one web app, deployed on Cloudflare (see §9).

---

## 3. Component 1: Attendee pass page

**URL:** `/p/<token>` where `<token>` is a long, random, unguessable value (at least 128 bits, URL-safe base64, about 22 characters). [DECIDED: unique link per registrant instead of attaching a QR image to the email]

**Shows:**
- Attendee's **name** (large).
- Their **QR code**, rendered **client-side** from the token (no image download). Large, high contrast, with a quiet zone, readable on a dim phone screen at arm's length.
- What they are registered for (e.g. "Quiz · Conference") and, if known, their meal entitlements.
- A small status area for **live scan feedback** (see below).

**Live feedback after a scan** [DECIDED: both scanner and attendee page show feedback]
- The page polls the server for the latest scan result for this token.
- On a successful scan: show a clear success state (e.g. "Lunch ✓ checked in at 13:05").
- On a rejected scan: show the reason (e.g. "Already collected lunch at 12:41").
- **Polling budget is critical** (see §9.3). Rules:
  - Poll only while the page is **visible** (`document.visibilityState === "visible"`).
  - Start at about every **4 s**, back off (for example to 15 s, then 30 s) after a few minutes without change, and reset to fast polling when the user taps "Refresh" or the page becomes visible again.
  - Stop after a long idle period (for example 10 minutes) and show a "Tap to refresh status" button.
  - Use a tiny JSON response (`{"v":<version>,"last":{...}}`), with an `ETag`/version so an unchanged state is cheap.
- **[OPEN]** Should the page keep working offline once loaded (cache the QR so it still displays with no network)? Recommended: yes, it costs nothing because the QR is generated client-side. Cache the token and name in `localStorage` and optionally add a tiny service worker.

**QR payload** [PROPOSED]: encode the full pass URL (`https://<domain>/p/<token>`). The scanner extracts the token. Scanning with a normal phone camera then also opens the pass, which is handy. If the QR gets too dense, encode only the token.

**Weight budget:** see §8.

---

## 4. Component 2: Scanner (real-time, online)

**URL:** `/scan` (admin login required).

**Flow**
1. Admin logs in and opens the scanner.
2. Admin selects the **checkpoint** they are staffing, for example "Conference entry", "Quiz entry", "Lunch".
   - **[OPEN]** Does the admin pick the checkpoint, or is it chosen automatically from the current time window? **[PROPOSED]** The scanner pre-selects the checkpoint whose window is active now, and the admin can switch. The selected checkpoint is shown in a big, colored header so nobody scans for the wrong thing.
3. Camera opens (rear camera, `getUserMedia`). A decoder reads the QR continuously.
4. On decode, the scanner sends `POST /api/scan {token, checkpointId, deviceId, clientTime}` to the server.
5. The **server** validates and records the scan, then returns a result. The scanner shows it **immediately**:

| Result | Scanner UI | Sound |
|---|---|---|
| ✅ **OK**: registered, eligible, first scan in this window | Full-screen green, name, checkpoint, "Checked in" | **Light, short "scan complete" beep** [DECIDED] |
| ⛔ **DUPLICATE**: already scanned in this window | **BIG full-screen red error** [DECIDED], name, "Already checked in at 12:41 by <admin/device>" | Distinct error tone and vibration |
| ⛔ **NOT ELIGIBLE**: not registered for this session/meal | Full-screen red/amber, name, reason ("Not registered for quiz") | Error tone |
| ⛔ **NO ACTIVE WINDOW**: checkpoint window closed or not started | Amber, "Lunch window is 12:30–14:00" | Error tone |
| ⛔ **UNKNOWN**: token not found | Red, "Invalid pass" | Error tone |
| ⚠️ **NETWORK ERROR** | Amber banner "No connection, retrying…" and a hint to use manual check-in | None |

6. The result stays on screen for about 1.5–2 s (or until tapped), then the scanner resumes. The same token is ignored for about 3 s after a decode so one QR does not fire twice.
7. The attendee's pass page picks up the result on its next poll (§3).

**Rules**
- The server is the only authority for scanner results. The scanner does **not** cache all registrations [DECIDED: the scanner is real-time, not offline].
- Generate the beep with the Web Audio API (no audio files). Unlock audio on the first user tap.
- The camera decoder must be small. Prefer the native `BarcodeDetector` API where available, with a small fallback decoder (for example `jsQR`) loaded only when needed.
- Show a small connection/latency indicator and a scan counter for this device.
- Requests must be idempotent: send a client-generated `scanId` so a retry after a timeout never double-records.

---

## 5. Component 3: Manual check-in (offline fallback, laptop)

**URL:** `/manual` (admin login required). Used when the scanner cannot work (network too slow, camera issues).

**Behavior** [DECIDED]
- On open, it downloads **all registrations once** (about 500 rows, compact JSON, gzip) plus checkpoints, windows and existing check-ins, and stores them locally (**IndexedDB**). After that **nobody needs to refresh**, and the page keeps working with no network.
- **Search by name** (also by email, phone or registration ID if present). Search is instant, local, case- and accent-insensitive, and matches partial words.
- Select checkpoint → find person → **Check in**. Eligibility and duplicate checks run **locally** against the local data, with the same result screens and sounds as the scanner.
- A check-in is written to the **local store first**, so it never blocks the queue.
- **Background auto-sync**: periodically (for example every 30–60 s when online) push local check-ins and pull new server check-ins and registrations.
- **"Last synced: 13:05:22 (2 min ago)"** is always visible at the top, plus a count of unsynced check-ins.
- A **manual "Sync" button** at the top forces a sync now.
- Sync is a **two-way merge**: push local → server, pull server → local (scans from scanners, other laptops, new uploads).

**Duplicate semantics with the scanner** [DECIDED]
- After a manual check-in has synced, a QR scan for the same person and window shows the **duplicate error** on the scanner.
- If someone is checked in manually and then scanned **before** that sync happens, the scan is accepted. This is treated as acceptable human error, with no special handling ("you just saw that person face to face").

**Conflict rule when two offline devices check in the same person in the same window** [PROPOSED, awaiting confirmation]
- **The earliest check-in wins** (by device timestamp, server receive time as tiebreaker).
- Later ones are **not discarded**. They are stored as **flagged duplicates** and listed on the dashboard (§6.5) for review.
- Every check-in carries a client-generated UUID, so re-syncing the same item is idempotent.

**Resilience**
- Survive a tab close or laptop sleep: unsynced items persist in IndexedDB.
- Warn before closing the tab if unsynced items exist (`beforeunload`).
- Multiple laptops can run manual mode at the same time.

---

## 6. Component 4: Admin dashboard

**URL:** `/admin` (login required).

### 6.0 Overview, registrants list, person detail [DECIDED, added in v2]
This is the dashboard's landing area.

**Overview section**
- **Total registrations** (big number).
- **Registrations per event**: count registered/eligible for quiz, conference, breakfast, lunch and high tea (per day too, if eligibility is per day). Show these next to checked-in counts from §6.5, e.g. "Lunch: 412 registered · 268 checked in (day 1)".
- Counts come from cheap aggregate queries (`COUNT` grouped by kind). Refresh on load and on demand, not by fast polling.

**Registrants list**
- A table of **all registered students' names**, with email, institution (if mapped) and small tags for what each person is registered for (Quiz, Conference, meals).
- Instant search/filter by name or email, filter by event ("registered for quiz", "never checked in"), and sort by name or import time.
- Load the whole list once (about 500 rows) and filter client-side. Paginate or virtualize if it gets large.

**Person detail (click a name)**
- Clicking a name opens that person's detail view (a page or side panel with its own URL, e.g. `/admin/people/<id>`).
- **More info**: every imported field (including extra Excel columns kept in `extra_json`), registrations and meal eligibility, pass link ("copy link", "show QR"), emailed status/time, and which upload imported them.
- **History of check-ins and scans**: a chronological list of **every** attempt for this person, not only successful ones: time (IST), checkpoint/window, result (`ok`, `duplicate`, `not eligible`, `no active window`, `flagged duplicate`, `undone`), source (scanner/manual), admin and device. Rejected scans must therefore be logged too (see the schema note below).
- Undo a mistaken check-in from here (§6.5).

Schema note: to show rejected attempts, record every scan attempt. Either add rejected statuses to `checkins.status` (`rejected_duplicate`, `rejected_not_eligible`, `rejected_no_window`), which must not count toward the "one ok per window" index, or add a separate `scan_log` table. Each rejected scan costs one D1 row write, which is fine within the 100k/day limit.

### 6.1 Authentication [DECIDED]
- **Username + password** accounts that **we create** for the organizers. No self sign-up, no OAuth, nothing fancy. Use standard, documented practice:
  - Passwords hashed with a slow KDF available in Workers (**PBKDF2-SHA256 via WebCrypto**, per-user random salt; pick an iteration count that fits the CPU limit in §9.3 and document it).
  - On login, issue a random session ID in an **`HttpOnly; Secure; SameSite=Lax` cookie**. Store the session server-side (D1) with an expiry (for example 3 days, long enough to cover the event).
  - Rate-limit login attempts per username/IP.
  - CSRF: `SameSite` cookie plus an origin check on state-changing requests.
- Accounts are created with a CLI/script (for example `npm run create-admin -- <username>`) or by a super-admin on the dashboard. **[OPEN]** How many accounts, and is a super-admin role needed? [PROPOSED] Two roles: `admin` (everything) and `volunteer` (scanner + manual check-in only).
- Logout and "log out all sessions" for an account.

### 6.2 Excel upload (registration import) [DECIDED]
Lives **inside** the admin dashboard.

- Organizers repeatedly download the **full** Google Forms export and upload it again, **until the last minute**.
- Each upload: **index only new rows** and **skip rows that already exist**. **Dedupe key: email** (normalized: trimmed, lowercased). [PROPOSED key, DECIDED behavior]
- **Edits are never handled.** Organizers will not edit form responses after registration starts, so an existing row is never updated. [DECIDED]
- **Parse the file in the browser** (e.g. SheetJS loaded only on this page). Send compact JSON rows to the server. Do not parse .xlsx in the Worker, because of the CPU limit (§9.3).
- **Flexible column mapping** (the real Excel columns are not known yet):
  - After choosing a file, show its header row. The admin maps columns to Pravesh fields: `name` (required), `email` (required, dedupe key), `phone`, `institution`, `registered_quiz`, `registered_conference`, `meal_breakfast`, `meal_lunch`, `meal_high_tea`, plus any extras kept as raw JSON.
  - Guess the mapping automatically from header names. Remember the last mapping and reuse it next time.
  - Support "Yes/No", "TRUE/FALSE", checkbox-list cells (e.g. a single "Which events?" column containing "Quiz, Conference"), and blank = no. Make this mapping configurable per field.
- **Preview before commit**: "312 rows in file · 287 already imported · **25 new** · 2 invalid (missing email)". Show invalid rows with reasons. Then the admin clicks **Import**.
- Duplicate emails *within one file*: keep the first, report the rest.
- Each new registrant gets a fresh `token` at import time.
- Keep an upload log (who, when, file name, counts).

### 6.3 Checkpoints and time windows [DECIDED]
- Admins **set the time windows** for breakfast, lunch and high tea (and for quiz/conference entry) on the dashboard.
- Data model: an **event day** has **checkpoints** (kind: `quiz`, `conference`, `breakfast`, `lunch`, `high_tea`), and each checkpoint has a **window** (`start`, `end`, in IST on that day).
- A scan at checkpoint X is valid only if **now** is inside one of X's windows. "Once per window" means one successful check-in per person per window.
- **[OPEN]** Multi-day: is there one window per meal **per day** (lunch day 1, lunch day 2, …)? [PROPOSED] Yes, windows are per day, so lunch on day 2 is a new window.
- **[OPEN]** Quiz/conference entry: once per **day** or once per **event**? Are there time windows for entry, or just "open all day"? [PROPOSED] Per day, with a window covering the whole day by default.
- Editing a window while the event is running must take effect for the next scan.

### 6.4 Eligibility [DECIDED: per person, from Excel]
- A person can be scanned at a checkpoint only if they are **registered** for it:
  - `quiz` → `registered_quiz`
  - `conference` → `registered_conference`
  - meals → `meal_breakfast` / `meal_lunch` / `meal_high_tea`
- **[OPEN]** The Excel sheet is not available yet, so it is unknown whether meals are per person or everyone gets everything. Model eligibility **per person** and allow a **global override** per checkpoint ("everyone eligible") so either case works.
- **[OPEN]** Per-day eligibility (e.g. registered for day 1 only)? Keep the model extensible (an eligibility table keyed by person + checkpoint kind + optional day).

### 6.5 Live stats and duplicates
- Per checkpoint/window: eligible count, checked-in count, percentage, last 20 check-ins (name, time, device/admin, source scanner/manual).
- Totals: registrants, emailed vs not emailed, never checked in.
- **Flagged duplicates list** (from offline conflicts, §5): person, window, winning check-in, losing check-ins, devices. Admin can mark one as reviewed.
- Search a person → see their pass link, registrations, eligibility, and full check-in history. Admin can **undo** a mistaken check-in (soft delete, audited).
- Stats refresh on demand or with a slow poll (30 s+). Do not burn the request budget.

### 6.6 Email panel (see §10) [DECIDED, updated in v3]
- Status: total registrants, emailed, **pending** (not yet emailed), and the time of the last Apps Script run (the last call to `/api/email/pending`).
- **Email API key**: generate/rotate the shared secret the Apps Script uses. Show it once at creation and store only a hash.
- Per person: emailed yes/no and time, "copy pass link", "show QR" (for help-desk cases), and **"Resend"**, which clears `emailed_at` so the next run emails them again.
- **Backup**: "Export for mail merge" (CSV `name, email, pass_url`, pending only or everyone), plus "Mark these as emailed", in case the script cannot be used.

### 6.7 Data export
- CSV export of all registrations and all check-ins (for the organizers' records).

---

## 7. Data and business rules (summary)

| Rule | Status |
|---|---|
| One registrant = one email = one token = one QR | DECIDED (email as key is PROPOSED) |
| Re-uploads only add new rows; existing rows are never updated | DECIDED |
| One successful check-in per person per checkpoint window | DECIDED |
| Duplicate in the same window → big error on scanner | DECIDED |
| Not registered/not eligible → rejected with reason | DECIDED |
| Scanner is online and server-validated | DECIDED |
| Manual mode is offline-first and syncs in the background, with last-sync time and a Sync button | DECIDED |
| After sync, scans see manual check-ins as duplicates; before sync, double check-in is accepted human error | DECIDED |
| Offline conflict: earliest wins, others flagged on dashboard | PROPOSED |
| All check-ins are kept (audit trail); undo is a soft delete | PROPOSED |

### Suggested schema (D1 / SQLite)

```sql
admins(id, username UNIQUE, pass_hash, salt, iterations, role, created_at)
sessions(id PRIMARY KEY, admin_id, expires_at, created_at)
attendees(id, email UNIQUE, name, phone, institution, token UNIQUE, extra_json,
          upload_id, emailed_at, created_at)
eligibility(attendee_id, kind, day NULL, PRIMARY KEY(attendee_id, kind, day))
event_days(id, date)
checkpoints(id, day_id, kind, label, start_at, end_at, everyone_eligible INTEGER DEFAULT 0)
checkins(id TEXT PRIMARY KEY /* client UUID */, attendee_id, checkpoint_id,
         source /* 'scan'|'manual' */, device_id, admin_id,
         client_time, server_time, status /* 'ok'|'duplicate_flagged'|'undone' */)
-- Unique "winning" check-in per person per window:
CREATE UNIQUE INDEX one_ok_per_window ON checkins(attendee_id, checkpoint_id) WHERE status='ok';
uploads(id, admin_id, filename, total, new_rows, skipped, invalid, created_at)
column_mappings(id, mapping_json, updated_at)
api_keys(id, name /* e.g. 'gmail-apps-script' */, key_hash, created_at, last_used_at, revoked_at)
email_runs(id, kind /* 'pending'|'mark-sent' */, count, created_at)
```

Index everything used in lookups (`attendees.token`, `attendees.email`, `checkins(attendee_id, checkpoint_id)`) to keep D1 **rows read** low (§9.3).

### Suggested API

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/api/pass/:token` | none (token is the secret) | Name, registrations, QR payload |
| GET | `/api/pass/:token/status?v=` | none | Latest scan result (tiny; supports unchanged response) |
| POST | `/api/login`, `/api/logout` | — | Session cookie |
| GET | `/api/checkpoints?active=1` | admin | Checkpoints + windows |
| POST | `/api/scan` | admin | `{scanId, token, checkpointId, deviceId, clientTime}` → result |
| GET | `/api/admin/overview` | admin | Total + per-event registration and check-in counts |
| GET | `/api/admin/people`, `/api/admin/people/:id` | admin | Registrants list; person detail + full scan history |
| GET | `/api/manual/bootstrap` | admin | All attendees + eligibility + checkpoints + check-ins (compact) |
| GET | `/api/email/pending?limit=` | API key | Not-yet-emailed people `{id,name,email,pass_url}` |
| POST | `/api/email/mark-sent` | API key | `{ids:[...]}` → set `emailed_at` (idempotent) |
| POST | `/api/manual/sync` | admin | `{since, checkins:[...]}` → `{accepted, flagged, serverCheckins, newAttendees, serverTime}` |
| POST | `/api/upload/preview`, `/api/upload/commit` | admin | Import rows (JSON from client-side parse) |
| CRUD | `/api/admin/...` | admin | Windows, stats, duplicates, exports, accounts |

---

## 8. Performance and weight budget (hard requirements)

The venue has **no Wi-Fi and congested mobile data**. Treat every byte as expensive.

| Page | Budget (compressed, first load) |
|---|---|
| Attendee pass `/p/<token>` | **≤ 30 KB total** (HTML + CSS + JS incl. QR generator), 1 API call |
| Scanner `/scan` | **≤ 60 KB** excluding a lazily loaded fallback decoder |
| Manual `/manual` | ≤ 80 KB app + bootstrap data (500 rows should be well under 50 KB gzipped) |
| Admin | Lighter is better. SheetJS is loaded only on the upload page. |

- **No heavy frameworks** on attendee/scanner pages. Use vanilla JS, Preact or similar. No UI kits, no icon fonts, **no web fonts** (system font stack), no images except the inline SVG logo.
- Static assets are served from Cloudflare's edge with long-cache hashed filenames.
- Must work on low-end Android Chrome and iOS Safari, and on a slow-3G throttled connection: the pass page should be usable within about 3 s.
- Large tap targets, high contrast, readable outdoors.

---

## 9. Tech stack and deployment

### 9.1 Stack [DECIDED: free Cloudflare only]
- **Cloudflare Workers** (with static assets) or **Cloudflare Pages + Pages Functions**: one deploy for UI + API.
- **Cloudflare D1** (SQLite) as the database, created with location hint **`apac`** (closest to Gujarat, India).
- **R2** optional (e.g. to archive uploaded Excel files). Not required.
- TypeScript. Minimal dependencies. `wrangler` for local dev, migrations, and deploy.
- No paid services anywhere on the critical path.

### 9.2 Deployment notes
- The project owner runs `wrangler login` and the deploy themselves. Provide exact copy-paste commands in the README.
- D1 migrations live in `migrations/`. A seed script creates the first admin.
- **[OPEN] Domain/URL**: a `*.workers.dev`/`*.pages.dev` URL, or a custom domain/subdomain (e.g. `pravesh.<something>` or a university subdomain)? The pass URL goes into emails, so decide before sending.

### 9.3 Free-tier limits (verified 2026-12-05, re-check before the event)

| Resource | Free limit | Source |
|---|---|---|
| Worker requests | **100,000 / day** (resets 00:00 UTC = 05:30 IST) | [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) |
| Worker CPU time | **10 ms per request** | same |
| Static asset requests | Free and unlimited | same |
| D1 rows read | **5,000,000 / day** | [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) |
| D1 rows written | **100,000 / day** | same |
| D1 storage | 5 GB total | same |
| Enforcement | Since **2026-09-01**, D1 queries **error out** after the daily limit until reset | [Changelog](https://developers.cloudflare.com/changelog/post/2026-09-01-d1-free-tier-limit-enforcement/) |

**Design implications (must follow):**
1. **Attendee polling is the biggest request risk.** 500 people polling every 3 s for 10 minutes is about 100,000 requests, the whole daily budget. Follow the visibility, backoff and stop rules in §3. Consider making the status endpoint skip D1 when nothing changed (e.g. a per-token "last changed" version cached in the Workers Cache API).
2. **10 ms CPU**: parse Excel **in the browser**. Benchmark PBKDF2 iterations for login so it fits. Keep each handler trivial.
3. Every query must use an index. Avoid full scans (D1 counts scanned rows as reads).
4. Add a small **usage panel** on the dashboard (approximate request/scan counts today) and document what to do if the limit is hit (the Workers Paid plan is $5/month and lifts the limits within minutes).

---

## 10. Email delivery [DECIDED in v3]

**Decision**: the university uses **Gmail (Google Workspace)**. Emails go out **from a professor's university Gmail account** through **Google Apps Script**. Each email contains the person's name and their **pass link** (not a QR image).

> 🔒 **Never ask for, receive, or store the professor's password** (or any Google password) anywhere: not in code, config, the database or chat. The professor authorizes the script himself through Google's own consent screen.

### 10.1 How it works
1. The professor (or someone signed in as him) creates a Google Sheet under his university account and pastes the script from `integrations/gmail-apps-script/Code.gs` (shipped in this repo).
2. A **time-driven trigger runs every ~10 minutes**.
3. Each run calls `GET /api/email/pending?limit=N` on Pravesh, authenticated with a **shared secret API key** (`Authorization: Bearer <key>`), and receives `{people:[{id, name, email, pass_url}]}` for registrants with `emailed_at IS NULL`.
4. For each person it sends the email with `GmailApp.sendEmail` (plain text + simple HTML; optional display name and reply-to).
5. It then calls `POST /api/email/mark-sent {ids:[...]}`, and Pravesh sets `emailed_at` for those people.

### 10.2 No duplicate emails (idempotency)
- The script records every send in a **"Sent" tab** in the Sheet *before* confirming to Pravesh, and skips anyone already listed there. If the callback fails, the next run re-confirms instead of re-sending.
- `mark-sent` is idempotent (setting `emailed_at` again is a no-op that keeps the first time).
- `LockService` prevents two runs from overlapping.
- The script checks `MailApp.getRemainingDailyQuota()` and stops before the limit, keeping a small margin for the account's normal mail.

### 10.3 Limits
- Google Workspace accounts can send to **1,500 recipients/day** through Apps Script (consumer Gmail: 100). Script runs are capped at 6 minutes each, and triggers at 6 hours/day total on Workspace. Source: [Apps Script quotas](https://developers.google.com/apps-script/guides/services/quotas), checked 2026-12-05. About 500 registrants fits comfortably, including late re-uploads.
- Each run costs 1–2 Worker requests, which is negligible against the free plan.

### 10.4 Pravesh-side requirements
- `GET /api/email/pending` and `POST /api/email/mark-sent` accept **only** the API key (no session cookie). Compare keys in constant time, store only a hash, and allow rotation from the dashboard (§6.6).
- `pass_url` is built server-side from the configured public base URL.
- Log each call (time, count) so the dashboard can show "last run".

### 10.5 Distribution to the professor [DECIDED]
- **Generic branding**: everything the professor or the university sees (Sheet title, menu, toasts, tab names, script name, email text) says **"Conference Mailer"** or the event name. Never say "Pravesh" there.
- The organizer prepares **one template Sheet** with the bound script and a filled **Settings** tab (Server URL, API key, Event name, Sender name, Reply-to). Settings live in a tab, not Script Properties, so they survive "Make a copy". The template is shared **only** with the professor's address (access Restricted), because it contains the API key. Rotate the key after the event.
- The professor receives the template's **`/copy` link**, clicks **Make a copy**, and the copy runs under his own account.
- Menu **"Conference Mailer"**:
  - **1. Send one test email to me**: the first click triggers Google's authorization. Always do this first.
  - **2. Start sending**: installs the 10-minute time trigger and sends the first batch immediately.
  - **Stop sending**: removes the trigger.
  - Send pending emails now (manual run).
- **Sent log** tab: who was emailed, when, and whether the server confirmed it.
- **Expected friction**: Google shows a **"Google hasn't verified this app"** screen. The professor clicks **Advanced → Go to Conference Mailer (unsafe)**, which is normal for a private script. **Risk**: the university's Workspace admin may block unverified Apps Script or restrict scopes. Then fall back per §10.6, or ask IT to allow it.

**Shipped in this repo**
- `integrations/gmail-apps-script/Code.gs`: the script.
- `docs/email-setup.md`: setup guide. Part A is for the organizer (prepare the template + `/copy` link). Part B is a short non-technical guide for the professor.

### 10.6 Fallbacks (only if Apps Script cannot be used)
1. **Google app password + SMTP from a Worker** (Cloudflare `connect()` TCP sockets to `smtp.gmail.com`). Use this only if Apps Script is blocked by the university's Workspace admin. It requires 2-Step Verification on the account. Store the **app password** (never the real password) as an encrypted Worker secret, and make it revocable.
2. **CSV mail merge** export from the dashboard (§6.6).
3. A transactional service on a university subdomain (Resend/Brevo) needs IT DNS changes and is not planned.

Keep sending behind a small interface (`EmailSender`) so the route can be switched without touching the rest of the app.

---

## 11. Repository, branding, docs and UI quality

- **Repo:** `github.com/jainal09/pravesh`, **public, open source** (license **[PROPOSED]**: MIT).
- **Logo:** a simple, original SVG mark (works as favicon and at 16 px). Something that reads as "entry/gate" or "पर" without clichés.
- **Docs:** a short, polished README: what it is, a screenshot/GIF, a 5-step deploy guide, and a link to this file. Keep it brief and well formatted.
- **UI must not look AI-generated or "vibe-coded"** [DECIDED]. Concretely:
  - No purple-to-blue gradients, glassmorphism, emoji-sprinkled headings, generic hero sections, oversized rounded cards everywhere, or stock "SaaS dashboard" templates.
  - A restrained, deliberate visual identity: one accent color, a strong type scale with the system font, clear hierarchy, tight spacing, purposeful color only for status (green ok / red error / amber warning).
  - Feels like a tool built for the venue: big, glanceable states on the scanner, dense but calm tables on the dashboard.
  - Copy is short and human ("Already had lunch at 12:41"), not marketing speak.
- Accessibility: color is never the only signal (icons plus text), and status screens are readable from about 1 m away.

---

## 12. Open questions

These are unresolved. Make each one configurable, or ask before hard-coding.

| # | Question | Current assumption |
|---|---|---|
| 1 | **Scan mode**: does the admin pick the checkpoint (e.g. "Lunch"), or is it chosen automatically from the current time? | Auto-preselect the active window; admin can switch |
| 2 | **Meal eligibility**: per person from Excel, or everyone gets every meal? | Per-person model + "everyone eligible" override per checkpoint |
| 3 | **Excel columns**: exact headers and value formats are unknown until the file arrives | Flexible column mapping UI (§6.2) |
| 4 | **Offline conflict rule**: earliest wins, later flagged on dashboard. Confirm? | Earliest wins, flagged |
| 5 | **Quiz/conference entry**: once per day or once per event? Do they have time windows? | Once per day, all-day window by default |
| 6 | **Multi-day**: separate meal windows per day? | Yes, per day |
| 7 | **Exact event dates** and day count (2 or 3) | Configurable event days |
| 8 | **Admin accounts**: how many, and do volunteers need a restricted role? | `admin` + `volunteer` roles |
| 9 | **Attendee page offline**: should the QR still show with no network once loaded? | Yes (localStorage + optional service worker) |
| 10 | **Domain/URL** for pass links | `workers.dev` until decided |
| 11 | **Dedupe key**: is email always present and unique per person? Could siblings share an email? | Email, normalized |
| 12 | **Data retention/privacy** after the event: delete personal data after N days? | Provide an "export then purge" admin action |
| 13 | **Walk-ins / on-the-spot registration**: should admins be able to add a person manually? | Not in scope unless asked; easy to add |
| 14 | **Undo / re-entry**: can an admin override a duplicate (e.g. a second lunch plate is allowed)? | Undo only, no override |

---

## 13. Acceptance criteria (definition of done)

1. Uploading the same Excel twice imports **0** new rows the second time. Uploading a file with 10 extra rows imports exactly those 10.
2. A pass link opens on slow 3G in about 3 s and shows name + scannable QR, within the 30 KB budget.
3. Scanning an eligible pass inside an active window returns green + beep in about 1 s on a decent connection, and the pass page shows the success within one poll cycle.
4. Scanning the same pass again in the same window shows the **big red duplicate** error with the original time.
5. Scanning for a checkpoint the person isn't registered for shows "not eligible" with the reason.
6. With the laptop offline, manual check-ins work instantly, persist across a reload, and sync automatically when back online. The last-sync time updates. A later scan in the same window shows duplicate.
7. Two offline laptops checking in the same person → after sync, one `ok` check-in (earliest) and one flagged duplicate visible on the dashboard.
8. Admin can set/edit windows, and the change applies to the next scan.
9. CSV export contains only not-yet-emailed registrants, and "mark as emailed" excludes them next time.
10. Passwords are hashed with PBKDF2 + salt, sessions are `HttpOnly` cookies, and there is no sign-up route.
11. A simulated day (500 attendees, 5 checkpoints, typical polling) stays well under 100k Worker requests and the D1 limits. Include the estimate in the README.
12. Everything runs on the Cloudflare free plan with D1 in `apac`.
13. The overview shows the total registrations and per-event counts (quiz, conference, each meal), and these match the imported data.
14. The registrants list shows every registered name and filters instantly by name.
15. Clicking a name shows that person's full info and a complete history of check-ins **and** rejected scans, with time, checkpoint, result, source and admin.
16. With the Apps Script running, a newly uploaded registrant receives their pass email from the professor's account within about 10 minutes and shows as "emailed" on the dashboard.
17. Re-running the script, or a failed `mark-sent` callback, never sends a second email to the same person.
18. `/api/email/*` rejects requests without a valid API key. No Google password is stored anywhere in the system.
