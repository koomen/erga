# Template: Slides (`slides`)

- Keep `/erga/steps.js`, `/erga/deck/slides.js`, and `api.js` unless asked to change deck behavior.
- Use `call_edit` (`document_api`) for slide and box structure (`add_slide`, `move_slide`, `add_box`, `set_box`, `delete_box`, `add_image` after writing the image file). A slide or a box is its number or its `id` (`slide-…`, `box-…`, in the page's HTML): prefer the id, which stays the same when slides move. Edit words inside boxes with `erga/text` or direct prose edits; change deck styling in `<style>`.
- Every direct child of `<section class="slide">` is a `.box` placed in `%` (`left`, `top`, `width`; height fits content), sized in `cqw`. Mark non-text visuals (SVGs, diagrams) `data-erga-noedit`.
- Check slides or builds with `page` op `view_page` using `step` (e.g. `step: ["1", "3", "3.2"]`) and `frames`.
