// Deterministic test-double helpers for System 2 (Bridge) oracle drivers.
// Pure driver harness utilities only (never imported by oracle models).

import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, type FSWatcher, type watch } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Y from "yjs";
import type {
  AgentDriver,
  AgentHandle,
  AgentProcess,
  DriverEvent,
  LocalAttachment,
  ModelOption,
  OpenSessionOptions,
} from "../../../bridge/drivers/stdio.ts";
import { nextDocsStart, PING, PONG, readVectors, startParts } from "../../../contracts/room/socket.ts";
import {
  Decoder,
  Encoder,
  MSG_AWARENESS,
  MSG_QUERY_AWARENESS,
  MSG_SYNC,
  readSyncMessage,
  writeSyncStep1,
  writeUpdate,
} from "../../../contracts/room/yjs.ts";
import { DocSet, isTextPath, roomInfo, assetAt, dropFile, putAsset, putText, textAt, texts } from "../../../document/model/content.ts";
import { isText } from "../../../document/store/blobs.ts";

/** Yields `turns` macrotask turns (zero fixed timer pauses). */
export async function flushTurns(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/** Runs `fn` with an isolated temp directory and removes it unconditionally. */
export async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Runs `fn` with temporary `process.env` overrides and restores originals in `finally`. */
export async function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => Promise<T> | T): Promise<T> {
  const prev = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(overrides)) {
    prev.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of prev) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** Runs `fn` with a scoped `globalThis.fetch` replacement restored in `finally`. */
export async function withFetchStub<T>(
  handler: (input: string | URL | Request, init?: RequestInit) => Promise<Response> | Response,
  fn: () => Promise<T> | T
): Promise<T> {
  const orig = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => handler(input, init)) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = orig;
  }
}

/** Captures scheduled setTimeout callbacks so async reconnect backoff can be driven deterministically without wall-clock sleeps. */
export async function withControlledTimers<T>(
  fn: (timers: { count(): number; delays(): number[]; fireNext(): boolean; fireAll(): number }) => Promise<T> | T
): Promise<T> {
  const origSet = globalThis.setTimeout;
  const origClear = globalThis.clearTimeout;
  let nextId = 1;
  const queued = new Map<number, { fn: () => void; ms: number }>();

  globalThis.setTimeout = ((cb: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const id = nextId++;
    queued.set(id, { fn: () => cb(...args), ms: Number(ms ?? 0) });
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;

  globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    queued.delete(id as unknown as number);
  }) as typeof clearTimeout;

  const fireNext = (): boolean => {
    const first = queued.entries().next();
    if (first.done) return false;
    const [id, entry] = first.value;
    queued.delete(id);
    entry.fn();
    return true;
  };
  const fireAll = (): number => {
    let fired = 0;
    for (const [id, entry] of [...queued.entries()]) {
      queued.delete(id);
      entry.fn();
      fired++;
    }
    return fired;
  };

  try {
    return await fn({ count: () => queued.size, delays: () => [...queued.values()].map((e) => e.ms), fireNext, fireAll });
  } finally {
    globalThis.setTimeout = origSet;
    globalThis.clearTimeout = origClear;
  }
}

type WsListener = (ev: Record<string, unknown>) => void;

/** Deterministic in-memory WebSocket implementing the subset used by bridge-client and yjs-sync. */
export class VirtualWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;

  readyState = VirtualWebSocket.CONNECTING;
  binaryType = "blob";
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly sentText: string[] = [];
  readonly sentBinary: Uint8Array[] = [];
  closedByClient = false;
  closeCode: number | undefined;
  closeReason: string | undefined;

  onopen: WsListener | null = null;
  onmessage: WsListener | null = null;
  onclose: WsListener | null = null;
  onerror: WsListener | null = null;

  private listeners = new Map<string, Set<WsListener>>();
  private onClientSend?: (ws: VirtualWebSocket, data: string | Uint8Array) => void;

  constructor(
    url: string,
    opts?: { headers?: Record<string, string> },
    onClientSend?: (ws: VirtualWebSocket, data: string | Uint8Array) => void
  ) {
    this.url = url;
    this.headers = { ...(opts?.headers ?? {}) };
    this.onClientSend = onClientSend;
  }

  addEventListener(type: string, fn: WsListener): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: WsListener): void {
    this.listeners.get(type)?.delete(fn);
  }

  private dispatch(type: string, ev: Record<string, unknown>): void {
    const prop = (this as unknown as Record<string, WsListener | null>)[`on${type}`];
    if (prop) prop(ev);
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev);
  }

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.readyState != VirtualWebSocket.OPEN) throw new Error("VirtualWebSocket not open");
    if (typeof data == "string") {
      this.sentText.push(data);
      this.onClientSend?.(this, data);
      return;
    }
    const bytes =
      data instanceof ArrayBuffer ? new Uint8Array(data.slice(0)) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
    this.sentBinary.push(bytes);
    this.onClientSend?.(this, bytes);
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState == VirtualWebSocket.CLOSED) return;
    this.closedByClient = true;
    this.closeCode = code;
    this.closeReason = reason;
    this.readyState = VirtualWebSocket.CLOSED;
    this.dispatch("close", { code, reason, wasClean: true });
  }

  serverOpen(): void {
    if (this.readyState != VirtualWebSocket.CONNECTING) return;
    this.readyState = VirtualWebSocket.OPEN;
    this.dispatch("open", {});
  }

  serverSendText(text: string): void {
    if (this.readyState != VirtualWebSocket.OPEN) return;
    this.dispatch("message", { data: text });
  }

  serverSendBinary(bytes: Uint8Array): void {
    if (this.readyState != VirtualWebSocket.OPEN) return;
    const copy = bytes.slice();
    this.dispatch("message", { data: this.binaryType == "arraybuffer" ? copy.buffer : copy });
  }

  serverClose(code = 1000, reason = ""): void {
    if (this.readyState == VirtualWebSocket.CLOSED) return;
    this.closeCode = code;
    this.closeReason = reason;
    this.readyState = VirtualWebSocket.CLOSED;
    this.dispatch("close", { code, reason, wasClean: code == 1000 });
  }

  serverError(): void {
    this.dispatch("error", { message: "virtual socket error" });
  }
}

export interface VirtualWsHub {
  readonly sockets: VirtualWebSocket[];
  last(): VirtualWebSocket | undefined;
}

/** Runs `fn` with a scoped `globalThis.WebSocket` backed by `VirtualWebSocket`. */
export async function withVirtualWebSocket<T>(
  opts: {
    onConnect?: (ws: VirtualWebSocket) => void;
    onSend?: (ws: VirtualWebSocket, data: string | Uint8Array) => void;
  },
  fn: (hub: VirtualWsHub) => Promise<T> | T
): Promise<T> {
  const sockets: VirtualWebSocket[] = [];
  const orig = globalThis.WebSocket;
  class ScopedWebSocket extends VirtualWebSocket {
    constructor(url: string | URL, init?: { headers?: Record<string, string> }) {
      super(String(url), init, opts.onSend);
      sockets.push(this);
      opts.onConnect?.(this);
    }
  }
  globalThis.WebSocket = ScopedWebSocket as unknown as typeof WebSocket;
  try {
    return await fn({ sockets, last: () => sockets.at(-1) });
  } finally {
    globalThis.WebSocket = orig;
  }
}

const sha1Short = (bytes: Uint8Array) => createHash("sha1").update(bytes).digest("hex").slice(0, 16);
/** A blob's name in Erga's blob store, and its hash in the document (room.ts, putBlob): its sha-256. */
export const sha256Hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** In-memory Erga document room supporting GET /api/start, /api/files/*, and WS /api/room. */
export class VirtualYjsRoom {
  doc = new DocSet();
  epoch: string;
  readonly binaryFiles = new Map<string, Uint8Array>();
  readonly sockets = new Set<VirtualWebSocket>();
  readonly httpLog: { method: string; path: string; status: number }[] = [];
  startStatus = 200;
  uploadStatus = 200;
  /** A document with no blob store (one on disk) keeps a text of any size as text (uploads.ts, `!blobs ||`). */
  blobs = true;
  deleteStatus = 200;
  autoOpen = true;

  constructor(
    readonly docId: string,
    epoch = "ep-1"
  ) {
    this.epoch = epoch;
    roomInfo(this.doc).set("epoch", epoch);
    this.attachDocListener(this.doc);
  }

  private attachDocListener(doc: DocSet): void {
    doc.tree.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin === "ws-client") return;
      const e = new Encoder();
      e.writeUint(MSG_SYNC);
      writeUpdate(e, update);
      const payload = e.toBytes();
      for (const ws of this.sockets) {
        if (ws.readyState == VirtualWebSocket.OPEN) ws.serverSendBinary(payload);
      }
    });
  }

  setText(path: string, text: string): void {
    this.doc.transact(() => {
      const cur = textAt(this.doc, path);
      if (cur) {
        cur.delete(0, cur.length);
        cur.insert(0, text);
      } else putText(this.doc, path, new Y.Text(text));
    }, "server");
  }

  deleteText(path: string): void {
    this.doc.transact(() => {
      dropFile(this.doc, path);
    }, "server");
  }

  setAsset(path: string, bytes: Uint8Array): void {
    this.binaryFiles.set(path, bytes.slice());
    this.doc.transact(() => {
      // (As Erga keeps it: a blob by its sha-256 when the document has a blob store, else the room's short digest.)
      putAsset(this.doc, path, this.blobs ? sha256Hex(bytes) : sha1Short(bytes));
    }, "server");
  }

  resetEpoch(newEpoch: string, initialFiles: Record<string, string>): void {
    this.doc.destroy();
    this.doc = new DocSet();
    this.epoch = newEpoch;
    roomInfo(this.doc).set("epoch", newEpoch);
    this.attachDocListener(this.doc);
    for (const [p, text] of Object.entries(initialFiles)) this.setText(p, text);
    for (const ws of [...this.sockets]) {
      this.sockets.delete(ws);
      ws.serverClose(4409, "stale epoch");
    }
  }

  snapshotTexts(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [p, t] of texts(this.doc)) {
      out[p] = t.toString();
    }
    return out;
  }

  handleFetch(input: string | URL | Request, init?: RequestInit): Response {
    const url = new URL(typeof input == "string" ? input : input instanceof URL ? input.toString() : input.url);
    const method = (init?.method ?? "GET").toUpperCase();
    const prefix = `/d/${this.docId}`;
    if (url.pathname == `${prefix}/api/start`) {
      const status = this.startStatus;
      this.httpLog.push({ method, path: url.pathname, status });
      if (status != 200) return new Response(`start error ${status}`, { status });
      // As the host answers (document/api/http.ts), in answers of a few structs: a start of many answers.
      const have = method == "POST" ? (init!.body as Uint8Array) : new Uint8Array();
      const { parts, next } = nextDocsStart(this.doc.all(), readVectors(have), 64, 16);
      const e = new Encoder();
      for (const bytes of startParts({ epoch: this.epoch }, parts, next)) e.writeRaw(bytes);
      return new Response(e.toBytes(), { status: 200 });
    }
    const docAssetPrefix = `${prefix}/doc/`;
    if (method == "GET" && url.pathname.startsWith(docAssetPrefix)) {
      const rel = url.pathname
        .slice(docAssetPrefix.length)
        .split("/")
        .map((s) => decodeURIComponent(s))
        .join("/");
      const bytes = this.binaryFiles.get(rel);
      const status = bytes ? 200 : 404;
      this.httpLog.push({ method, path: `/doc/${rel}`, status });
      return bytes ? new Response(new Uint8Array(bytes), { status: 200 }) : new Response("not found", { status: 404 });
    }
    const filesPrefix = `${prefix}/api/files/`;
    if (url.pathname.startsWith(filesPrefix)) {
      const rel = url.pathname
        .slice(filesPrefix.length)
        .split("/")
        .map((s) => decodeURIComponent(s))
        .join("/");
      if (method == "GET") {
        const bytes = this.binaryFiles.get(rel);
        const status = bytes ? 200 : 404;
        this.httpLog.push({ method, path: `/files/${rel}`, status });
        return bytes ? new Response(new Uint8Array(bytes), { status: 200 }) : new Response("not found", { status: 404 });
      }
      if (method == "PUT") {
        const status = this.uploadStatus;
        this.httpLog.push({ method, path: `/files/${rel}`, status });
        if (status != 200) return new Response("upload fail", { status });
        const raw: unknown = init?.body;
        const bytes: Uint8Array =
          raw instanceof Uint8Array
            ? new Uint8Array(raw)
            : raw instanceof ArrayBuffer
              ? new Uint8Array(raw.slice(0))
              : typeof raw == "string"
                ? new TextEncoder().encode(raw)
                : new Uint8Array();
        // As Erga decides a file's kind as it arrives (document/api/uploads.ts, addBytes): a text in the room, else a
        // blob that takes the text's place (room.ts, putBlob).
        if (isText(rel, bytes) || (!this.blobs && isTextPath(rel))) {
          this.binaryFiles.delete(rel);
          this.doc.transact(() => dropFile(this.doc, rel), "server");
          this.setText(rel, new TextDecoder().decode(bytes));
        } else {
          this.doc.transact(() => dropFile(this.doc, rel), "server");
          this.setAsset(rel, bytes);
        }
        return Response.json({ ok: true, path: rel, ...(assetAt(this.doc, rel) != null ? { hash: assetAt(this.doc, rel) } : {}) });
      }
      if (method == "DELETE") {
        const status = this.deleteStatus;
        this.httpLog.push({ method, path: `/files/${rel}`, status });
        if (status != 200) return new Response("delete fail", { status });
        this.binaryFiles.delete(rel);
        this.doc.transact(() => {
          dropFile(this.doc, rel);
        }, "server");
        return new Response("ok", { status: 200 });
      }
    }
    this.httpLog.push({ method, path: url.pathname, status: 404 });
    return new Response("not found", { status: 404 });
  }

  onWsConnect(ws: VirtualWebSocket): void {
    const url = new URL(ws.url);
    if (!url.pathname.endsWith(`/d/${this.docId}/api/room`)) return;
    this.sockets.add(ws);
    ws.addEventListener("close", () => this.sockets.delete(ws));
    if (this.autoOpen) {
      queueMicrotask(() => {
        if (ws.readyState != VirtualWebSocket.CONNECTING) return;
        const reqEpoch = url.searchParams.get("epoch");
        if (reqEpoch && reqEpoch != this.epoch) {
          ws.serverOpen();
          ws.serverClose(4409, "stale epoch");
          return;
        }
        ws.serverOpen();
        const e = new Encoder();
        e.writeUint(MSG_SYNC);
        writeSyncStep1(e, this.doc.tree);
        ws.serverSendBinary(e.toBytes());
      });
    }
  }

  onWsSend(ws: VirtualWebSocket, data: string | Uint8Array): void {
    if (typeof data == "string") {
      if (data == PING) ws.serverSendText(PONG);
      return;
    }
    const dec = new Decoder(data);
    const kind = dec.readUint();
    if (kind == MSG_SYNC) {
      const enc = new Encoder();
      enc.writeUint(MSG_SYNC);
      readSyncMessage(dec, enc, this.doc.tree, "ws-client");
      if (enc.toBytes().length > 1) ws.serverSendBinary(enc.toBytes());
      return;
    }
    if (kind == MSG_AWARENESS || kind == MSG_QUERY_AWARENESS) return;
  }
}

export interface VirtualAcpServer {
  send(msg: Record<string, unknown>): void;
  sendStderr(text: string): void;
  closeStdout(): void;
  readonly received: Record<string, unknown>[];
  readonly spawnedArgs: string[][];
  readonly killed: boolean;
}

/** Runs `fn` with a scoped `Bun.spawn` backed by an in-memory JSON-RPC ACP stream. */
export async function withVirtualAcpSpawn<T>(
  onRequest: (msg: Record<string, unknown>, server: VirtualAcpServer) => void,
  fn: (server: VirtualAcpServer) => Promise<T> | T
): Promise<T> {
  const origSpawn = Bun.spawn;
  const enc = new TextEncoder();
  const received: Record<string, unknown>[] = [];
  const spawnedArgs: string[][] = [];
  let stdoutCtrl: ReadableStreamDefaultController<Uint8Array> | null = null;
  let stderrCtrl: ReadableStreamDefaultController<Uint8Array> | null = null;
  let stdoutClosed = false;
  let stderrClosed = false;
  let killed = false;

  const server: VirtualAcpServer = {
    send: (msg) => {
      if (!stdoutClosed && stdoutCtrl) stdoutCtrl.enqueue(enc.encode(JSON.stringify(msg) + "\n"));
    },
    sendStderr: (text) => {
      if (!stderrClosed && stderrCtrl) stderrCtrl.enqueue(enc.encode(text));
    },
    closeStdout: () => {
      if (!stdoutClosed && stdoutCtrl) {
        stdoutClosed = true;
        stdoutCtrl.close();
      }
      if (!stderrClosed && stderrCtrl) {
        stderrClosed = true;
        stderrCtrl.close();
      }
    },
    received,
    spawnedArgs,
    get killed() {
      return killed;
    },
  };

  const fakeSpawn = (cmd: string[]) => {
    spawnedArgs.push([...cmd]);
    let inBuf = "";
    stdoutClosed = false;
    stderrClosed = false;
    const stdout = new ReadableStream<Uint8Array>({
      start(ctrl) {
        stdoutCtrl = ctrl;
      },
    });
    const stderr = new ReadableStream<Uint8Array>({
      start(ctrl) {
        stderrCtrl = ctrl;
      },
    });
    const proc = {
      stdin: {
        write(chunk: string | Uint8Array) {
          inBuf += typeof chunk == "string" ? chunk : new TextDecoder().decode(chunk);
          const lines = inBuf.split("\n");
          inBuf = lines.pop() ?? "";
          for (const line of lines) {
            if (!line.trim()) continue;
            const parsed = JSON.parse(line) as Record<string, unknown>;
            received.push(parsed);
            queueMicrotask(() => onRequest(parsed, server));
          }
          return 0;
        },
        end() {
          /* closed */
        },
      },
      stdout,
      stderr,
      kill() {
        killed = true;
        server.closeStdout();
      },
    };
    return proc as unknown as AgentProcess;
  };

  (Bun as unknown as { spawn: unknown }).spawn = fakeSpawn;
  try {
    return await fn(server);
  } finally {
    server.closeStdout();
    (Bun as unknown as { spawn: unknown }).spawn = origSpawn;
  }
}

export interface StubHandleRecord {
  readonly sessionId: string;
  readonly openOpts: OpenSessionOptions;
  readonly prompts: { text: string; rawText?: string; attachments?: readonly LocalAttachment[] }[];
  readonly answers: { callId: string; approve: boolean; choice?: string }[];
  readonly setModels: string[];
  closed: boolean;
  emit(ev: DriverEvent): void;
  triggerClose(): void;
}

/** Deterministic in-memory AgentDriver for ErgaDaemon tests. */
export function createStubDriver(
  id = "stub",
  label = "Stub Agent",
  behavior?: {
    models?: readonly ModelOption[];
    onPrompt?: (
      rec: StubHandleRecord,
      input: { text: string; rawText?: string; attachments?: readonly LocalAttachment[] }
    ) => Promise<void> | void;
  }
): { driver: AgentDriver; handles: StubHandleRecord[] } {
  const handles: StubHandleRecord[] = [];
  let seq = 0;
  const driver: AgentDriver = {
    id,
    label,
    async open(openOpts: OpenSessionOptions): Promise<AgentHandle> {
      const sessionId = openOpts.resumeId ?? `sess-${++seq}`;
      const evListeners = new Set<(ev: DriverEvent) => void>();
      const closeListeners = new Set<() => void>();
      let model: string | null = openOpts.model ?? behavior?.models?.[0]?.id ?? null;
      const rec: StubHandleRecord = {
        sessionId,
        openOpts,
        prompts: [],
        answers: [],
        setModels: [],
        closed: false,
        emit: (ev) => {
          for (const fn of [...evListeners]) fn(ev);
        },
        triggerClose: () => {
          if (rec.closed) return;
          rec.closed = true;
          for (const fn of [...closeListeners]) fn();
        },
      };
      handles.push(rec);
      return {
        get sessionId() {
          return sessionId;
        },
        get models() {
          return behavior?.models ?? [];
        },
        get model() {
          return model;
        },
        get closed() {
          return rec.closed;
        },
        async prompt(input) {
          rec.prompts.push(input);
          if (behavior?.onPrompt) {
            await behavior.onPrompt(rec, input);
          } else {
            rec.emit({ t: "busy", busy: true });
            rec.emit({ t: "text", delta: `reply:${input.text}` });
            rec.emit({ t: "busy", busy: false });
            rec.emit({ t: "turn_done" });
          }
        },
        async answer(callId, approve, choice) {
          rec.answers.push({ callId, approve, choice });
          return true;
        },
        async setModel(modelId) {
          rec.setModels.push(modelId);
          model = modelId;
          return true;
        },
        onEvent(fn) {
          evListeners.add(fn);
          return () => evListeners.delete(fn);
        },
        onClose(fn) {
          closeListeners.add(fn);
          return () => closeListeners.delete(fn);
        },
        async close() {
          rec.triggerClose();
        },
      };
    },
  };
  return { driver, handles };
}

export interface VirtualWatcherEntry {
  readonly dir: string;
  readonly listener: (event: string, filename: string | null) => void;
  closed: boolean;
}

/** Deterministic in-memory replacement for `node:fs.watch` (zero macOS fseventsd teardown stalls). */
export function createVirtualWatcher(opts?: { throwOnWatch?: boolean }): {
  readonly entries: VirtualWatcherEntry[];
  readonly watch: typeof watch;
  emit: (event: string, filename: string | null, dir?: string) => void;
} {
  const entries: VirtualWatcherEntry[] = [];
  const watchFn = ((dir: unknown, optionsOrListener?: unknown, maybeListener?: unknown) => {
    if (opts?.throwOnWatch) throw new Error("virtual watch unsupported");
    const listener = (typeof optionsOrListener === "function" ? optionsOrListener : maybeListener) as
      | ((event: string, filename: string | null) => void)
      | undefined;
    const entry: VirtualWatcherEntry = {
      dir: String(dir),
      listener: listener ?? (() => {}),
      closed: false,
    };
    entries.push(entry);
    return {
      close() {
        entry.closed = true;
      },
    } as unknown as FSWatcher;
  }) as unknown as typeof watch;
  return {
    entries,
    watch: watchFn,
    emit(event, filename, dir) {
      for (const e of entries) {
        if (!e.closed && (dir === undefined || e.dir === dir)) e.listener(event, filename);
      }
    },
  };
}
