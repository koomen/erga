# Template: Typst (`typst`)

- Edit `main.typ` (the Typst source), not `index.html`. This page compiles and edits `main.typ` with its own editor, not Erga's text editor.
- Keep `/erga/typst/engine.js` and `/erga/typeset.js` in `index.html`.
- Store figures at relative paths (e.g. `images/plot.png`) and include them with `#image("images/plot.png")`.
- Check compile errors and rendered pages with `page` op `page_log` (console) and `view_page` (pass `at_ms` if rendering finishes late).
- The paper's size, margins, columns, header, page numbers and background are `#set page(...)` in `main.typ`: the page has no control for them. The PDF and the editor's Pages follow them all; the page on a screen flows in one column and keeps only `fill`.
