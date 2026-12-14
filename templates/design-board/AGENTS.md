# Template: Design Board (`design-board`)

- Keep `/erga/board/board.js` and `api.js`. Never position rows or frames manually; the board lays them out automatically. Rows are `section.row` directly in `.board`, frames `figure.frame` directly in a row; each `id` is unique and never reused (`data-last` on `.board` is `api.js`'s counter).
- Use `call_edit` (`document_api`) to add, copy, resize, darken, move, or delete frames and rows (`add_frame`, `set_frame`, `move_frame`, `duplicate_frame`, `delete_frame`, `add_row`, `move_row`, `duplicate_row`, `delete_row`). A copy gets new ids, also inside its mock. To build or rebuild a screen, give its whole mock as `html` to `add_frame` or `set_frame`: close every tag, and use no id that another element has.
- Inside `<div class="screen">` (add `dark` for a dark mock), build screens with the mock kit that the `<style>`'s first comment lists (bars, tabs, fields, toggles, avatars, tables, a sheet, pictures, inline `<svg>` icons) and standard text blocks (`h1`–`h3`, `p`, `li`, `td`) so labels stay editable. A screen needs a look that the kit lacks: add a class to the `<style>`, not inline styles.
- Theme the board in the `<style>`'s `.board` rule: `--tint`, `--round` (0 to 2), `--font`. One mock's own tint: `style="--tint: …"` on its `div.screen`.
- Custom sizes omit `phone`/`tablet`/`laptop` and set `style="--w: …; --h: …"`; a long phone, tablet or laptop keeps its class and sets `--h` alone. A mock longer than its frame is cut.
- Keep `data-erga-apart` on the board's `h1` and each row's `h2`, and one `figcaption` per frame.
