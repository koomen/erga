# Template: Canvas Slides (`canvas-slides`)

- Keep `/erga/steps.js`, `/erga/talk/talk.js`, and `api.js`.
- Each `<section class="stop">` in `<div class="canvas">` is a step in DOM order, placed in `px` (`left`, `top`, `width`, optional `rotate`; height is 16:9). Keep every `<section>` in `.canvas` a stop. Place a smaller stop inside a larger one to zoom in; add parallax backdrops as children of `<main class="stage">` with `data-depth="0.3"`.
- Use `call_edit` (`document_api`) to add, delete, reorder, place stops, and insert images (`add_image` after writing the file). Set `data-theme="dark"` on `<html>` for a dark talk.
- Check stops and transitions with `view_page` (`step`, `frames`).
