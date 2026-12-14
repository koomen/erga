# Template: Spreadsheet (`spreadsheet`)

- Keep `/erga/sheet.js`, `/erga/sheet.css`, and `api.js`. This page uses its own grid editor, not Erga's text editor.
- Never hand-edit `<td>` markup (cells keep padding and `<!--2-->` merge markers). Always use `call_edit` (`document_api`: `set_cells`, `insert_rows`, `add_sheet`, etc.); `<table class="sheet">` stores raw inputs and formulas, never computed results.
- Give numbers their look with `set_format` (`{range: "B:C", format: "$#,##0.00"}`: whole columns set the column's default on the table's `data-formats`; a cell keeps its own in `data-format`). Colour a cell with a token in its style, which has a dark pair: `background: var(--sg-fill-yellow)`, `color: var(--sg-ink-red)` (red, orange, yellow, green, blue, purple).
- Keep a table's header in view with `set_freeze` (`{rows: 1}`, on the table's `data-freeze`). Reorder rows only with `sort_rows` (`{row: 2, order: [4, 2, 3]}`: whole rows move, formulas with them). A person's filter and find are views in the page's address (`#A1;B=Rent,Food`), never in the file.
- Formulas are Excel's (`SUMIFS`, `XLOOKUP`, `SUMPRODUCT`, `TEXT`, `IFNA`, `EOMONTH`…). `B2:B` reads from B2 down to the sheet's last row: a total beside or above the column (never in it) keeps up with new rows. `SORT`, `FILTER`, `UNIQUE` and an `XLOOKUP` over several columns fill the cells to their right and below: leave those empty. A cell with an address alone (`https://…`, `mailto:…`) or `=HYPERLINK("https://…", "label")` is a link.
- Read evaluated results by running `sheet.values("Sheet1!A1:D9")` in `page` op `eval_in_page`.
- Export JS functions from `functions.js` to add custom formulas (`=MY_FN(B2)`—case-insensitive, sync or async, returning scalars or tables).
