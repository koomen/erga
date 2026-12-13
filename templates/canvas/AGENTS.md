# Template: Canvas (`canvas`)

- Keep `/erga/canvas/canvas.js` and `api.js`. This page uses its own canvas editor, not Erga's text editor.
- Prefer `call_edit` (`document_api`: `add`, `change`, `delete`, `add_image`); one `add` call can build a whole diagram, and arrows can reference IDs created in the same call.
- Every item in `<div class="canvas">` needs a unique `id` and `left`/`top` in `px`. Arrows (`<p class="arrow" data-from="b1" data-to="b2">`) hold only endpoints (IDs or `"x,y"`), never path coordinates—`canvas.js` draws them. Style items with classes in `<style>`.
