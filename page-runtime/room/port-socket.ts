// Adapts the viewer shell's MessagePort (relay) to the minimal WebSocket surface Collab expects,
// and bridges comment list/resolve/reopen ops (and the editors' list for "@") to the shell over postMessage without any edit key in the document frame.

import { PING, PONG } from "../../contracts/room/socket";
import type { People } from "../../contracts/page/editor";

const COMMENT_TIMEOUT_MS = 15_000;

/**
 * Narrow comments shell bridge: sends only `list`, `resolve`, `reopen`, `people` and a picture's `image` requests to the viewer
 * shell over
 * postMessage (handled by client/common/comment-box.ts with the person's first-party session), so the document frame
 * needs no edit key for comments. Comment writes (add, reply, edit) stay strictly inside the shell's comment box.
 */
export function makeCommentBridge(shell: string) {
  let seq = 0;
  const waits = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();

  function call(op: "comment" | "comments" | "mention_people" | "image", args: Record<string, unknown>): Promise<unknown> {
    const id = ++seq;
    let msg:
      | { type: "erga-comment-op"; id: number; op: "list"; page?: string }
      | { type: "erga-comment-op"; id: number; op: "resolve" | "reopen"; thread: string }
      | { type: "erga-comment-op"; id: number; op: "people" }
      | { type: "erga-comment-op"; id: number; op: "image"; image: string };
    const action = args.action;
    if (op == "mention_people") msg = { type: "erga-comment-op", id, op: "people" };
    else if (op == "image" && typeof args.id == "string") msg = { type: "erga-comment-op", id, op: "image", image: args.id };
    else if (op == "comments")
      msg = { type: "erga-comment-op", id, op: "list", ...(typeof args.page == "string" ? { page: args.page } : {}) };
    else if ((action === "resolve" || action === "reopen") && typeof args.thread == "string" && args.thread)
      msg = { type: "erga-comment-op", id, op: action, thread: args.thread };
    else return Promise.reject(new Error("Unsupported comment action."));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!waits.delete(id)) return;
        reject(new Error("The server didn't answer. Check the connection, and try again."));
      }, COMMENT_TIMEOUT_MS);
      waits.set(id, { resolve, reject, timer });
      try {
        window.parent.postMessage(msg, shell);
      } catch {
        clearTimeout(timer);
        waits.delete(id);
        reject(new Error("The viewer connection is gone."));
      }
    });
  }

  function receive(data: Record<string, unknown>): void {
    const id = typeof data.id == "number" ? data.id : null;
    if (id == null) return;
    const w = waits.get(id);
    if (!w) return;
    waits.delete(id);
    clearTimeout(w.timer);
    if (data.ok === true) w.resolve(data.result);
    else
      w.reject(
        new Error(
          typeof data.error == "string" && data.error ? data.error : "The server didn't answer. Check the connection, and try again."
        )
      );
  }

  function stop(): void {
    for (const [, w] of waits) {
      clearTimeout(w.timer);
      w.reject(new Error("The editor stopped."));
    }
    waits.clear();
  }

  /** The editors to mention with "@" in the page's text (templates/shared/text/ui/slash.ts). */
  const people = () => call("mention_people", {}).then((r) => (r as { people: People }).people);
  /** A comment's picture's bytes, by its id. */
  const picture = (id: string) => call("image", { id }).then((b) => (b instanceof Blob ? b : Promise.reject(new Error("No picture."))));

  return { call, receive, stop, people, picture };
}

/** A direct socket gives only the code. The relay also says whether the shell already knows this room. */
export type RoomClose = { code: number; known?: boolean };

/**
 * The room's socket for the frame's editor, as the shell relays it over `port` (client/shell/shell-room.ts): `create`
 * makes it (and again after it closed). `start`: the start's answer that the shell asked for (the hello and the room's
 * whole state), which the port says first; null if it has none, which the room's own messages say too.
 */
export function makePortSocket(port: MessagePort): { create: () => WebSocket; start: Promise<ArrayBuffer | null> } {
  let connects = 0;
  let gotStart!: (bytes: ArrayBuffer | null) => void;
  const start = new Promise<ArrayBuffer | null>((r) => (gotStart = r));
  const create = () => {
    const reattach = connects++ > 0;
    let readyState: number = WebSocket.CONNECTING;
    const sock = {
      binaryType: "arraybuffer" as BinaryType,
      bufferedAmount: 0,
      get readyState() {
        return readyState;
      },
      onopen: null as ((ev: Event) => void) | null,
      onmessage: null as ((ev: MessageEvent) => void) | null,
      onclose: null as ((ev: RoomClose) => void) | null,
      onerror: null as ((ev: Event) => void) | null,
      send(data: string | ArrayBuffer | ArrayBufferView) {
        if (readyState != WebSocket.OPEN) return;
        if (typeof data == "string") {
          if (data == PING)
            queueMicrotask(() => {
              if (readyState == WebSocket.OPEN) sock.onmessage?.(new MessageEvent("message", { data: PONG }));
            });
          else port.postMessage({ type: "text", data });
          return;
        }
        const buf =
          data instanceof ArrayBuffer
            ? data.slice(0)
            : (data.buffer as ArrayBuffer).slice(data.byteOffset, data.byteOffset + data.byteLength);
        port.postMessage(buf, [buf]);
      },
      close() {
        if (readyState == WebSocket.CLOSED) return;
        readyState = WebSocket.CLOSED;
        port.onmessage = null;
        try {
          port.postMessage({ type: "detach" });
        } catch {}
      },
    };
    port.onmessage = (e: MessageEvent) => {
      const d = e.data;
      if (d?.type == "start") return gotStart(d.bytes instanceof ArrayBuffer ? d.bytes : null);
      // (The room's messages are its state: the start is not waited for. "open" alone says nothing: the socket may
      // have closed before its hello, with nothing on it.)
      if (d instanceof ArrayBuffer) gotStart(null);
      if (d instanceof ArrayBuffer) {
        if (readyState == WebSocket.CONNECTING) {
          readyState = WebSocket.OPEN;
          sock.onopen?.(new Event("open"));
        }
        if (readyState == WebSocket.OPEN) sock.onmessage?.(new MessageEvent("message", { data: d }));
        return;
      }
      if (d?.type == "open") {
        if (readyState == WebSocket.CONNECTING) {
          readyState = WebSocket.OPEN;
          sock.onopen?.(new Event("open"));
        }
      } else if (d?.type == "close") {
        if (readyState != WebSocket.CLOSED) {
          readyState = WebSocket.CLOSED;
          sock.onclose?.({ code: typeof d.code == "number" ? d.code : 1006, known: d.known === true });
        }
      } else if (d?.type == "text" && typeof d.data == "string" && readyState == WebSocket.OPEN) {
        sock.onmessage?.(new MessageEvent("message", { data: d.data }));
      }
    };
    if (reattach) port.postMessage({ type: "attach" });
    return sock as unknown as WebSocket;
  };
  return { create, start };
}
