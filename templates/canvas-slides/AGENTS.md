# Template: Canvas Slides (`canvas-slides`)

- Keep `/erga/steps.js`, `/erga/talk/talk.js`, and `api.js`.
- Each `<section class="stop" id="s3">` child of `<div class="canvas">` is a step in DOM order, placed in `px` (`left`, `top`, `width`, optional `rotate`; height is 16:9). Give each stop its own `id`: edits and links (`#s3`) name it. Close every tag. A smaller stop inside a larger one is a zoom-in: it says `data-in="<that stop's id>"` and moves and is deleted with it. Add parallax backdrops as children of `<main class="stage">` with `data-depth="0.3"`.
- Use `call_edit` (`document_api`) to add, delete, reorder, place and split stops, and insert images (`add_image` after writing the file). Leave a new stop's heading or line empty for the editor's prompt. Set `data-theme="dark"` on `<html>` for a dark talk.
- Check stops and transitions with `view_page` (`step`, `frames`).
