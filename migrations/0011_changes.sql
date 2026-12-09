-- The Changes list on the Data page: who changed a setting, and what changed (windows, days,
-- accounts, the practice clock, test passes, people added by hand, cancelled or restored).
-- Check-ins, uploads and pass emails already record who did them on their own rows.
-- who is the username at the time, so a line still reads right after the account is deleted.
CREATE TABLE changes (
  id   INTEGER PRIMARY KEY,
  at   INTEGER NOT NULL,
  who  TEXT NOT NULL,
  what TEXT NOT NULL
);
