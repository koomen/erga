// deck/store.js: where the deck editor's edits go (deck/editor.js makes them): into Erga's editor, or into the page itself.
//
// Both run the deck's own edits (the module its page names: <meta name="erga-api" content="api.js">), so a person's
// button and an agent's tool call do the same thing.
//
// - In Erga (ergaStore): ergaEditor.call makes the edit in the document's source, as one step of Erga's undo, and
//   Erga's text editor has the text. Erga gives a page no undo of its own to call: undo and redo go in as the
//   browser's own history input, which Erga's editor takes wherever the focus is. Whether there is a step to take
//   back is Erga's word (ergaEditor.history). An image pasted or picked goes to Erga as a drop on the slide: Erga
//   keeps the file with the document and asks the deck where it lands (slides.js, window.ergaDrop).
// - On a plain server (pageStore): the module's operations are made on the page's elements, the browser edits the
//   text (contenteditable), and undo is a list of the deck's HTML as it was. slides.js keeps the result in the browser.
//
// Trap: a selector in an operation names an element of the deck as it was before the edit. pageStore finds every
// element first, then changes the page.

import { applyOps, dropFiles, editorHistory, loadApi, makeQueue } from "../local.js";

const slidesOf = () => [...document.querySelectorAll("body > section")];

/**
 * A place in a box's text as a count of characters from the box's start, and back to a node and an offset. An edit
 * that makes the text's elements anew (a title that becomes a heading) puts the caret back by it.
 */
export function countAt(box, node, offset) {
  const r = document.createRange();
  r.selectNodeContents(box);
  r.setEnd(node, offset);
  return r.toString().length;
}
export function pointAt(box, count) {
  const walk = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
  let last = null;
  for (let n; (n = walk.nextNode()); count -= n.length) {
    if (count <= n.length) return [n, count];
    last = n;
  }
  return last ? [last, last.length] : [box, 0];
}

/** The store for a deck: Erga's while Erga's editor is on the page, else the page's own. */
export async function makeStore(deck, hooks) {
  return deck.inErga ? ergaStore() : pageStore(deck, hooks);
}

async function ergaStore() {
  const enqueue = makeQueue();
  // The deck's own edits, by name (its api.js, as the page has it). If it does not load, every edit is asked for,
  // and Erga says what is wrong.
  const edits = await loadApi().then(
    (api) => api.edits.map((e) => e.name),
    () => null
  );
  return {
    erga: true,
    /** Whether the deck has an edit: a deck made before an edit was has none, and no button for it. */
    has: (name) => !edits || edits.includes(name),
    /** One of the deck's edits. One at a time: each is made on the source as the one before left it. */
    edit(name, input) {
      return enqueue(async () => {
        if (!window.ergaEditor?.editing) return { ok: false, error: "The editor is off." };
        const r = await window.ergaEditor.call(name, input);
        return r && typeof r == "object" ? r : { ok: false, error: "The edit didn't answer." };
      });
    },
    undo: () => editorHistory("historyUndo"),
    redo: () => editorHistory("historyRedo"),
    canUndo: () => window.ergaEditor.history.undo,
    canRedo: () => window.ergaEditor.history.redo,
    typing() {},
    /** Puts the caret in a box's text: a press on its text, as Erga's editor hears one, then the caret. */
    enterText(box, place) {
      const unit = box.querySelector("[data-erga-text]");
      if (!unit) return false;
      for (const type of ["mousedown", "mouseup"])
        unit.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, view: window }));
      document.body.focus({ preventScroll: true });
      place();
      return true;
    },
    leaveText() {},
    /** Image files that a person pasted or picked: to Erga as a drop on the middle of the editor's slide. */
    images(files, ed) {
      const r = ed.slide()?.getBoundingClientRect();
      if (!r) return;
      // (To the deck, slides.js: this drop is a paste, and takes no picture's place. Until files are dragged in.)
      if (window.ergaDrop) window.ergaDrop.pasted = true;
      dropFiles(files, r.left + r.width / 2, r.top + r.height / 2);
    },
    /**
     * An image pasted, in a box's text or with a box selected: a box of its own on the slide, as one dropped is (in
     * the text, Erga's editor would put it in the line). `ed` has the editor's slide.
     */
    listen(on, ed) {
      on(
        window,
        "paste",
        (e) => {
          const files = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith("image/"));
          if (!files.length || !ed.slide()) return;
          e.preventDefault();
          e.stopPropagation();
          this.images(files, ed);
        },
        true
      );
      on(window, "dragenter", () => window.ergaDrop && (window.ergaDrop.pasted = false), true);
    },
    stop() {},
  };
}

/**
 * After a browser's own list command in a box: a list is never inside a paragraph (a file read again would split
 * the paragraph in two, with an empty line each side of the list), and no words keep a look that the browser gave them.
 */
function tidy(box) {
  const s = document.getSelection(),
    n = s.focusNode,
    o = s.focusOffset;
  for (const list of box.querySelectorAll("p > ul, p > ol")) list.parentElement.replaceWith(...list.parentElement.childNodes);
  for (const span of box.querySelectorAll("span[style]")) span.replaceWith(...span.childNodes);
  // (The caret goes with its node, which moved.)
  if (n?.isConnected && box.contains(n)) s.collapse(n, Math.min(o, n.nodeType == 3 ? n.length : n.childNodes.length));
}

async function pageStore(deck, hooks) {
  const api = await loadApi();
  const source = () =>
    slidesOf()
      .map((s) => deck.clean(s).outerHTML)
      .join("\n");
  /** The deck as it was, newest last, and as it was before each undo. A state: its HTML, the slide shown, the selection. */
  const done = [],
    undone = [];
  /** The run of typing that the last state was kept before: more typing in it adds no state. And the wait to keep what was typed. */
  let run = null,
    saving = 0;
  const state = () => ({ html: source(), at: deck.at, sel: hooks.selection() });
  function keep() {
    const s = state();
    if (done.at(-1)?.html != s.html) done.push(s);
    if (done.length > 200) done.shift();
    undone.length = 0;
  }
  function restore(s) {
    const t = document.createElement("template");
    t.innerHTML = s.html;
    const old = slidesOf();
    deck.showNext(s.at);
    old[0].before(...t.content.children);
    for (const o of old) o.remove();
    deck.show(s.at);
    deck.changed();
    hooks.restored(s.sel);
  }
  function back(from, to) {
    run = null;
    const now = state();
    let s = from.pop();
    while (s && s.html == now.html) s = from.pop();
    if (!s) return;
    to.push(now);
    restore(s);
  }
  return {
    erga: false,
    has: (name) => api.edits.some((e) => e.name == name),
    /** One of the deck's edits. `quiet`: no step of its own to undo (it takes back what the step before made). */
    async edit(name, input, { quiet = false } = {}) {
      let ops;
      try {
        ops = api.apply(`<body>\n${source()}\n</body>`, name, input);
      } catch (e) {
        return { ok: false, error: String(e?.message ?? e) };
      }
      if (!Array.isArray(ops)) return { ok: false, error: ops?.refused ?? "The edit answered no operations." };
      run = null;
      if (!quiet) keep();
      try {
        applyOps(ops, { strict: false, trim: true });
      } catch (e) {
        return { ok: false, error: String(e?.message ?? e) };
      }
      if (quiet && done.at(-1)?.html == source()) done.pop();
      deck.changed();
      return { ok: true };
    },
    undo: () => back(done, undone),
    redo: () => back(undone, done),
    canUndo: () => done.length > 0,
    canRedo: () => undone.length > 0,
    /** Before the browser changes a box's text (`kind`: "insert" or "delete"): the deck as it is, once for each run of typing. */
    typing(box, kind) {
      const now = Date.now();
      if (!run || run.box != box || run.kind != kind || now - run.t > 1500) keep();
      run = { box, kind, t: now };
    },
    /** Puts the caret in a box's text: the browser edits it. */
    enterText(box, place) {
      for (const b of document.querySelectorAll("body > section > [contenteditable]")) if (b != box) b.removeAttribute("contenteditable");
      box.setAttribute("contenteditable", "true");
      document.execCommand("defaultParagraphSeparator", false, "p");
      // (A browser needs a <br> to keep the caret in an empty paragraph.)
      for (const p of box.querySelectorAll("p:empty, li:empty")) p.append(document.createElement("br"));
      box.focus({ preventScroll: true });
      place();
      return true;
    },
    leaveText() {
      run = null;
      for (const b of document.querySelectorAll("body > section > [contenteditable]")) {
        b.removeAttribute("contenteditable");
      }
    },
    /**
     * An image file a person dropped or pasted, kept in the page itself: its data: address (drawn smaller when the
     * file is large, so the deck stays light), its name and its size in px. Null: not an image the browser can read.
     */
    async image(file) {
      const read = (blob) =>
        new Promise((done) => {
          const r = new FileReader();
          r.onload = () => done(String(r.result));
          r.onerror = () => done(null);
          r.readAsDataURL(blob);
        });
      const sized = (src) =>
        new Promise((done) => {
          const img = new Image();
          img.onload = () => done(img);
          img.onerror = () => done(null);
          img.src = src;
        });
      let src = await read(file),
        img = src && (await sized(src));
      if (!img?.naturalWidth) return null;
      const MAX = 1600;
      if (file.size > 300_000 && file.type != "image/svg+xml" && file.type != "image/gif") {
        const k = Math.min(1, MAX / img.naturalWidth),
          canvas = document.createElement("canvas");
        canvas.width = Math.round(img.naturalWidth * k);
        canvas.height = Math.round(img.naturalHeight * k);
        canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
        const small = canvas.toDataURL(file.type == "image/png" ? "image/webp" : "image/jpeg", 0.85);
        if (small.length < src.length) (src = small), (img = (await sized(src)) ?? img);
      }
      return { src, name: file.name || "image", width: img.naturalWidth, height: img.naturalHeight };
    },
    /** An image file that a person pasted or picked: a box in the slide's middle (`ed` has the editor's addImage). */
    async images(files, ed) {
      return ed.addImage(await this.image(files[0]));
    },
    /**
     * The browser types in a box (or in a slide's notes): the deck keeps what it was before each run of typing, the browser's own undo is the
     * deck's, a paste is plain text (an address over selected words: a link), "- " and "1. " start a list, a box
     * always holds a paragraph, and an image file dropped on the slide or pasted becomes a box. `on` listens (the editor stops it); `ed` has the editor's undo, redo, addImage and slide.
     */
    listen(on, ed) {
      const boxOf = (e) => e.target.closest?.("body > section > :is(.box, aside)");
      const images = (data) => [...(data?.files ?? [])].filter((f) => f.type.startsWith("image/"));
      const hasFiles = (e) => [...(e.dataTransfer?.types ?? [])].includes("Files");
      on(document, "beforeinput", (e) => {
        const el = boxOf(e);
        if (!el) return;
        if (e.inputType == "historyUndo" || e.inputType == "historyRedo") {
          e.preventDefault();
          return e.inputType == "historyUndo" ? ed.undo() : ed.redo();
        }
        // (A new paragraph ends a run of typing: undo takes back a line at a time.)
        this.typing(el, e.inputType.startsWith("delete") ? "delete" : /Paragraph|LineBreak/.test(e.inputType) ? "break" : "insert");
      });
      on(document, "input", (e) => {
        const el = boxOf(e);
        if (!el) return;
        if (!el.querySelector("p, ul, ol, h1, h2, h3, h4, blockquote, pre")) {
          const p = document.createElement("p");
          p.append(...el.childNodes);
          if (!p.firstChild) p.append(document.createElement("br"));
          el.append(p);
          document.getSelection().selectAllChildren(p);
          document.getSelection().collapseToEnd();
        }
        // "- " or "1. " at the start of a paragraph makes a list, as in a document.
        const sel = document.getSelection(),
          p = e.inputType == "insertText" && e.data == " " && sel.isCollapsed ? sel.focusNode?.parentElement?.closest("p") : null,
          mark = p && el.contains(p) && /^(-|\*|1\.)[ \u00a0]$/.exec(p.textContent);
        if (mark) {
          sel.selectAllChildren(p);
          document.execCommand("delete");
          document.execCommand(mark[1] == "1." ? "insertOrderedList" : "insertUnorderedList");
          tidy(el);
        }
        clearTimeout(saving);
        saving = setTimeout(deck.changed, 300);
      });
      // The keys for bold, italic and underlined words (the browser has them, but not each one under every name).
      const mac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
      on(document, "keydown", (e) => {
        const look = { b: "bold", i: "italic", u: "underline" }[e.key.toLowerCase()];
        if (!look || !(mac ? e.metaKey : e.ctrlKey) || e.altKey || e.shiftKey || !boxOf(e)) return;
        e.preventDefault();
        this.typing(boxOf(e), look);
        document.execCommand(look);
      });
      // In a list, Tab moves the item in and Shift+Tab moves it out.
      on(document, "keydown", (e) => {
        const n = document.getSelection()?.focusNode;
        if (e.key != "Tab" || e.altKey || e.ctrlKey || e.metaKey || !boxOf(e) || !(n?.nodeType == 1 ? n : n?.parentElement)?.closest("li"))
          return;
        e.preventDefault();
        this.typing(boxOf(e), "list");
        document.execCommand(e.shiftKey ? "outdent" : "indent");
        tidy(boxOf(e));
      });
      on(document, "paste", async (e) => {
        const files = images(e.clipboardData);
        if (files.length) return (e.preventDefault(), this.images(files, ed));
        if (!boxOf(e)) return;
        e.preventDefault();
        const text = e.clipboardData?.getData("text/plain") ?? "";
        // (The browser sends no word before a script's own insert: the deck is kept here, for undo.)
        this.typing(boxOf(e), "paste");
        // An address pasted over selected words makes them a link.
        if (/^https?:\/\/\S+$/.test(text.trim()) && !document.getSelection().isCollapsed)
          document.execCommand("createLink", false, text.trim());
        else if (text) document.execCommand("insertText", false, text.replace(/\r\n?/g, "\n"));
      });
      on(document, "dragover", (e) => hasFiles(e) && e.preventDefault());
      on(document, "drop", async (e) => {
        const files = images(e.dataTransfer),
          s = ed.slide()?.getBoundingClientRect();
        if (hasFiles(e) || boxOf(e)) e.preventDefault();
        if (!s) return;
        const at = { x: ((e.clientX - s.left) / s.width) * 100, y: ((e.clientY - s.top) / s.height) * 100 };
        const on = at.x >= 0 && at.x <= 100 && at.y >= 0 && at.y <= 100 ? at : null;
        for (const f of files) await ed.addImage(await this.image(f), on, f == files[0]);
      });
    },
    stop() {
      clearTimeout(saving);
      this.leaveText();
    },
  };
}
