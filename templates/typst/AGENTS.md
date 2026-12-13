# Template: Typst (`typst`)

- Edit `main.typ` (the Typst source), not `index.html`. This page compiles and edits `main.typ` with its own editor, not Erga's text editor.
- Keep `/erga/typst/engine.js` and `/erga/typeset.js` in `index.html`.
- Store figures at relative paths (e.g. `images/plot.png`) and include them with `#image("images/plot.png")`.
- Check compile errors and rendered pages with `page` op `page_log` (console) and `view_page` (pass `at_ms` if rendering finishes late).
