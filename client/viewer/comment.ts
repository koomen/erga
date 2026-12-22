// Comments for a person who may comment and not edit (a commenter: server/documents/view.ts). The page in the frame
// runs its half of the editor for the comments alone (contracts/page/mode.ts, `comment`): read-only, with a "Comment"
// button at the selection. Zero edit keys: the viewer opens one read-only shell relay WebSocket on the app origin and
// transfers a MessagePort to the frame for read-only Yjs sync (anchor resolution) and live comment events. Comment
// writes (add, reply, edit) go from the box this window draws over the page, with the person's session
// (client/common/comment-box.ts). The page answers "erga-commenting" once its comments are up: from then on it shows
// each change in place, and the viewer's own reload stops (client/viewer/live.ts reads the class).

import { decodeFromPage } from "../../contracts/page/messages";
import { commentHandle, asUser } from "../common/tools";
import { mountCommentBox } from "../common/comment-box";
import type { DocName, Hello } from "../../contracts/http/document";
import { showDocumentTitle } from "./nav";
import { live } from "../live/client";

export type Commenter = { user: string; name: string; color: string; avatar?: string };

export function mountComment(base: string, me: Commenter): void {
  const tab = Math.random().toString(36).slice(2);
  const page = () => document.querySelector<HTMLMetaElement>('meta[name="erga-page"]')?.content || "index.html";
  // The box a comment is typed in, over the page (client/common/comment-box.ts): it sends with the person's session.
  mountCommentBox(base.replace(/^\/d\//, ""), page);
  let out = false;
  let room: import("../shell/shell-room").ShellRoom | null = null;
  let pendingPort: MessagePort | null = null;
  let roomPortSent = false;
  let roomPortByNav = false;
  const attach = (port: MessagePort) => {
    if (room) room.attachRoomPort(port);
    else {
      pendingPort?.close();
      pendingPort = port;
    }
  };
  void import("../shell/shell-room").then(({ ShellRoom }) => {
    if (out) return;
    const r = new ShellRoom({
      url: () =>
        `${location.protocol == "https:" ? "wss:" : "ws:"}//${location.host}${asUser(`${base}/api/room?events=1&shell=1&relay=1&comments=1`)}`,
      relay: true,
      onEvent(msg) {
        const name = msg.type == "hello" ? (msg as Hello).info.docName : msg.type == "name" ? (msg.name as DocName) : null;
        if (name) showDocumentTitle(name);
      },
      onPresence: () => {},
      onStatus: () => {},
    });
    room = r;
    if (pendingPort) {
      const p = pendingPort;
      pendingPort = null;
      r.attachRoomPort(p);
    }
  });
  const say = () => {
    if (out) return;
    let transfer: Transferable[] | undefined;
    let ch: MessageChannel | null = null;
    if (!roomPortSent) {
      ch = new MessageChannel();
      transfer = [ch.port2];
    }
    const sent = ergaFrames.send(
      {
        type: "erga-mode",
        mode: "edit",
        comment: true,
        handle: commentHandle(),
        doc: location.origin + base,
        me: { ...me, kind: "person" },
        path: page(),
        tab,
        notes: 0,
        corners: [0, 0],
      },
      transfer
    );
    if (ch) {
      if (sent) {
        attach(ch.port1);
        roomPortSent = true;
      } else {
        ch.port1.close();
        ch.port2.close();
      }
    }
  };
  live((l) =>
    l.signedOut(() => {
      out = true;
      room?.signedOut();
      pendingPort?.close();
      pendingPort = null;
      ergaFrames.send({ type: "erga-out" });
    })
  );
  addEventListener("message", (e) => {
    if (!ergaFrames.from(e)) return;
    const m = decodeFromPage(e.data);
    if (m?.type == "erga-nav") {
      roomPortSent = false;
      roomPortByNav = false;
      document.body.classList.remove("erga-commenting");
      say();
      roomPortByNav = roomPortSent;
    } else if (m?.type == "erga-hello") {
      if (!roomPortByNav) roomPortSent = false;
      roomPortByNav = false;
      say();
    } else if (m?.type == "erga-commenting") document.body.classList.add("erga-commenting");
  });
  say();
}
