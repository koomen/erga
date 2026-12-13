-- Which built-in starter template (page, slides, spreadsheet, ...) a document was made from,
-- distinct from a person's own marked templates (`person_templates`, 0015_person_templates.sql). Null for older or custom uploads.
ALTER TABLE documents ADD COLUMN starter_template TEXT;
