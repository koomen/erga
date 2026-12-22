// `ergaEditor`, for the page's own script (server/pages/reader.ts puts it in a document's page): whether the editor is
// on it now for a person who may edit (`editing`, and data-erga-editing on its <html>, which the editor sets and takes
// off: page-runtime/room/frame.ts; for a person who may only comment its value is "comment", and `editing` is false), with
// the event erga-editing on the window as it changes, `call(edit, input)` for one of the page's own edits (its API:
// document/api/page-api.ts, shared/instructions.ts, "page-api"), which waits for the editor (window.__ergaCall:
// page-runtime/room/render.ts), `history` for whether the editor has a step to undo and one to redo ({ undo, redo }: a
// page's own Undo button shows it; window.__ergaHistory), `cleanClone(el)` for a copy of an element without the editor's own elements or attributes,
// and `file(path)` for a text file of the document beside the page (main.typ): its live text, to edit key by key
// (page-runtime/room/file-handle.ts: { text, replace(from, to, insert), subscribe(listener), caret(from, to), carets(listener) }). It answers null while the
// editor is not on the page, or for a file that the document has not as text: ask again at the event erga-editing.
// `file(path, { make: true })`: a file not there yet has a handle too, and its first edit makes it.
// `comment(el)` starts a new comment on an element's text (a deck's box, a board's frame, a table's cells), for a
// control of the page's own (a deck's box bar: templates/shared/deck/editor.js): its card opens as on a selection
// (window.__ergaComment: page-runtime/room/frame.ts), and "@agent" in it tells the person's agent which thing is meant.
// A comment with no text selected (⌘⌥M) is on a thing that the page names in its own words
// (`window.ergaAbout = () => "Selected: Ball, at 1.50 s"`: the thread keeps them, and an agent tagged in it reads them).
//
// `register(options)`: a page with an editor of its own says so, as its script first runs. Erga then keeps the text
// editor off the page (it is never loaded), and the page has room sync alone: this API. A page that wants both (a deck:
// its own boxes, and Erga's text editor in them) says `register({ text: true })`. A page that registers nothing has
// the text editor: a document, a project's page, plain HTML. window.__ergaText answers which, for the scripts that
// load the editor (page-runtime/reader/page-scripts.ts, page-runtime/room/frame.ts). With the text editor it may name its
// scopes, a CSS selector (`register({ text: true, scope: "body > section > *" })`): each element that matches is a
// text of its own, which no key leaves or joins to another (templates/shared/text/api/scope.ts). window.__ergaScope
// answers the selector. A page whose editor opens other files of its folder too (a paper's chapter) names their
// endings, `register({ opens: [".typ"] })`, at any time: a click on such a file in the editor's file tree is then the
// window's event erga-open (`detail.path`: the file in the document) in place of a new tab (contracts/page/opens.ts).
// window.__ergaOpens answers the endings, and the editor in the page hears a change of them (__ergaOpensSaid).
//
// `keys(on)`: a page that shows a row of keys of its own over a phone's keyboard says when the row shows and when it
// goes. For that time Erga's round agent button, which is in a bottom corner over the keyboard too, steps aside
// (client/styles/agent.css). window.__ergaKeys answers it, and the editor in the page hears a change (__ergaKeysSaid).

import { endsOf } from "../../contracts/page/opens";

type CallWindow = Window & {
  __ergaCallQueue?: [unknown, unknown, (r: unknown) => void][];
  __ergaCall?: (edit: unknown, input: unknown) => Promise<unknown>;
  ergaEditor?: {
    readonly editing: boolean;
    call(edit: string, input?: unknown): Promise<unknown>;
    readonly history: { undo: boolean; redo: boolean };
    cleanClone<T extends Element>(el: T): T;
    comment(el: Element): void;
    file(path: string, options?: { make?: boolean }): Promise<unknown>;
    register(options?: { text?: boolean; scope?: string; opens?: string[]; comments?: unknown }): void;
    keys(on: boolean): void;
  };
  __ergaHistory?: () => { undo: boolean; redo: boolean };
  __ergaComment?: (el: unknown) => void;
  __ergaFile?: (path: string, make?: boolean) => unknown;
  __ergaText?: () => boolean;
  __ergaScope?: () => string | null;
  __ergaOpens?: () => string[];
  __ergaOpensSaid?: () => void;
  __ergaComments?: () => unknown;
  __ergaKeys?: () => boolean;
  __ergaKeysSaid?: () => void;
};

export default function pageEditingApi(): void {
  const w = window as CallWindow;
  const q: [unknown, unknown, (r: unknown) => void][] = [];
  w.__ergaCallQueue = q;
  /** An editor of the page's own registered; and one of them asked for the text editor too. */
  let own = false,
    text = false,
    scope: string | null = null,
    opens: string[] = [],
    comments: unknown = null,
    keys = false;
  w.__ergaText = () => !own || text;
  w.__ergaScope = () => scope;
  w.__ergaOpens = () => opens;
  w.__ergaComments = () => comments;
  w.__ergaKeys = () => keys;
  w.ergaEditor = Object.freeze({
    get editing() {
      // ("comment": the editor is on the page for a person who may comment and not edit. No control of the page's edits.)
      return document.documentElement.getAttribute("data-erga-editing") === "";
    },
    call: (edit: string, input?: unknown) =>
      new Promise<unknown>((done) => {
        if (w.__ergaCall) void w.__ergaCall(edit, input ?? {}).then(done);
        else q.push([edit, input ?? {}, done]);
      }),
    get history() {
      return w.__ergaHistory?.() ?? { undo: false, redo: false };
    },
    comment: (el: Element) => w.__ergaComment?.(el),
    file: (path: string, options?: { make?: boolean }) => Promise.resolve(w.__ergaFile?.(path, options?.make === true) ?? null),
    register: (options?: { text?: boolean; scope?: string; opens?: string[]; comments?: unknown }) => {
      own = true;
      if (options?.comments) comments = options.comments;
      if (options?.text === true) text = true;
      if (typeof options?.scope == "string") scope = options.scope;
      if (options?.opens) {
        opens = endsOf(options.opens);
        w.__ergaOpensSaid?.();
      }
    },
    keys: (on: boolean) => {
      keys = on === true;
      w.__ergaKeysSaid?.();
    },
    cleanClone: <T extends Element>(el: T): T => {
      const copy = el.cloneNode(true) as T;
      for (const e of [copy, ...copy.querySelectorAll("*")]) {
        if (e != copy && e.localName.startsWith("erga-")) {
          e.remove();
          continue;
        }
        for (const a of [...e.attributes]) if (a.name.startsWith("data-erga") || a.name == "contenteditable") e.removeAttribute(a.name);
      }
      return copy;
    },
  });
}
