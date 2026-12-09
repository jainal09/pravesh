-- Quiz teams, from the registration sheet: a Team column, or every 3 quiz rows in sheet order.
ALTER TABLE attendees ADD COLUMN team TEXT;
CREATE INDEX attendees_team ON attendees(team) WHERE team IS NOT NULL;
