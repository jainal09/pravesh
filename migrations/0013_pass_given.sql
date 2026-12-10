-- Someone without a usable email who got their pass another way (WhatsApp, the help desk).
-- Marking it takes them off the Email page's "no usable email" reminder. NULL: not marked.
ALTER TABLE attendees ADD COLUMN pass_given_at INTEGER;
ALTER TABLE attendees ADD COLUMN pass_given_by INTEGER REFERENCES admins(id) ON DELETE SET NULL;
