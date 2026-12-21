// local.js: shared browser helpers for Erga templates on plain servers and in Erga: HTML escaping, loading the page's
// own edits (<meta name="erga-api">), applying their DOM operations, keeping drafts in localStorage, downloading a copy
// of the page, and serializing ergaEditor.call edits.

/** Leave a ⌘-click (Ctrl elsewhere) to the page's link handler before an editor can capture the pointer for a drag. */
export function followsLink(e) {
  const mac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
  return e.button == 0 && !e.altKey && (mac ? e.metaKey : e.ctrlKey) && !!e.target.closest?.("a[href]");
}

/** Escapes text for HTML text and double-quoted attribute values. */
export const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

/**
 * Undo or redo in Erga's editor, from a page's own control or key ("historyUndo", "historyRedo"): the browser's history
 * input on the page's text, which the editor takes as its own. (Erga gives a page no undo to call.)
 */
export function editorHistory(type) {
  const sel = document.getSelection();
  // (The editor takes it when the caret is in the page's text, or nowhere else: an empty caret at the body's start.)
  if (!sel?.focusNode || !document.body.contains(sel.focusNode)) sel?.collapse(document.body, 0);
  document.body.dispatchEvent(new InputEvent("beforeinput", { inputType: type, bubbles: true, cancelable: true }));
}

/** A short mark of a text: a draft in localStorage belongs to the page source it was made from. */
export function hashText(text) {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
  return `${text.length}:${h}`;
}

/** Reads a key from localStorage, returning null if unavailable. */
export function storeGet(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** Writes a key to localStorage, returning false if storage is full or unavailable. */
export function storeSet(key, value) {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

/** Removes a key from localStorage, ignoring storage errors. */
export function storeRemove(key) {
  try {
    localStorage.removeItem(key);
  } catch {}
}

const apiCache = new Map();

/**
 * Loads the page's own edits module named by <meta name="erga-api"> (resolved against document.baseURI) and caches the
 * default export. Pass `fallback: null` to reject when the meta tag is absent.
 */
export function loadApi({ doc = document, fallback = "api.js", errorMessage } = {}) {
  const ref = doc.querySelector('meta[name="erga-api"]')?.getAttribute("content") || fallback;
  if (!ref) return Promise.reject(new Error(errorMessage ?? 'This page names no edits: it needs <meta name="erga-api" content="api.js">.'));
  const href = new URL(ref, doc.baseURI).href;
  let pending = apiCache.get(href);
  if (!pending) {
    pending = import(href).then(
      (m) => m.default,
      () => {
        apiCache.delete(href);
        return Promise.reject(new Error(errorMessage ?? `This page's own edits (${ref}) did not load: put the file beside the page.`));
      }
    );
    apiCache.set(href, pending);
  }
  return pending;
}

const leadSpace = (n) => (n?.previousSibling?.nodeType == 3 && !n.previousSibling.data.trim() ? n.previousSibling : null);
const padOf = (n) => /\n([ \t]*)$/.exec(leadSpace(n)?.data ?? "")?.[1] ?? "";

/**
 * Applies a list of erga-api DOM operations (`insert`, `move`, `remove`, `replace`, `attr`). All selectors are resolved
 * against the page before any mutation runs, and inserts/attrs/moves run before replaces/removes.
 *
 * Options:
 * - `strict`: require each selector to match exactly one element (default: true).
 * - `trim`: trim operation HTML before parsing (default: false).
 * - `indent`: preserve line indentation around inserted/moved/removed elements and return the first inserted element.
 */
export function applyOps(ops, { doc = document, strict = true, trim = false, indent = false } = {}) {
  const one = (sel) => {
    if (!sel) return null;
    if (!strict) return doc.querySelector(sel);
    const found = doc.querySelectorAll(sel);
    if (found.length != 1) throw new Error(`"${sel}" names ${found.length} elements`);
    return found[0];
  };
  const parse = (html) => {
    const t = doc.createElement("template");
    t.innerHTML = trim ? html.trim() : html;
    return t.content;
  };
  const placeKey = (op) => (op.before ? "before" : op.after ? "after" : op.into ? "into" : op.prepend ? "prepend" : null);
  const resolved = ops.map((op) => {
    const how = placeKey(op);
    return { op, el: one(op.el), how, by: how ? one(op[how]) : null };
  });
  const put = (how, by, nodes) => {
    if (how == "before") (indent ? (leadSpace(by) ?? by) : by).before(...nodes);
    else if (how == "after") by.after(...nodes);
    else if (how == "prepend") by.prepend(...nodes);
    else if (indent && by.lastChild?.nodeType == 3 && !by.lastChild.data.trim()) by.lastChild.before(...nodes);
    else by.append(...nodes);
  };
  let added = null;
  for (const { op, el, how, by } of resolved) {
    if (op.op == "attr" && el) {
      op.value == null ? el.removeAttribute(op.name) : el.setAttribute(op.name, op.value);
    } else if (op.op == "insert" && by) {
      if (indent) {
        const beside = how == "into" || how == "prepend" ? by.lastElementChild : by;
        const pad = beside ? padOf(beside) : `${padOf(by)}  `;
        const frag = parse(op.html.replace(/\n/g, `\n${pad}`));
        added ??= frag.firstElementChild;
        put(how, by, [doc.createTextNode(`\n${pad}`), ...frag.childNodes]);
      } else {
        const frag = parse(op.html);
        added ??= frag.firstElementChild;
        put(how, by, [frag]);
      }
    } else if (op.op == "move" && el && by) {
      put(how, by, indent ? [leadSpace(el) ?? doc.createTextNode(`\n${padOf(by)}`), el] : [el]);
    }
  }
  for (const { op, el } of resolved) {
    if (op.op == "replace" && el) el.replaceWith(parse(op.html));
    else if (op.op == "remove" && el) {
      if (indent) leadSpace(el)?.remove();
      el.remove();
    }
  }
  return added;
}

/** Triggers a browser download of `html` as a text/html file and revokes the object URL afterwards. */
export function downloadHtml(html, filename = "index.html", revokeMs = 10000) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([html], { type: "text/html" }));
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), revokeMs);
}

/** Runs async functions one at a time in call order. */
export function makeQueue() {
  let line = Promise.resolve();
  return (fn) => (line = line.then(fn, fn));
}

/**
 * Files as a drop on the page, at a point of its window: Erga takes the files that are dropped on a page, keeps them
 * with the document and asks the page where they go (window.ergaDrop). So a page sends pasted and picked files here.
 */
export function dropFiles(files, x, y) {
  const data = new DataTransfer();
  for (const f of files) data.items.add(f);
  document.body.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, clientX: x, clientY: y, dataTransfer: data }));
}
