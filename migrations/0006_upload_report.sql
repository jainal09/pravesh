-- What an upload found and did (emails corrected, people without an email, shared emails, people
-- listed twice, changes), so its report can be opened again from the upload log.
ALTER TABLE uploads ADD COLUMN report_json TEXT;
