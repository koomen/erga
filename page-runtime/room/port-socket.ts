// Adapts the viewer shell's MessagePort (parent_fetch_frames relay) to the minimal WebSocket surface Collab expects,
// and bridges comment list/resolve/reopen ops to the shell over postMessage without an edit key in the document frame.

import { PING, PONG } from "../../contracts/room/socket";
import type { EditMode } from "../../contracts/page/mode";

type ActiveEdit = Exclude<EditMode, { mode: "view" }>;

/** Fetches GET /api/start for keyed mode, or resolves null in parent-fetch relay mode (where sync comes over the port). */
export function startRoomFetch(m: ActiveEdit): Promise<ArrayBuffer | null> {
  if (m.relay) return Promise.resolve(null);
  const here = location.origin + new URL(m.doc).pathname;
  return fetch(`${here}/api/start?${new URLSearchParams({ key: m.key })}`).then(
    (r) => (r.ok ? r.arrayBuffer() : null),
    () => null
  );
}

const COMMENT_TIMEOUT_MS = 15_000;

/**
 * Narrow comments shell bridge: sends only `list`, `resolve`, and `reopen` requests to the viewer shell over
 * postMessage (handled by client/common/comment-box.ts with the person's first-party session), so the document frame
 * needs no edit key for comments. Comment writes (add, reply, edit) stay strictly inside the shell's comment box.
 */
export function makeCommentBridge(shell: string) {
  let seq = 0;
  const waits = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();

  function call(op: "comment" | "comments", args: Record<string, unknown>): Promise<unknown> {
    const id = ++seq;
    let msg:
      | { type: "erga-comment-op"; id: number; op: "list" }
      | { type: "erga-comment-op"; id: number; op: "resolve" | "reopen"; thread: string };
    const action = args.action;
    if (op == "comments") msg = { type: "erga-comment-op", id, op: "list" };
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

  return { call, receive, stop };
}

export function makePortSocket(port: MessagePort): () => WebSocket {
  let connects = 0;
  return () => {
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
      onclose: null as ((ev: CloseEvent) => void) | null,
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
          sock.onclose?.({ code: typeof d.code == "number" ? d.code : 1006 } as CloseEvent);
        }
      } else if (d?.type == "text" && typeof d.data == "string" && readyState == WebSocket.OPEN) {
        sock.onmessage?.(new MessageEvent("message", { data: d.data }));
      }
    };
    if (reattach) port.postMessage({ type: "attach" });
    return sock as unknown as WebSocket;
  };
}
