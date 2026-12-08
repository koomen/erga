// Comments for a person who may comment and not edit (a commenter: server/documents/view.ts). The page in the frame
// runs its half of the editor for the comments alone (contracts/page/mode.ts, `comment`): read-only, with a "Comment"
// button at the selection. This script says so to each page that comes in the frame, with an edit key for the document
// (POST <base>/api/key: it opens the room to read, and names the person for the comment ops), and a new key before
// the last one ends. A comment, a reply and an edit go from the box this window draws over the page, with the
// person's session (client/common/comment-box.ts), never with that key. The page answers "erga-commenting" once its comments are up: from then on it shows each change in
// place, and the viewer's own reload stops (client/viewer/live.ts reads the class).

import { decodeFromPage } from "../../contracts/page/messages";
import { asUser } from "../common/tools";
import { mountCommentBox } from "../common/comment-box";
import { live } from "../live/client";

export type Commenter = { user: string; name: string; color: string; avatar?: string };

export function mountComment(base: string, me: Commenter): void {
  const tab = Math.random().toString(36).slice(2);
  const page = () => document.querySelector<HTMLMetaElement>('meta[name="erga-page"]')?.content || "index.html";
  const parentFetch = document.querySelector<HTMLMetaElement>('meta[name="erga-parent-fetch"]')?.content == "1";
  // The box a comment is typed in, over the page (client/common/comment-box.ts): it sends with the person's session.
  mountCommentBox(base.replace(/^\/d\//, ""), page);
  let out = false;
  if (parentFetch) {
    // Parent-fetch relay mode: zero edit keys. The viewer opens one read-only shell relay WebSocket on the app origin
    // and transfers a MessagePort to the frame for read-only Yjs sync (anchor resolution) and live comment events.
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
        onEvent: () => {},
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
          relay: true,
          doc: location.origin + base,
          key: "",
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
    return;
  }
  let key = "";
  const say = () => {
    if (!key) return;
    ergaFrames.send({
      type: "erga-mode",
      mode: "edit",
      comment: true,
      doc: location.origin + base,
      key,
      me: { ...me, kind: "person" },
      path: page(),
      tab,
      notes: 0,
      corners: [0, 0],
    });
  };
  // Signed out (client/live/live.ts): no more keys are asked for, and the page's socket tries no more.
  live((l) =>
    l.signedOut(() => {
      out = true;
      ergaFrames.send({ type: "erga-out" });
    })
  );
  async function fresh() {
    if (out) return;
    const r = await fetch(asUser(base + "/api/key"), { method: "POST" }).catch(() => null);
    const k = r && r.ok ? ((await r.json().catch(() => null)) as { key?: string; expires?: number } | null) : null;
    if (k?.key) {
      key = k.key;
      say();
    }
    setTimeout(fresh, k?.expires ? Math.max(30_000, k.expires - Date.now() - 120_000) : 30_000);
  }
  // (After client/viewer/nav.ts's own listener: the meta erga-page names the page that came.)
  addEventListener("message", (e) => {
    if (!ergaFrames.from(e)) return;
    const m = decodeFromPage(e.data);
    if (m?.type == "erga-nav") {
      document.body.classList.remove("erga-commenting");
      say();
    } else if (m?.type == "erga-commenting") document.body.classList.add("erga-commenting");
  });
  void fresh();
}
