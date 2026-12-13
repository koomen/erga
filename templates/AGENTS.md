# Pages people can edit in Erga

Erga matches rendered text to HTML. A mismatch on load can lock a block.

- Write prose in paragraphs, headings, list items, table cells, captions
  or divs with only inline content. Close tags explicitly, even `</p>`
  and `</li>`, so the browser builds the expected tree.
- Put every editable state in HTML. Toggle classes or `hidden`. Scripts
  that rewrite prose can lock it. Erga skips buttons, form controls,
  SVG, canvas and CSS-generated text. Mark computed output and scratch
  `contenteditable` boxes with `data-erga-noedit` to exclude their contents.
  Reserve other `data-erga` attributes for Erga.

Both lines stay editable when a script updates this count.

```html
<section><h2>Birds</h2><p>At dawn</p><div data-erga-noedit>12</div></section>
```

Here the loose title is uneditable. Updating the count can lock the line.

```html
<section>Birds<p>At dawn <span>12</span></p></section>
```

- Edit narrowly. Comments follow characters and a saved quote. Keep IDs
  unique and stable for links and selectors.
- Delegate clicks to the document because edits can replace nodes. Save
  the view in `location.hash` and restore it when scripts reload.
- When a button changes the file, call its page edit with
  `ergaEditor.call` in the handler. Erga records one undo step. A DOM
  change alone stays local.
- Use relative links like `images/bird.jpg` so files work under any path.
  Keep images separate. Erga imports files over 2,000,000 bytes as assets.
- Set a background colour on `html` or `body` in both themes. Erga uses it
  to colour the controls.

- Keep a script's visible words editable. Put them in one JSON block
  marked `data-copy`, each under a unique name, and give each element
  that shows one `data-copy-key="name"`. The script fills those elements
  from the block, never from strings in its own code. Edits on the page
  change only the block. A name used twice can't be saved.

```html
<script type="application/json" data-copy>{"join":"Join the hike"}</script>
<button data-copy-key="join"></button>
```
