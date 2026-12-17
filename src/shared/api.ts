// The API contract between the Worker and the browser. Both sides import these types.
// All times are UTC epoch ms; the UI shows them in IST. Errors: non-2xx with { error: string }.
// State-changing requests must be same-origin (Origin header is checked).

import type { Kind, LastScan, ResultCode } from './core';

export type Role = 'admin' | 'volunteer';

// ---------- Auth ----------
// POST /api/login        LoginRequest -> Me (sets HttpOnly cookie pv_s)
// POST /api/logout       -> { ok: true }
// POST /api/logout-all   -> { ok: true }    (every session of the current account)
// GET  /api/me           -> Me              (401 if not logged in)
// POST /api/me/password  { current, next } -> { ok: true }
export interface LoginRequest { username: string; password: string }
export interface Me { username: string; role: Role; super: boolean /* may delete days and windows, delete all data, manage accounts */; eventName: string }

// ---------- Checkpoints (any logged-in user) ----------
// GET /api/checkpoints -> CheckpointsResponse
export interface Day { id: number; date: string /* YYYY-MM-DD IST */; label: string }
export interface Checkpoint {
  id: number;
  dayId: number;
  kind: Kind;
  label: string;
  start: number;
  end: number;
  everyone: boolean; // everyone eligible, ignoring per-person registration
  forKind: Kind | null; // else people registered for this event instead of `kind` (meals on the quiz day)
  forCol: string | null; // and only people whose sheet column forCol is forVal (Quiz Category = Junior Quiz)
  forVal: string | null;
  tagline: string | null; // shown on the attendee's pass after a successful scan here
  pos: number; // place in its day as arranged on the Windows page; 0 = not arranged (by time). See windowOrder.
}
export interface CheckpointsResponse {
  now: number; days: Day[]; checkpoints: Checkpoint[];
  practiceAt: number | null; // the practice clock: test passes are checked as if it were this time
  practiceCp: number | null; // the window the practice clock was set to
}

// ---------- Scanner ----------
// POST /api/scan ScanRequest -> ScanResponse
// 401 = log in again, 409 = checkpoint deleted (reload list). Same scanId => same answer (idempotent).
// Send token (from the QR) or code (registration code typed in); token wins if both are present.
export interface ScanRequest {
  scanId: string; // client UUID, reuse it on retry
  token?: string; // pass token extracted from the QR, or
  code?: number; // the registration code typed by hand (the attendee id)
  checkpointId: number;
  deviceId: string;
  clientTime: number;
}
export interface ScanResponse {
  result: ResultCode;
  name?: string;
  checkpointId: number;
  kind: Kind;
  label: string;
  at?: number; // duplicate: time of the original check-in
  by?: string; // duplicate: admin username or device of the original check-in
  start?: number; // no_window: window start
  end?: number; // no_window: window end
  forKind?: Kind; // not_eligible: the window is for people registered for this event
  forVal?: string; // not_eligible: the window is only for this sheet value ("Junior Quiz")
  serverTime: number;
  replay?: boolean; // true when this scanId was already recorded
}

// ---------- Attendee pass ----------
// GET /p/:token -> HTML. The data is inlined as
//   <script id="pv-data" type="application/json">PassData</script>
// GET /api/pass/:token/status?v=<n> -> PassStatus. When v equals the current version the body is just { v }.
// Unknown token -> 404.
export interface PassData {
  token: string;
  test?: boolean; // a test pass, for practice
  id: number; // shown as the registration code (regCode)
  name: string;
  institution: string | null; // college, as imported
  regs: number; // registration bitmask (KIND_BIT)
  meals?: Partial<Record<Kind, string[]>>; // meals this person has on some days only: those dates (YYYY-MM-DD), [] = none
  eventName: string;
  passUrl: string; // what the QR encodes
  v: number;
  last: LastScan | null;
}
export interface PassStatus { v: number; last?: LastScan | null }

// ---------- Manual check-in (offline laptop) ----------
// GET  /api/manual/bootstrap                 -> ManualPull (full: true)
// POST /api/manual/sync ManualSyncRequest    -> ManualSyncResponse
// Attendee row:  [id, name, email, phone, institution, eligMask]   eligMask = day-independent eligibility (KIND_BIT)
// Elig row:      [attendeeId, kindBit, dayId]                      day-specific eligibility (rare)
// Check-in row:  [id, attendeeId, checkpointId, status, time, source]
//   status: 0 ok, 1 duplicate_flagged, 2 undone; source: 0 scan, 1 manual; time = client time if known, else server time
// Attendee rows may carry two more: flags (1 cancelled, 2 test pass), and the sheet values that
// windows ask for ({ "Quiz Category": "Junior Quiz" }, only the columns some window uses).
export type AttendeeRow = [number, string, string, string, string, number, number?, Record<string, string>?];
export type EligRow = [number, number, number];
export type CheckinRow = [string, number, number, 0 | 1 | 2, number, 0 | 1];
export interface ManualPull {
  serverTime: number; // use as the next `since`
  full: boolean; // true for bootstrap: replace local data
  attendees: AttendeeRow[]; // all (bootstrap) or id > lastAttendeeId (sync)
  elig: EligRow[];
  checkins: CheckinRow[]; // all (bootstrap) or updated since `since` (sync)
  days: Day[];
  checkpoints: Checkpoint[];
  practiceAt?: number | null; // the practice clock (see CheckpointsResponse)
  epoch?: string; // which copy of the data (always sent); a new one after the data is wiped, and the desk downloads afresh
}
export interface ManualItem {
  id: string; // client UUID
  type: 'checkin' | 'attempt'; // attempt = a rejected try, kept for the person's history
  attendeeId: number;
  checkpointId: number;
  clientTime: number;
  deviceId: string;
  result?: 'duplicate' | 'not_eligible' | 'no_window'; // attempts only
}
// epoch: the copy the desk downloaded; if it is not the server's, its items are refused and it downloads afresh.
export interface ManualSyncRequest { since: number; lastAttendeeId: number; items: ManualItem[] /* max 200 */; epoch?: string }
export interface ManualSyncResponse extends ManualPull {
  // ok = winning check-in; duplicate_flagged = someone else checked them in earlier (shown on dashboard);
  // recorded = attempt stored; rejected = unknown attendee/checkpoint (drop it locally).
  results: { id: string; status: 'ok' | 'duplicate_flagged' | 'recorded' | 'rejected' }[];
}

// ---------- Admin (role admin) ----------
// GET /api/admin/stats -> Stats
export interface WindowStat {
  id: number; dayId: number; date: string; kind: Kind; label: string;
  start: number; end: number; everyone: boolean; forKind: Kind | null; forCol: string | null; forVal: string | null;
  eligible: number; // registered (or everyone) for this window
  ok: number; // checked in
}
export interface RecentCheckin {
  id: string; attendeeId: number; name: string; checkpointId: number; kind: Kind; label: string;
  time: number; source: 'scan' | 'manual'; by: string; // admin username, or device id
  test?: boolean; // a test pass
}
// req: every request; the others are parts of it (the rest of req is logins, the scanner's window list, page loads).
export interface Usage { day: string /* UTC date */; req: number; pass: number; poll: number; scan: number; sync: number; dash: number; mail: number }
export interface Stats {
  now: number;
  eventName: string;
  total: number; // registrations
  emailed: number;
  checkedInPeople: number; // people with at least one check-in
  byHand: number; // of total, added by hand on the dashboard
  cancelled: number; // not in total
  flagged: number; // unreviewed duplicate_flagged check-ins
  registered: Record<Kind, number>; // registrations per event, from the Excel import
  windows: WindowStat[]; // sorted by start
  recent: RecentCheckin[]; // latest 20 overall
  usage: Usage;
}
// GET /api/admin/checkpoints/:id/recent -> { recent: RecentCheckin[] }   (latest 20 for one window)

// Days and windows
// POST   /api/admin/days                 { date, label }  -> Day
// PUT    /api/admin/days/:id             { label }        -> Day
// DELETE /api/admin/days/:id             -> { ok }  (409 if any check-ins exist on that day)
// POST   /api/admin/days/:id/template    { kinds?: Kind[] } -> { checkpoints: Checkpoint[] }  adds default windows
// PUT    /api/admin/days/:id/order       { ids: windowId[] } -> { ok }  every window of the day, in the order to show them
//        for that day (all five, or only the kinds listed); kinds that already have a window are skipped
// POST   /api/admin/checkpoints          CheckpointInput -> Checkpoint
// PUT    /api/admin/checkpoints/:id      CheckpointInput -> Checkpoint
// DELETE /api/admin/checkpoints/:id      -> { ok }  (409 if it has check-ins)
export interface CheckpointInput {
  dayId: number; kind: Kind; label: string;
  startTime: string; endTime: string; // "HH:MM" IST on that day
  everyone: boolean;
  forKind?: Kind | null; // let in people registered for this event instead of `kind`
  forCol?: string | null; // and only those whose sheet column forCol is forVal
  forVal?: string | null;
  tagline?: string | null; // up to 300 characters
}

// Registrants
// GET /api/admin/registrants?q=&event=<kind>&college=&status=<RegistrantStatus>&f.<column>=<value>&page=<1..>
//     -> RegistrantPage   (50 per page). All filters combine.
//     q matches name or email, or a registration code ("0123", "#123"). f.<column> matches a sheet column exactly.
//     source=sheet|hand: from the registration sheet, or added by hand on the dashboard.
//     at=<checkpointId>: checked in at that window. Cancelled people are left out unless status=cancelled.
//     sort=name|email|college|registered|emailed|checked_in, with "-" in front for the other way (default name).
//     Ascending puts empty emails and colleges last, conference-only before quiz, and "not yet" first.
// GET /api/admin/registrants/facets -> RegistrantFacets
export interface RegistrantSummary {
  id: number; name: string; email: string; institution: string | null; regs: number;
  byHand: boolean; // added on the dashboard, not from the sheet
  cancelled: boolean;
  checkedIn: boolean; emailed: boolean;
  passGiven: boolean; // no usable email, pass given another way
  checkins: CheckinTag[]; // what they checked in for, by day then time
}
/** One check-in in the registrants list: "Lunch on Day 1 at 12:41". */
export interface CheckinTag { day: string /* day label, or the date */; kind: Kind; label: string; at: number }
export interface RegistrantPage { page: number; pageSize: number; total: number; rows: RegistrantSummary[] }
/** Ways to narrow the registrants list, from the data itself: colleges, and sheet columns with a few values. */
export interface RegistrantFacets {
  colleges: { value: string; n: number }[];
  categories: { column: string; values: { value: string; n: number }[] }[]; // e.g. Batch, Quiz Category
}
// held: waiting for Send new emails; queued: in the mailer's queue (goes out on the sheet's next run)
export type RegistrantStatus = 'in' | 'out' | 'no_email' | 'not_emailed' | 'cancelled' | 'held' | 'queued';
// POST /api/admin/registrants/:id/cancel { reason? } -> { ok }   the pass stops working; they leave every count
// POST /api/admin/registrants/:id/restore           -> { ok }
// GET  /api/admin/registrants.csv?<the list filters> -> text/csv   the list as shown, every page
// GET  /api/admin/export.csv?layout=person|log&days=<ids>&who=all|in|out&cols=times,count,contact,type
//      &include=ok,away,dup,undone&test=1&cancelled=1&deleted=1   (&count=1 -> { rows })
//      The Data page's export with choices. person: one row per person (who: everyone, checked in at the chosen
//      days, or not). log: one row per record (ok: check-ins; away: turned away at a window; dup: duplicates;
//      undone: undone check-ins). Test passes, cancelled people and deleted days/windows only when asked for.
// GET  /api/admin/export/attendance.csv              -> text/csv   one row per person, one column per window
// DELETE /api/admin/days/:id, DELETE /api/admin/checkpoints/:id -> { ok }   super admins only: hidden, not
//      removed; their check-ins stay but stop counting. POST .../:id/restore brings them back.
// GET  /api/admin/deleted -> DeletedWindows
export interface DeletedWindows {
  days: { id: number; date: string; label: string; deletedAt: number; windows: number; checkins: number }[];
  windows: { id: number; kind: Kind; label: string; day: string; date: string; deletedAt: number; checkins: number }[]; // deleted on their own
}
// POST /api/admin/registrants  NewPerson -> { person: AddedPerson }
//      409 { error, matches } when someone like this is already registered; send confirm: true to add anyway
//      (not possible when the same name and email are already there).
export interface NewPerson {
  name: string; email?: string; phone?: string; institution?: string;
  regs: number;
  raw?: Record<string, string>; // the person as a sheet row (sheet column -> value), for filters and the detail page
  confirm?: boolean;
}
export interface AddedPerson { id: number; name: string; email: string; passUrl: string }
export interface PersonMatch { id: number; name: string; email: string; institution: string | null; phone: string | null; why: string }

// GET /api/admin/registrants/:id -> RegistrantDetail
export interface HistoryItem {
  id: string;
  type: 'checkin' | 'scan'; // scan = rejected attempt
  at: number;
  checkpointId: number;
  label: string;
  date: string; // day date of the window
  source: 'scan' | 'manual';
  device: string | null;
  by: string | null; // admin username
  result: 'ok' | 'duplicate_flagged' | 'undone' | 'duplicate' | 'not_eligible' | 'no_window';
  note?: string | null; // undo reason
}
export interface RegistrantDetail {
  id: number; name: string; email: string; phone: string | null; institution: string | null;
  regs: number;
  eligibility: { kind: Kind; day: number }[];
  token: string; passUrl: string;
  raw: Record<string, string>; // the whole Excel row
  emailedAt: number | null; createdAt: number;
  emailedVia: 'mailer' | 'csv' | null; // the mailer sheet, or a CSV mail merge batch
  passGiven: { at: number; by: string | null } | null; // no usable email, pass handed over another way
  noEmailDismissed: { at: number; by: string | null } | null; // no usable email, warning dismissed on the Email page
  mailHeld: boolean; // new or changed email, waiting for Send new emails
  upload: { id: number; filename: string; createdAt: number } | null;
  byHand: { by: string | null } | null; // added on the dashboard (by that admin), not from the sheet
  cancelled: { at: number; by: string | null; note: string | null } | null;
  history: HistoryItem[]; // newest first
}
// POST /api/admin/registrants/:id/resend -> { ok }   clears "emailed" so the mailer (or the next CSV export) sends it again
// PUT  /api/admin/registrants/:id  EditPerson -> { ok, emailChanged, held }   409 when someone else has that name and email.
//      A changed email clears "emailed" and waits for Send new emails (held). For people from the sheet, a later
//      re-upload keeps the edit unless the sheet itself changes that field.
export interface EditPerson { name: string; email: string; phone: string; institution: string; regs: number }
// POST /api/admin/registrants/:id/pass-given { given: boolean } -> { ok }   someone without a usable email got their pass
//      another way (or not, to undo); it only takes them off the Email page's reminder
// POST /api/admin/checkins/:id/undo    { reason } -> { ok }
// GET  /api/admin/duplicates           -> { items: DuplicateItem[] }
// POST /api/admin/checkins/:id/review  -> { ok }
export interface CheckinRef { id: string; at: number; source: 'scan' | 'manual'; device: string | null; by: string | null }
export interface DuplicateItem extends CheckinRef {
  attendeeId: number; name: string; checkpointId: number; label: string;
  winner: CheckinRef | null; reviewedAt: number | null;
}

// Excel import (parsed in the browser)
// The sheet is uploaded again and again: new people are added, people whose row changed are updated,
// nobody is deleted. The browser matches rows to people (several people can share an email).
// GET  /api/admin/upload/mapping   -> { mapping: ColumnMapping | null }
// GET  /api/admin/upload/people    -> { people: PersonRow[] }   everyone already imported
// POST /api/admin/upload/start     UploadStart -> { uploadId }   (also saves the mapping)
// POST /api/admin/upload/rows      { uploadId, rows: ImportRow[] /* max 100 */ } -> { inserted, skipped }   new people
// POST /api/admin/upload/update    { uploadId, rows: UpdateRow[] /* max 100 */ } -> { updated }   changed people
// POST /api/admin/upload/finish    { uploadId } -> { upload: UploadLog }
// GET  /api/admin/uploads          -> { uploads: UploadLog[] }   newest first
// GET  /api/admin/uploads/:id      -> UploadDetail   the saved report and everyone this upload added
export type FieldKey = 'name' | 'email' | 'phone' | 'institution' | Kind;
export interface FieldMap {
  column: string | null; // header text
  // all: everyone in the file, no column needed
  mode: 'text' | 'yesno' | 'contains' | 'all';
  match?: string; // contains: the item to look for, e.g. "Quiz" in "Quiz, Conference"
}
export interface ColumnMapping { fields: Record<FieldKey, FieldMap> }
export interface UploadStart { filename: string; total: number; skipped: number; invalid: number; mapping: ColumnMapping; report?: UploadReport }
/** What an upload found and did, as shown before importing. Kept so the upload log can show it again. */
export interface UploadReport {
  sheets: { name: string; rows: number }[]; // the sheets read
  skipped: string[]; // sheets left out
  people: number; fresh: number; updated: number; same: number; leftOut: number; // counts
  perEvent: Partial<Record<Kind, number>>; // new people per event
  fixed: { where: string; name: string; typed: string; email: string }[]; // "Only Conference, row 41"
  noEmail: { where: string; name: string; typed: string }[];
  shared: { email: string; names: string[] }[];
  repeats: { where: string; name: string; email: string; first: number }[];
  invalid: { where: string; name: string; email: string; reason: string }[];
  changes: { id: number; name: string; lines: string[] }[];
  missing: { id: number; name: string; email: string }[]; // in Pravesh, not in the file
  cut?: boolean; // some lists were too long and were shortened
}
export interface UploadDetail { upload: UploadLog; report: UploadReport | null; added: { id: number; name: string; email: string }[] }
export interface ImportRow {
  email: string; // cleaned and lowercased; '' when the sheet has no usable address
  name: string;
  phone?: string;
  institution?: string;
  regs: number; // KIND_BIT mask
  raw: Record<string, string>; // the whole row, header -> cell text
}
export interface UpdateRow extends ImportRow { id: number }
/** [id, email, name, phone, institution, regs, raw_json, added by hand (1) or from the sheet (0)] */
export type PersonRow = [number, string, string, string, string, number, string, number?];
export interface UploadLog {
  id: number; filename: string;
  total: number; // people in the file
  newRows: number; updated: number;
  skipped: number; // already in Pravesh and unchanged
  invalid: number; // rows left out (no name)
  createdAt: number; by: string | null;
}

// Test passes: practice people for demos and volunteer training. They work like real attendees at the
// scanner, the help desk and on the pass, but are left out of every count, email, export and import.
// GET    /api/admin/test-people              -> { people: TestPerson[] }
// POST   /api/admin/test-people              { name, regs } -> { person: TestPerson }
// POST   /api/admin/test-people/reset        { id?: number } -> { reset }   one test pass, or all of them
// DELETE /api/admin/test-people/:id          -> { ok }
// PUT    /api/admin/practice                 { at: number | null, cp?: windowId } -> { at, cp }   the practice clock: while set, test
//        passes (only they) are checked as if it were that time, against the real windows. null turns it off.
export interface TestPerson {
  id: number; name: string; regs: number; passUrl: string;
  checkins: CheckinTag[]; // what they are checked in for now
  attempts: number; // turned-away scans recorded
}

// Email (mail merge)
// GET  /api/admin/email                  -> EmailSummary
// POST /api/admin/email/batches          { scope: 'new' | 'all' } -> { batch: EmailBatch }
// GET  /api/admin/email/batches/:id/csv  -> text/csv  name,email,pass_url
// POST /api/admin/email/batches/:id/mark -> { marked }   sets emailed_at for that batch
// GET  /api/admin/email/template         -> { subject, text, html }   rendered for a sample person
export interface EmailBatch {
  id: number; scope: 'new' | 'all'; count: number; createdAt: number;
  markedAt: number | null; by: string | null;
}
export interface MailerStatus {
  configured: boolean; // MAILER_KEY is set on the Worker
  lastSeen: number | null; // last time the sheet asked for pending people
  lastSent: number | null; // last time the sheet marked people as sent
}
// GET  /api/admin/email/held    -> HeldMail   who waits for Send new emails (new people, changed addresses), first 30
// POST /api/admin/email/release -> { released }   Send new emails: they join the mailer's queue and the next CSV export
export interface HeldMail { count: number; people: { id: number; name: string; email: string; why: 'new' | 'changed' }[] }
// POST /api/admin/email/no-email/dismiss { ids: number[] } | { all: true }, dismissed: boolean -> { changed }
export interface SetAside { id: number; name: string; why: 'dismissed' | 'given'; at: number; by: string | null }
export interface EmailSummary {
  total: number; emailed: number;
  notEmailed: number; // still to email, people without an address left out
  noEmail: number; // no usable address in the sheet: not given their pass another way, warning not dismissed
  passGiven: number; // no usable address, pass given another way
  dismissed: number; // no usable address, warning dismissed (the organisers chose not to email them)
  setAside: SetAside[]; // both of those, for the Dismissed warnings list (up to 300)
  held: number; // new or changed, waiting for Send new emails (not in notEmailed)
  queuePeople: { id: number; name: string }[]; // who is in the queue (notEmailed), first 10
  noEmailPeople: { id: number; name: string; typed: string }[]; // who (up to 50), and what the sheet says
  batches: EmailBatch[]; mailer: MailerStatus;
}

// ---------- Mailer: the "Conference Mailer" Google Sheet (mailer/Code.gs) ----------
// Sends pass emails from the organiser's own Google account. Auth: "Authorization: Bearer <MAILER_KEY>",
// no cookies and no Origin check (not a browser). 401 = wrong key, 503 = MAILER_KEY not set.
// GET  /api/mailer/pending?limit=<1..500, default 100> -> MailerPending   (oldest registrations first)
// POST /api/mailer/mark-sent { ids: number[] (max 500), sent_at?: epoch ms | ISO string } -> { marked, skipped }
//      Idempotent: only people not yet marked change; a marked person is never returned by /pending again
//      (until an admin clicks "Send again", which bumps their round).
export interface MailerPerson {
  id: number; name: string; email: string;
  link: string; // personal pass link
  code: string; // registration code shown on the pass
  round: number; // goes up on each "Send again"; the sheet keys its log on id + round
}
export interface MailerPending { eventName: string; remaining: number /* not yet emailed, in total */; people: MailerPerson[] }

// Data
// GET  /api/admin/export/registrations.csv
// GET  /api/admin/export/checkins.csv     (check-ins and rejected attempts)
// POST /api/admin/purge { confirm: 'DELETE' } -> { ok }   deletes all personal data, keeps accounts and windows
// GET  /api/admin/changes[?before=id] -> ChangesPage   who changed which setting, newest first, 50 at a time
export interface Change { id: number; at: number; by: string; what: string }
export interface ChangesPage { changes: Change[]; more: boolean }

// GET  /api/admin/settings -> Settings;  PUT /api/admin/settings Settings -> Settings
export interface Settings { eventName: string }

// Accounts
// GET    /api/admin/accounts                 -> { accounts: Account[] }
// POST   /api/admin/accounts                 { username, role } -> { account: Account, password }   (password shown once)
// POST   /api/admin/accounts/:id/reset       -> { password }
// PUT    /api/admin/accounts/:id             { role?, disabled? } -> { account: Account }
// POST   /api/admin/accounts/:id/logout-all  -> { ok }
// DELETE /api/admin/accounts/:id             -> { ok }   (not yourself)
export interface Account { id: number; username: string; role: Role; super: boolean; disabled: boolean; createdAt: number; sessions: number }
