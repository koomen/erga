// The viewer's one word to the page's editor (frame.ts), by postMessage from the viewer's origin: edit, standby or
// view. Standby says all that edit says: the editor joins the room and waits there, off the page, so the next edit
// finds it in the room (it shows nobody there: a person who views has no presence). Edit
// says where the document is (`doc`: its address on the viewer's origin, https://<host>/d/<id>), who this tab is
// (`me`: the room attributes the edits to the shell's session; this is how the editor shows them), which of the
// document's pages this is (`path`), this tab's own mark (`tab`: its presence in the room carries it, so the viewer
// knows its own page's caret), how much of the window's bottom the viewer's alerts take (`notes`, in px), how much of
// the window's two bottom corners the viewer's own button takes (`corners`: left and right, in px), and what the tests
// set (`timescale`, `check`). Yjs sync and awareness travel over the transferred MessagePort from the viewer shell
// (zero edit keys and zero pages-origin sockets). `comment`: for a person who may comment and not edit (a commenter:
// client/viewer/comment.ts sends it): the comments alone, on a page that nothing here changes.

import type { Author } from "../../shared/author";

export type EditMode =
  | {
      type: "erga-mode";
      mode: "edit" | "standby";
      doc: string;
      me: Author;
      path: string;
      tab: string;
      notes: number;
      corners: [number, number];
      timescale?: number;
      check?: boolean;
      comment?: true;
      handle?: string;
    }
  | { type: "erga-mode"; mode: "view" };
