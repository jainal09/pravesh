-- Deleting a day or a window hides it instead of removing it, so its check-ins stay; it can be
-- restored. deleted_at: when it was deleted (a day's windows get the day's time, so restoring the day
-- brings back exactly those). Hidden ones leave every list, count and scan.
ALTER TABLE event_days ADD COLUMN deleted_at INTEGER;
ALTER TABLE checkpoints ADD COLUMN deleted_at INTEGER;
-- Super admins: the only accounts that can delete or restore days and windows, delete all
-- registration data, and manage other accounts. Set per account; nobody is one by default.
ALTER TABLE admins ADD COLUMN super INTEGER NOT NULL DEFAULT 0;
