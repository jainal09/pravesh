-- Email by the "Conference Mailer" Google Sheet (mailer/Code.gs).
-- mail_round goes up each time an admin asks to send someone's email again, so the sheet can
-- tell a resend apart from an email it already sent but could not mark.
ALTER TABLE attendees ADD COLUMN mail_round INTEGER NOT NULL DEFAULT 0;
-- How the pass email went out: 'mailer' (the sheet) or 'csv' (mail merge batch).
ALTER TABLE attendees ADD COLUMN emailed_via TEXT;
