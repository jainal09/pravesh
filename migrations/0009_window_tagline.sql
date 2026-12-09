-- A short line for each window, shown on the attendee's pass right after a successful scan there
-- ("A refreshing break to rejuvenate your mind…").
ALTER TABLE checkpoints ADD COLUMN tagline TEXT;
