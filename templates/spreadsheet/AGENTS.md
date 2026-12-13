# Template: Spreadsheet (`spreadsheet`)

- Keep `/erga/sheet.js`, `/erga/sheet.css`, and `api.js`. This page uses its own grid editor, not Erga's text editor.
- Never hand-edit `<td>` markup (cells keep padding and `<!--2-->` merge markers). Always use `call_edit` (`document_api`: `set_cells`, `insert_rows`, `add_sheet`, etc.); `<table class="sheet">` stores raw inputs and formulas, never computed results.
- Read evaluated results by running `sheet.values("Sheet1!A1:D9")` in `page` op `eval_in_page`.
- Export JS functions from `functions.js` to add custom formulas (`=MY_FN(B2)`—case-insensitive, sync or async, returning scalars or tables).
