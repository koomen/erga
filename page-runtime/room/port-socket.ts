// Adapts the viewer shell's MessagePort (parent_fetch_frames relay) to the minimal WebSocket surface Collab expects,
// carrying binary Yjs sync and awareness frames without an edit key in the document frame.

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

/** Comment ops from the page: keyed POST /api/tools/<op>, or empty stub in parent-fetch prototype mode (no edit key). */
export async function callCommentOp(m: ActiveEdit | null, op: "comment" | "comments", args: Record<string, unknown>): Promise<unknown> {
  if (!m) throw new Error("The editor stopped.");
  if (m.relay) {
    if (op == "comments") return { threads: [] };
    throw new Error("Comments aren't wired in the parent-fetch prototype yet.");
  }
  const id = new URL(m.doc).pathname.split("/").pop()!;
  const r = await fetch(`/api/tools/${op}?${new URLSearchParams({ doc: id, key: m.key })}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...args, document: id, page: m.path }),
  }).catch(() => null);
  const answer = (await r?.json().catch(() => null)) as { ok?: boolean; result?: unknown; error?: string } | null;
  if (!answer?.ok) throw new Error(answer?.error ?? "The server didn't answer. Check the connection, and try again.");
  return answer.result;
}

export function makePortSocket(port: MessagePort): () => WebSocket {
  let connects = 0;
  return () => {
    const reattach = connects++ > 0;
    let readyState: number = WebSocket.CONNECTING;
    const sock = {
      binaryType: "arraybuffer" as BinaryType,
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
