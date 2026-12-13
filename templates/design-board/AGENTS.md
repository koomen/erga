# Template: Design Board (`design-board`)

- Keep `/erga/board/board.js` and `api.js`. Never position rows or frames manually; the board lays them out automatically. Rows are `section.row` directly in `.board`, frames `figure.frame` directly in a row; each `id` is unique and never reused (`data-last` on `.board` is `api.js`'s counter).
- Use `call_edit` (`document_api`) to add, copy, resize, darken, move, or delete frames and rows (`add_frame`, `set_frame`, `move_frame`, `duplicate_frame`, `delete_frame`, `add_row`, `move_row`, `duplicate_row`, `delete_row`). A copy gets new ids, also inside its mock.
- Inside `<div class="screen">` (add `dark` for a dark mock), build screens with the `<style>` mock kit and standard text blocks (`h1`–`h3`, `p`, `li`) so labels stay editable. Custom sizes omit `phone`/`tablet`/`laptop` and set `style="--w: …; --h: …"`; a long phone, tablet or laptop keeps its class and sets `--h` alone. A mock longer than its frame is cut.
- Keep `data-erga-apart` on the board's `h1` and each row's `h2`, and one `figcaption` per frame.
