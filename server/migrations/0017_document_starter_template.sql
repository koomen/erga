-- Which built-in starter template (page, slides, spreadsheet, ...) a document was made from,
-- distinct from `person_templates` (0015_person_templates.sql) and `standard_templates` (0016_standard_templates.sql). Null for older or custom uploads.
ALTER TABLE documents ADD COLUMN starter_template TEXT;
