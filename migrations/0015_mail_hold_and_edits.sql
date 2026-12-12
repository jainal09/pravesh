-- New people and changed email addresses wait for an admin's "Send new emails" on the dashboard
-- before the mailer sheet (or a CSV export) emails them. 1: waiting. Everyone so far: 0.
ALTER TABLE attendees ADD COLUMN mail_hold INTEGER NOT NULL DEFAULT 0;
CREATE INDEX attendees_mail_hold ON attendees(mail_hold) WHERE mail_hold = 1;
-- What the registration sheet said for fields an admin later edited on the dashboard, as JSON
-- (email, name, phone, institution, regs). A re-upload matches and compares against these, so it
-- only overwrites a field the sheet itself changed.
ALTER TABLE attendees ADD COLUMN sheet_json TEXT;
