// store.js: the source file of a typeset page (typeset.js): where its text comes from, and where an edit goes.
//
// Reading is the same everywhere: the page fetches the file beside it, as a browser fetches any file.
// An edit goes to one of two homes:
//   erga     Erga's editor is on the page, and the file is a text file of the document. ergaEditor.file(path) answers
//            its live copy: { text, replace(from, to, insert), subscribe(listener) }. Each key is one small edit of
//            the file itself: it saves, and reaches everybody else in the document, as an edit of the page's text
//            does. `subscribe` hears the file's text when someone else changes it (a person, an agent), and the
//            change itself as replacements, [{ from, to, insert }].
//   browser  Any other server, which only gives files. The edited text is kept in this browser (localStorage) over
//            the file, until the person discards it. "Download" gives the edited file, to put in the folder. When
//            the file itself changes on its server, the file shows, and the page offers the edits of the older file.

const KEY = "erga-typeset:";
const unix = (text) => String(text).replace(/\r\n?/g, "\n");

/** The file's text from its server, with Unix line ends. */
async function fetchText(url) {
  const res = await fetch(url, { cache: "no-cache" });
  if (!res.ok) throw new Error(`The file ${decodeURIComponent(url.pathname.split("/").pop())} did not load (${res.status})`);
  return unix(await res.text());
}

/** Erga's live copy of the file, while its editor is on the page; else null. Its line ends become Unix ones. */
async function ergaFile(path) {
  try {
    const f = await window.ergaEditor?.file?.(path);
    if (!f || typeof f.text != "string" || typeof f.replace != "function") return null;
    // (From the last one to the first: each place stays right.)
    for (const m of [...f.text.matchAll(/\r\n?/g)].reverse()) f.replace(m.index, m.index + m[0].length, "\n");
    return f;
  } catch {
    return null;
  }
}

/**
 * The file `name` that the page's address asks for in the editor (`#file=<name>`), as an address in the folder at
 * `folder` (a URL), with the name's own characters ("%20" is no space); null when the name has no ending of `ends`,
 * and when it is no file inside that folder ("..", a leading slash, another server's address).
 */
export function fileAsked(folder, name, ends = []) {
  if (!name || !ends.some((end) => name.toLowerCase().endsWith(end))) return null;
  try {
    const url = new URL(name.split("/").map(encodeURIComponent).join("/"), folder);
    return url.href.startsWith(folder.href) && url.href != folder.href ? url : null;
  } catch {
    // (A name that is no address at all: "//" and then no server's name.)
    return null;
  }
}

const storage = {
  get(key) {
    try {
      return JSON.parse(localStorage.getItem(key) || "null");
    } catch {
      return null;
    }
  },
  set(key, value) {
    try {
      if (value == null) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch {
      return false;
    }
  },
};

/** Sanitizes a paper title into a `.pdf` filename. */
export const pdfName = (title) =>
  `${
    String(title || "")
      .replace(/[\\/:*?"<>|]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 80) || "paper"
  }.pdf`;

/** Wires `window.ergaPdf` and the standalone PDF button for a typeset page. */
export function pdfExporter({ ready, compile, say, button }) {
  const run = async (save) => {
    await ready;
    const out = await compile();
    if (save) download(out.filename, out.bytes, "application/pdf");
    say(`Downloaded ${out.filename}`);
    return out;
  };
  window.ergaPdf = () =>
    run(false).catch((e) => {
      say(`No PDF: ${e.line ? `line ${e.line}: ` : ""}${e.message || e}.`, true);
      throw e;
    });
  return async () => {
    if (button.disabled) return;
    button.disabled = true;
    try {
      await run(true);
    } catch (e) {
      say(`No PDF: ${e.line ? `line ${e.line}: ` : ""}${e.message || e}.`, true);
    }
    button.disabled = false;
  };
}

/** Gives `bytes` (or text) to the person as the file `name`. */
export function download(name, bytes, type) {
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.style.display = "none";
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/**
 * Opens the file at `url` (`path`: as the page names it). Answers its store:
 *   text       the text to show now
 *   home       "erga" (an edit is an edit of the file) or "browser" (edits are kept in this browser)
 *   changed()  browser: whether the text here differs from the file
 *   kept()     browser: whether the browser could keep the last edit
 *   write(text, edit)  the text after an edit; `edit` is { from, to, insert }, the same change as one replacement
 *   discard()  browser: forgets the edits here, and answers the file's text
 *   older()    browser: the edits that this browser kept of an older version of the file, or null
 *   forget()   browser: forgets those, and answers them
 *   refetch()  browser: reads the file again after it changed on its server, and answers its text
 *   editor()   Erga's editor came on the page, or left it (the event erga-editing): asks for the live copy again,
 *              and answers the text to show
 *   caret(from, to)  Erga: where this person's caret is in the file, for the others (null: not in it)
 * `remote(text, changes)` hears a change that someone else made to the live copy: the new text, and (when Erga says
 * them) its replacements, each one in the text after the ones before it. `carets(list)` hears where the others'
 * carets are in the live copy: [{ name, color, from, to }].
 */
export async function openFile(url, path, remote, carets) {
  let base = await fetchText(url);
  // (Erga's address of a document's files starts with a pass that changes: /t/<pass>/. The key is the path after it.)
  const key = KEY + url.pathname.replace(/^\/t\/[^/]+\/(?:@[^/]+\/)?/, "/");
  const draft = storage.get(key);
  // Edits kept here are edits of one version of the file: when the file itself has changed since, the file shows,
  // and the edits wait (`older`, kept too) until the person takes them or drops them.
  const same = draft?.base == base && typeof draft.text == "string";
  let text = same ? draft.text : base,
    older = same ? (draft.older ?? null) : typeof draft?.text == "string" && draft.text != base ? draft.text : (draft?.older ?? null),
    kept = true,
    live = null,
    unhear = null,
    unsee = null,
    asked = 0;
  const keep = () => (kept = storage.set(key, text == base && older == null ? null : { base, text, ...(older == null ? {} : { older }) }));
  if (draft) keep();
  return {
    get text() {
      return text;
    },
    get home() {
      return live ? "erga" : "browser";
    },
    changed: () => !live && text != base,
    kept: () => kept,
    older: () => older,
    forget() {
      const was = older;
      older = null;
      keep();
      return was;
    },
    async editor() {
      const run = ++asked;
      const found = await ergaFile(path);
      if (run != asked) return text;
      unhear?.();
      unhear = null;
      unsee?.();
      unsee = null;
      // (The caret that the copy before had in the file goes with it: the person may edit no longer.)
      live?.caret?.(null);
      live = found;
      if (!live) carets?.([]);
      // The live copy is the file: edits that this browser kept of an older version go.
      if (live) {
        text = base = live.text;
        older = null;
        keep();
        unhear =
          live.subscribe?.((now, changes) => {
            text = base = unix(now);
            // (The changes are places in the text as Erga has it: with other line ends, they are not said.)
            remote(text, text == now ? changes : undefined);
          }) ?? null;
        if (carets) unsee = live.carets?.(carets) ?? null;
      }
      return text;
    },
    async refetch() {
      const clean = text == base;
      base = await fetchText(url);
      if (clean) text = base;
      keep();
      return base;
    },
    write(next, edit) {
      text = next;
      if (!live) return void keep();
      base = next;
      live.replace(edit.from, edit.to, edit.insert);
    },
    caret: (from, to) => live?.caret?.(from, to),
    discard() {
      text = base;
      keep();
      return base;
    },
  };
}
