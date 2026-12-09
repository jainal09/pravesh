-- A cancelled registration: the pass stops working and the person leaves every count, but their
-- row and history stay, and an admin can restore them.
ALTER TABLE attendees ADD COLUMN cancelled_at INTEGER;
ALTER TABLE attendees ADD COLUMN cancelled_by INTEGER;
ALTER TABLE attendees ADD COLUMN cancel_note TEXT;
CREATE INDEX attendees_cancelled ON attendees(cancelled_at) WHERE cancelled_at IS NOT NULL;

-- A window can be for one value of a sheet column, e.g. Quiz Category = Junior Quiz, on top of the
-- registration it already needs. for_count caches how many people that lets in, for the dashboard.
ALTER TABLE checkpoints ADD COLUMN for_col TEXT;
ALTER TABLE checkpoints ADD COLUMN for_val TEXT;
ALTER TABLE checkpoints ADD COLUMN for_count INTEGER NOT NULL DEFAULT 0;
