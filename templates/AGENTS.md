# Erga text editor

This page loads Erga's text editor, which matches rendered text to HTML. A mismatch on load locks the block.

- Put editable prose in `p`, `h1`–`h6`, `li`, `td`, `th`, `caption`, `figcaption`, or a `div` with only inline children—no loose text beside blocks. Close every tag explicitly (`</p>`, `</li>`).
- A `<figure>`, its `<figcaption>`, and any element marked `data-erga-apart` (a card's title) each keep their text apart: no key joins it with other text, and a marked block or caption is never split or removed.
- Keep editable states in HTML; toggle classes or `hidden` instead of rewriting prose from scripts.
- Mark computed output and scratch `contenteditable` boxes `data-erga-noedit` (controls without `data-copy-key`, SVG, canvas, and CSS text are skipped). Reserve all other `data-erga*` attributes for Erga.
  Good: `<section><h2>Birds</h2><p>At dawn</p><div data-erga-noedit>12</div></section>`
  Bad:  `<section>Birds<p>At dawn <span>12</span></p></section>`
- Keep a script's visible words editable (e.g. interactive mocks): put them in one `<script type="application/json" data-copy>` block, each under a unique name, and give each element that shows one `data-copy-key="name"`. The script fills those elements from the block, never from strings in its own code. Edits on the page change only the block; a name used twice can't be saved. A click edits such words; on a control it runs the control, and a pencil beside it edits the label. So make a control a `<button>`, or give it its `role` (`button`, `tab`, `switch`...): any other clickable element takes the caret.
  `<script type="application/json" data-copy>{"join":"Join the hike"}</script>`
  `<button data-copy-key="join"></button>`
- Edit narrowly (comments track characters and quotes); keep IDs unique and stable.
- Prefer `call_edit` (`erga/text` via `document_api`) for targeted prose edits; edit HTML directly for layout, styles, scripts, and attributes.
- Delegate listeners to `document` (edits replace nodes); persist view state in `location.hash` with `history.replaceState`.
- Opt out for a standalone app or game: call `window.ergaEditor?.register()` on load.
