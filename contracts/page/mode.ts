// The viewer's one word to the page's editor (frame.ts), by postMessage from the viewer's origin: edit, standby or
// view. Standby says all that edit says: the editor joins the room and waits there, off the page, so the next edit
// finds it in the room (it shows nobody there: a person who views has no presence). Edit
// says where the document is (`doc`: its address on the viewer's origin, https://<host>/d/<id>, under which its
// socket and its files are), the edit key that opens them (server/documents/edit-key.ts; the viewer gives a new one
// before the last ends, for the next socket), who this tab is (`me`: the room attributes the edits to the key's person;
// this is how the editor shows them), which of the document's pages this is (`path`), this tab's own mark (`tab`: its
// presence in the room carries it, so the viewer knows its own page's caret), how
// much of the window's bottom the viewer's alerts take (`notes`, in px: the editor's own notes sit over them; when it
// changes, the viewer says "erga-notes" with the new height), how much of the window's two bottom corners the viewer's
// own button takes (`corners`: left and right, in px; the editor's row of tools on a phone keeps clear of it; when it
// changes, the viewer says "erga-corners"), and what the tests set (`timescale`, `check`). `comment`: for a person who may comment and not edit (a commenter:
// client/viewer/comment.ts sends it): the comments alone, on a page that nothing here changes.

import type { Author } from "../../shared/author";

export type EditMode =
  | {
      type: "erga-mode";
      mode: "edit" | "standby";
      doc: string;
      key: string;
      /** Parent-fetch prototype: Yjs sync and awareness travel over the transferred MessagePort instead of a keyed WebSocket. */
      relay?: true;
      me: Author;
      path: string;
      tab: string;
      notes: number;
      corners: [number, number];
      timescale?: number;
      check?: boolean;
      comment?: true;
    }
  | { type: "erga-mode"; mode: "view" };
