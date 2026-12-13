# Template: Design Board (`design-board`)

- Keep `/erga/board/board.js` and `api.js`. Never position rows or frames manually; the board lays them out automatically.
- Use `call_edit` (`document_api`) to add, resize, move, or delete frames and rows (`add_frame`, `set_frame`, `move_frame`, `delete_frame`, `add_row`, `delete_row`).
- Inside `<div class="screen">` (add `dark` for a dark mock), build screens with the `<style>` mock kit and standard text blocks (`h1`–`h3`, `p`, `li`) so labels stay editable. Custom sizes omit `phone`/`tablet`/`laptop` and set `style="--w: …; --h: …"`.
