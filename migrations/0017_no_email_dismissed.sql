-- Someone without a usable email whom the organisers chose not to email: the Email page's
-- "no usable email" warning leaves them out and lists them under Dismissed warnings.
-- NULL: not dismissed.
ALTER TABLE attendees ADD COLUMN no_email_dismissed_at INTEGER;
ALTER TABLE attendees ADD COLUMN no_email_dismissed_by INTEGER REFERENCES admins(id) ON DELETE SET NULL;
