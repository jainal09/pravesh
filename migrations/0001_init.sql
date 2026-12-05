-- Pravesh schema. All timestamps are UTC epoch milliseconds.

CREATE TABLE admins (
  id          INTEGER PRIMARY KEY,
  username    TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  pass_hash   TEXT    NOT NULL,              -- base64 PBKDF2-SHA256 output (32 bytes)
  salt        TEXT    NOT NULL,              -- base64, 16 random bytes
  iterations  INTEGER NOT NULL,
  role        TEXT    NOT NULL CHECK (role IN ('admin', 'volunteer')),
  disabled    INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL
);

-- The cookie holds a random token; only its SHA-256 is stored here.
CREATE TABLE sessions (
  id          TEXT    PRIMARY KEY,
  admin_id    INTEGER NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
  expires_at  INTEGER NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX sessions_admin ON sessions(admin_id);

CREATE TABLE login_attempts (
  key       TEXT    PRIMARY KEY,             -- 'u:<username>' or 'ip:<address>'
  fails     INTEGER NOT NULL,
  first_at  INTEGER NOT NULL
);

CREATE TABLE uploads (
  id          INTEGER PRIMARY KEY,
  admin_id    INTEGER,
  filename    TEXT    NOT NULL,
  total       INTEGER NOT NULL DEFAULT 0,
  new_rows    INTEGER NOT NULL DEFAULT 0,
  skipped     INTEGER NOT NULL DEFAULT 0,
  invalid     INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL
);

-- AUTOINCREMENT: ids are never reused after a purge, so a manual laptop's lastAttendeeId stays valid.
CREATE TABLE attendees (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  email             TEXT    NOT NULL UNIQUE,   -- trimmed + lowercased
  name              TEXT    NOT NULL,
  phone             TEXT,
  institution       TEXT,
  token             TEXT    NOT NULL UNIQUE,   -- 128-bit random, base64url
  reg_mask          INTEGER NOT NULL DEFAULT 0,-- registrations as imported (list filter, pass page)
  raw_json          TEXT,                      -- the whole Excel row, header -> value
  upload_id         INTEGER,
  emailed_at        INTEGER,
  first_checkin_at  INTEGER,
  scan_v            INTEGER NOT NULL DEFAULT 0,-- bumps on every scanner result, polled by the pass page
  last_scan         TEXT,                      -- JSON of the latest scanner result
  created_at        INTEGER NOT NULL
);
CREATE INDEX attendees_emailed ON attendees(emailed_at);
CREATE INDEX attendees_name    ON attendees(name COLLATE NOCASE);
CREATE INDEX attendees_upload  ON attendees(upload_id, created_at);

-- Who may pass which checkpoint. day = 0 means every day, otherwise event_days.id.
CREATE TABLE eligibility (
  attendee_id  INTEGER NOT NULL REFERENCES attendees(id) ON DELETE CASCADE,
  kind         TEXT    NOT NULL,
  day          INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (attendee_id, kind, day)
) WITHOUT ROWID;
CREATE INDEX eligibility_kind ON eligibility(kind, day);

CREATE TABLE event_days (
  id     INTEGER PRIMARY KEY,
  date   TEXT    NOT NULL UNIQUE,              -- YYYY-MM-DD in IST
  label  TEXT    NOT NULL
);

-- One checkpoint = one time window on one day ("Lunch, day 2, 12:30-14:00").
CREATE TABLE checkpoints (
  id                 INTEGER PRIMARY KEY,
  day_id             INTEGER NOT NULL REFERENCES event_days(id) ON DELETE CASCADE,
  kind               TEXT    NOT NULL CHECK (kind IN ('quiz', 'conference', 'breakfast', 'lunch', 'high_tea')),
  label              TEXT    NOT NULL,
  start_at           INTEGER NOT NULL,
  end_at             INTEGER NOT NULL,
  everyone_eligible  INTEGER NOT NULL DEFAULT 0,
  ok_count           INTEGER NOT NULL DEFAULT 0,   -- maintained on check-in and undo
  updated_at         INTEGER NOT NULL
);
CREATE INDEX checkpoints_day ON checkpoints(day_id);

CREATE TABLE checkins (
  id             TEXT    PRIMARY KEY,          -- client-generated UUID, makes retries idempotent
  attendee_id    INTEGER NOT NULL REFERENCES attendees(id) ON DELETE CASCADE,
  checkpoint_id  INTEGER NOT NULL REFERENCES checkpoints(id) ON DELETE CASCADE,
  source         TEXT    NOT NULL CHECK (source IN ('scan', 'manual')),
  device_id      TEXT,
  admin_id       INTEGER,
  client_time    INTEGER,
  server_time    INTEGER NOT NULL,
  status         TEXT    NOT NULL CHECK (status IN ('ok', 'duplicate_flagged', 'undone')),
  updated_at     INTEGER NOT NULL,
  changed_by     INTEGER,                      -- admin who undid or reviewed it
  note           TEXT,
  reviewed_at    INTEGER
);
-- At most one winning check-in per person per window.
CREATE UNIQUE INDEX one_ok_per_window ON checkins(attendee_id, checkpoint_id) WHERE status = 'ok';
CREATE INDEX checkins_attendee   ON checkins(attendee_id, checkpoint_id);
CREATE INDEX checkins_checkpoint ON checkins(checkpoint_id, server_time);
CREATE INDEX checkins_updated    ON checkins(updated_at);
CREATE INDEX checkins_flagged    ON checkins(status) WHERE status = 'duplicate_flagged';

-- Rejected attempts (duplicate, not eligible, outside the window), for the per-person history.
-- Successful check-ins live in checkins.
CREATE TABLE scans (
  id             TEXT    PRIMARY KEY,
  attendee_id    INTEGER NOT NULL REFERENCES attendees(id) ON DELETE CASCADE,
  checkpoint_id  INTEGER NOT NULL REFERENCES checkpoints(id) ON DELETE CASCADE,
  result         TEXT    NOT NULL CHECK (result IN ('duplicate', 'not_eligible', 'no_window')),
  source         TEXT    NOT NULL CHECK (source IN ('scan', 'manual')),
  device_id      TEXT,
  admin_id       INTEGER,
  at             INTEGER NOT NULL
);
CREATE INDEX scans_attendee   ON scans(attendee_id, at);
CREATE INDEX scans_checkpoint ON scans(checkpoint_id);

CREATE TABLE email_batches (
  id          INTEGER PRIMARY KEY,
  admin_id    INTEGER,
  scope       TEXT    NOT NULL,                -- 'new' or 'all'
  count       INTEGER NOT NULL,
  created_at  INTEGER NOT NULL,
  marked_at   INTEGER,
  marked_by   INTEGER
);

CREATE TABLE email_batch_items (
  batch_id     INTEGER NOT NULL REFERENCES email_batches(id) ON DELETE CASCADE,
  attendee_id  INTEGER NOT NULL REFERENCES attendees(id) ON DELETE CASCADE,
  PRIMARY KEY (batch_id, attendee_id)
) WITHOUT ROWID;

CREATE TABLE column_mappings (
  id            INTEGER PRIMARY KEY CHECK (id = 1),
  mapping_json  TEXT    NOT NULL,
  updated_at    INTEGER NOT NULL
);

-- Settings and cheap counters (so the dashboard never has to scan big tables).
CREATE TABLE meta (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);
INSERT INTO meta (key, value) VALUES
  ('event_name', 'QUIZCON'),
  ('attendees_total', '0'),
  ('attendees_emailed', '0'),
  ('people_checked_in', '0'),
  ('elig_counts', '{}'),
  ('reg_counts', '{}');

-- Approximate per-day usage, flushed in small batches from each Worker isolate.
CREATE TABLE usage (
  day  TEXT    NOT NULL,                       -- UTC date, matches the free-tier reset
  key  TEXT    NOT NULL,
  n    INTEGER NOT NULL,
  PRIMARY KEY (day, key)
) WITHOUT ROWID;
