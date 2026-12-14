# Template: Typst (`typst`)

- Edit `main.typ` (the Typst source), not `index.html`. This page compiles and edits `main.typ` with its own editor, not Erga's text editor.
- Keep `/erga/typst/engine.js` and `/erga/typeset.js` in `index.html`.
- The paper's other files sit in the document, each named by its path from `main.typ`: a figure, `#figure(image("images/plot.png"), caption: [Sales])` (PNG, JPEG, GIF, SVG); a chapter, `#include "chapter.typ"`; data, `csv("data.csv")`; references, `#bibliography("refs.bib")` with `@key` in the text. Write each file with `write`, in any order: the open paper shows a file when it arrives. Typst reads no web address.
- A paper has one `#bibliography(...)`; several files go in it as `#bibliography(("a.bib", "b.bib"))`.
- A person drops or pastes an image on the paper: Erga keeps it in `images/`, and the paper gets `#figure(image("images/<name>"), caption: [])` after the block under the pointer or the caret. A dropped `.bib` file goes to `files/` and into the bibliography. Keep these lines when you rewrite the paper.
- Check compile errors and rendered pages with `page` op `page_log` (console) and `view_page` (pass `at_ms` if rendering finishes late).
- The paper's size, margins, columns, header, page numbers and background are `#set page(...)` in `main.typ`: the page has no control for them. The PDF and the editor's Pages follow them all; the page on a screen flows in one column and keeps only `fill`.
