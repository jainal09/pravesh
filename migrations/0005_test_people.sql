-- Test passes: practice people for showing the scanner, the help desk and the pass. They work like
-- real attendees but are left out of every count, the pass emails, the exports and the sheet import.
ALTER TABLE attendees ADD COLUMN is_test INTEGER NOT NULL DEFAULT 0;
CREATE INDEX attendees_test ON attendees(is_test) WHERE is_test = 1;
