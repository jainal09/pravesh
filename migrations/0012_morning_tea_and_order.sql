-- Tea is two events now: morning tea (new kind 'morning_tea') and evening tea (kind 'high_tea',
-- shown as "Evening tea"). Windows also get a position: the order organisers drag them into on
-- the Windows page (0 = not arranged, by time).
--
-- The allowed kinds are a CHECK on checkpoints, so the table is rebuilt. Dropping it deletes the
-- check-ins and turned-away scans that point at it (ON DELETE CASCADE), so those are set aside
-- first and put back after, with the same ids.

PRAGMA defer_foreign_keys = true;

CREATE TABLE keep_checkins AS SELECT * FROM checkins;
CREATE TABLE keep_scans AS SELECT * FROM scans;

CREATE TABLE checkpoints_new (
  id                 INTEGER PRIMARY KEY,
  day_id             INTEGER NOT NULL REFERENCES event_days(id) ON DELETE CASCADE,
  kind               TEXT    NOT NULL CHECK (kind IN ('quiz', 'conference', 'breakfast', 'morning_tea', 'lunch', 'high_tea')),
  label              TEXT    NOT NULL,
  start_at           INTEGER NOT NULL,
  end_at             INTEGER NOT NULL,
  everyone_eligible  INTEGER NOT NULL DEFAULT 0,
  ok_count           INTEGER NOT NULL DEFAULT 0,
  updated_at         INTEGER NOT NULL,
  for_kind           TEXT    CHECK (for_kind IS NULL OR for_kind IN ('quiz', 'conference', 'breakfast', 'morning_tea', 'lunch', 'high_tea')),
  for_col            TEXT,
  for_val            TEXT,
  for_count          INTEGER NOT NULL DEFAULT 0,
  tagline            TEXT,
  position           INTEGER NOT NULL DEFAULT 0
);
INSERT INTO checkpoints_new (id, day_id, kind, label, start_at, end_at, everyone_eligible, ok_count, updated_at, for_kind, for_col, for_val, for_count, tagline)
  SELECT id, day_id, kind, label, start_at, end_at, everyone_eligible, ok_count, updated_at, for_kind, for_col, for_val, for_count, tagline FROM checkpoints;
DROP TABLE checkpoints;
ALTER TABLE checkpoints_new RENAME TO checkpoints;
CREATE INDEX checkpoints_day ON checkpoints(day_id);

INSERT OR IGNORE INTO checkins SELECT * FROM keep_checkins;
INSERT OR IGNORE INTO scans SELECT * FROM keep_scans;
DROP TABLE keep_checkins;
DROP TABLE keep_scans;

-- The window named "Morning tea" becomes the morning tea event; the other tea is evening tea.
UPDATE checkpoints SET kind = 'morning_tea' WHERE kind = 'high_tea' AND lower(label) LIKE 'morning tea%';
UPDATE checkpoints SET label = 'Evening tea' WHERE kind = 'high_tea' AND label = 'Afternoon tea';

-- Everyone who had tea has both teas. updated_at: desk laptops fetch them again on their next sync.
UPDATE attendees SET reg_mask = reg_mask | 32, updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000 WHERE reg_mask & 16;
INSERT OR IGNORE INTO eligibility (attendee_id, kind, day) SELECT attendee_id, 'morning_tea', day FROM eligibility WHERE kind = 'high_tea';
UPDATE meta SET value = json_set(value, '$.morning_tea', json(json_extract(value, '$.high_tea')))
  WHERE key IN ('reg_counts', 'elig_counts') AND json_extract(value, '$.high_tea') IS NOT NULL;

-- The saved Excel mapping reads morning tea the way it reads evening tea (everyone, in this event).
UPDATE column_mappings SET mapping_json = json_set(mapping_json, '$.fields.morning_tea', json(json_extract(mapping_json, '$.fields.high_tea')))
  WHERE json_extract(mapping_json, '$.fields.high_tea') IS NOT NULL AND json_extract(mapping_json, '$.fields.morning_tea') IS NULL;
