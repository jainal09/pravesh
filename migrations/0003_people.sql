-- The registration sheet is uploaded again and again, and it is the source of truth:
-- a new upload adds new people and updates the ones whose row changed.
--
-- Several people can share an email (a team captain types theirs for the whole team), and some
-- rows have no usable email at all. So a person is no longer identified by their email but by
-- match_key: the email plus the name, or the name and phone when there is no email.
-- Renaming the column keeps its UNIQUE constraint and avoids rebuilding the table.
ALTER TABLE attendees RENAME COLUMN email TO match_key;
ALTER TABLE attendees ADD COLUMN email TEXT NOT NULL DEFAULT '';   -- '' = no usable email in the sheet
UPDATE attendees SET email = match_key;
CREATE INDEX attendees_email ON attendees(email);

-- When an upload last changed the row (0 = never), so offline laptops pick up corrections.
ALTER TABLE attendees ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
CREATE INDEX attendees_updated ON attendees(updated_at);

ALTER TABLE uploads ADD COLUMN updated INTEGER NOT NULL DEFAULT 0;
