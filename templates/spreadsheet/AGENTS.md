# Template: Spreadsheet (`spreadsheet`)

- Keep `/erga/sheet.js`, `/erga/sheet.css`, and `api.js`. This page uses its own grid editor, not Erga's text editor.
- Never hand-edit `<td>` markup (cells keep padding and `<!--2-->` merge markers). Always use `call_edit` (`document_api`: `set_cells`, `insert_rows`, `add_sheet`, etc.); `<table class="sheet">` stores raw inputs and formulas, never computed results.
- Give numbers their look with `set_format` (`{range: "B:C", format: "$#,##0.00"}`: whole columns set the column's default on the table's `data-formats`; a cell keeps its own in `data-format`). Colour a cell with a token in its style, which has a dark pair: `background: var(--sg-fill-yellow)`, `color: var(--sg-ink-red)` (red, orange, yellow, green, blue, purple).
- Read evaluated results by running `sheet.values("Sheet1!A1:D9")` in `page` op `eval_in_page`.
- Export JS functions from `functions.js` to add custom formulas (`=MY_FN(B2)`—case-insensitive, sync or async, returning scalars or tables).
