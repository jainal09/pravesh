-- Quiz teams are not used: drop the column and its index, and Team from the saved column choices
-- and the saved upload reports.
DROP INDEX IF EXISTS attendees_team;
ALTER TABLE attendees DROP COLUMN team;
UPDATE column_mappings SET mapping_json = json_remove(mapping_json, '$.fields.team') WHERE json_valid(mapping_json);
UPDATE uploads SET report_json = json_remove(report_json, '$.teams') WHERE json_valid(report_json) AND json_type(report_json, '$.teams') IS NOT NULL;
