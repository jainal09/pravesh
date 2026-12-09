-- People added by hand on the dashboard (registered at the counter, or missing from the sheet).
-- added_by is the admin who added them; NULL means they came from the registration sheet.
ALTER TABLE attendees ADD COLUMN added_by INTEGER;
CREATE INDEX attendees_by_hand ON attendees(added_by) WHERE added_by IS NOT NULL;
