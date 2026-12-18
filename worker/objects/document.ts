// One document, as a Durable Object (on a deployed instance, and in local development
// alike): the Cloudflare side of document/api/host.ts. It gives the
// Document its storage, the server around it (the directory in D1, the
// other objects, the agent's settings), takes its WebSockets, wakes it for
// its alarm, and forwards the calls the rest of the Worker makes (RPC).
//
// Tabs' sockets use the hibernation API (ctx.acceptWebSocket): the object
// sleeps while they're idle and wakes for their next message, and each
// socket keeps what it is in its attachment. document/room/participants.ts joins them to
// the document whenever it opens; the document closes itself when nothing
// has happened for a while (ERGA_ROOM_IDLE_MS, a minute), so nothing keeps
// the object awake while tabs only sit open.
//
// The dev server's link to a document on disk (/api/mirror) is here too:
// the files then stay on disk, reached over that WebSocket (document/store/disk.ts).
// It's an ordinary socket: a document on disk never sleeps.

import * as Effect from "effect/Effect";
import { DurableObject } from "cloudflare:workers";
import type { DocumentDeps, FileData, OnDisk } from "../../document/life/document";
import { DocumentHost } from "../../document/api/host";
import type { ViewAnswer } from "../../document/api/view";
import type { TreeOp } from "../../document/model/pages";
import type { FileList, NameAnswer, TreeAnswer, TreeState } from "../../document/api/http";
import type { Tab } from "../../document/room/participants";
import { PING, PONG } from "../../contracts/room/socket";
import type { Who } from "../../server/directory/index.ts";
import type { Role } from "../../document/model/access";
import type { NamedRow } from "../../document/model/names";
import { descriptionKey } from "../../agents/models";
import { sandboxOf } from "../sandbox";
import type { Act } from "../../shared/attribution";
import type { RestoreResult, VersionsState } from "../../document/history/versions";
import { CommentTables, placeQuote, type CommentAnswer, type CommentCall } from "../../document/api/comments";
import { directoryOf, grantsOf } from "../d1";
import { forgetDecisions } from "../../server/documents/index.ts";
import { sharedText } from "../../server/pages/index.ts";
import { platform, siteOf } from "../platform";
import { domainsOf } from "../../server/sites/index.ts";
import { DiskLink } from "../../document/store/disk";
import type { Env } from "../env";
import { CALLS, throughDoor, type CallAnswer } from "./document-door";
import { RoomSocketQueue } from "./room-socket-queue";
import { grantEnds, refusedRequest, refusedViewer, roomChecks, sqlRefusals, tabFrom, tabSockets } from "./room-checks";
import { blobsOf } from "../blobs";
import { renderer } from "../app";
import { safeAvatar } from "../../shared/avatars";
import * as Duration from "effect/Duration";
import { timedBindings, timedCalls, timedEvent } from "../timing";

/** The new-document template's page, which a new page starts from. */
const TEMPLATE =
  Object.values(
    import.meta.glob("../../templates/doc/index.html", { query: "?raw", import: "default", eager: true }) as Record<string, string>
  )[0] ?? "";

/** The document's work, as the Worker's calls take it: a Promise (a failure rejects it, as a thrown error would). */
const run = Effect.runPromise;

const log = (line: string) => console.log(line);

export class DocumentObject extends DurableObject<Env> {
  /** The dev server's sockets (ordinary ones): a document on disk. */
  private mirrors = new Set<WebSocket>();
  /** Per-socket FIFO chain, 3 s throttled revocation checks, and eviction tombstones for room WebSockets. */
  private wsQueue = new RoomSocketQueue<WebSocket>({
    ...roomChecks(
      () => grantsOf(this.env),
      () => directoryOf(this.env)
    ),
    onRevoked: (who, grant) => {
      void this.evict(who, grant);
    },
    onUnsure: (who, grant) => {
      this.tabs.recheck(who, grant);
    },
    log: (line) => console.log(line),
    refusals: sqlRefusals(
      <T>(query: string, ...params: (string | number)[]) => this.ctx.storage.sql.exec(query, ...params).toArray() as T[]
    ),
  });
  /** A document on disk: its files, through the dev server. */
  private disk = new DiskLink({
    changed: (path) => {
      run(this.document.diskChanged(path)).catch((e) => console.log(`couldn't take ${path} from disk: ${e}`));
    },
    connected: () => {
      run(this.document.diskConnected()).catch(() => {});
    },
    // Edits already on their way (another socket, a busy machine) land first: a tenth of a second is nothing to wait when stopping.
    flush: () => run(Effect.sleep(Duration.millis(100)).pipe(Effect.andThen(this.document.flush()))),
  });
  /** The document, with the tabs' sockets: each keeps what it is in its attachment, and joins the document whenever it's open. */
  private document: DocumentHost<WebSocket> = new DocumentHost<WebSocket>(
    this.deps(),
    tabSockets(() => this.ctx.getWebSockets(), this.wsQueue)
  );
  private get tabs() {
    return this.document.participants;
  }
  /** Its comments, in this object's SQLite (document/api/comments.ts). */
  private commentTables = new CommentTables({
    exec: <T>(query: string, ...params: (string | number | null | ArrayBuffer)[]) =>
      this.ctx.storage.sql.exec(query, ...params).toArray() as T[],
    transaction: <R>(f: () => R) => this.ctx.storage.transactionSync(f),
  });
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // A tab's "are you there?" is answered without waking the object (page-runtime/room/collab.ts sends it while idle).
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
  }

  private deps(): DocumentDeps {
    // (The document's calls to its storage and to R2 (FILES) timed, with the event that waited on them: timedEvent. Not
    // D1, which logs its own slow queries; not the browser or the worker loader, which go to other APIs as they are.
    // Trap: not the other objects (AGENTS, HOME) either: behind a proxy their stubs' calls break.)
    const env = timedBindings(this.env, log, ["FILES"]);
    return {
      storage: timedCalls(this.ctx.storage, "storage", log),
      directory: directoryOf(env),
      grantEnds: grantEnds(() => grantsOf(env)),
      tabs: {
        count: () => this.ctx.getWebSockets().length + this.mirrors.size,
        closeAll: (code, reason) => {
          for (const socket of [...this.ctx.getWebSockets(), ...this.mirrors]) {
            try {
              socket.close(code, reason);
            } catch {
              /* already closed */
            }
          }
          this.mirrors.clear();
        },
      },
      // Where a page's own API runs for an operation, and the key the versions' descriptions are written with.
      sandbox: sandboxOf(env.LOADER, (path) => sharedText(platform(env), "https://assets.invalid", path).then((r) => r?.text() ?? null)),
      descriptionKey: () => descriptionKey(() => platform(env).agentSettings()),
      sites: {
        forget: async (docId) => void (await Promise.all(domainsOf(platform(env)).map((domain) => siteOf(env, domain).forget(docId)))),
      },
      disk: { storage: (only) => this.disk.storage(this.ctx.storage, only) },
      timing: {
        idleMs: Number(env.ERGA_VERSION_IDLE_MS) || 30_000,
        maxMs: Number(env.ERGA_VERSION_MAX_MS) || 5 * 60_000,
        writeDelay: Number(env.ERGA_WRITE_DELAY_MS) || undefined,
        closeIdleMs: Number(env.ERGA_ROOM_IDLE_MS) || 60_000,
        holdMs: Number(env.ERGA_PROBLEM_HOLD_MS) || undefined,
        viewTellMs: Number(env.ERGA_VIEW_TELL_MS) || undefined,
      },
      background: (work) => this.ctx.waitUntil(work),
      // Its files that aren't text, in R2.
      blobs: blobsOf(env),
      // (This isolate's answers only: elsewhere a viewer's kept answer lasts its few seconds: server/documents/view.ts.)
      viewChanged: (docId) => forgetDecisions(docId),
      // A document saved as one doc becomes split as it opens: its comments' positions move with it.
      reanchor: (move) => this.commentTables.reanchor(move),
      log,
      pageTemplate: TEMPLATE || undefined,
      // Each person's picture, as the app sent it (their users row: shared/avatars.ts); none: their initial shows.
      avatarOf: (person) => safeAvatar(person.avatar) ?? undefined,
      // view_page's and eval_in_page's browser: Cloudflare's, or the dev server's Chrome (worker/render.ts).
      render: renderer(env),
      // Runtime problems attributed to an external writer: push to matching bridge room sockets and PersonAgent.
      onProblem: (problem) => {
        const frame = JSON.stringify({ type: "problem", ...problem });
        for (const ws of this.ctx.getWebSockets()) {
          const tab = ws.deserializeAttachment() as Tab | null;
          if (!tab || tab.shell || tab.watch || !tab.via || tab.grant != problem.grant) continue;
          try {
            ws.send(frame);
          } catch {
            /* closing */
          }
        }
        const who = problem.login.toLowerCase();
        if (who && env.AGENTS) {
          this.ctx.waitUntil(
            env.AGENTS.getByName(who)
              .reportProblem(who, problem)
              .catch(() => {})
          );
        }
      },
      onProblemsCleared: (login, docId, grant, paths) => {
        const frame = JSON.stringify({ type: "problems-clear", docId, paths });
        for (const ws of this.ctx.getWebSockets()) {
          const tab = ws.deserializeAttachment() as Tab | null;
          if (!tab || tab.shell || tab.watch || !tab.via || (grant && tab.grant != grant)) continue;
          try {
            ws.send(frame);
          } catch {
            /* closing */
          }
        }
        const who = login.toLowerCase();
        if (who && env.AGENTS) {
          this.ctx.waitUntil(
            env.AGENTS.getByName(who)
              .clearProblems(who, docId, paths, grant ?? undefined)
              .catch(() => {})
          );
        }
      },
    };
  }

  // ------------------------------------------------------------ what the Worker calls (RPC)

  /** The one door to every call below (document-door.ts): the request's name and its arguments. */
  call(op: string, args: readonly unknown[]): Promise<CallAnswer> {
    return timedEvent(
      () => `call ${op}`,
      () => throughDoor(this, CALLS, op, args),
      log
    );
  }

  create(
    owner: string,
    id: string,
    files: Record<string, FileData>,
    index: string,
    opts: { expires: number | null; modified?: number; scratch?: boolean }
  ): Promise<boolean> {
    return run(this.document.create(owner, id, files, index, opts));
  }
  keep(): Promise<boolean> {
    return run(this.document.keep());
  }
  link(owner: string, id: string, index: string, disk: OnDisk): Promise<NamedRow> {
    return run(this.document.link(owner, id, index, disk));
  }
  // (Each call that opens the document holds it open until it's done: it doesn't close for being idle meanwhile.)
  // (Its arguments as they come: one left out here would not reach the document.)
  write(...args: Parameters<DocumentHost["write"]>) {
    return run(this.document.write(...args));
  }
  paths(): Promise<string[]> {
    return run(this.document.hold(this.document.paths()));
  }
  index(): Promise<string | null> {
    return run(this.document.index());
  }
  snapshot() {
    return run(this.document.hold(this.document.snapshot()));
  }
  delete(): Promise<boolean> {
    return run(this.document.delete());
  }
  /** A message for everyone who has the document open (its publishing state, site.ts). Opens nothing. */
  async notify(msg: unknown): Promise<void> {
    this.tabs.tellAll(msg);
  }
  diskPath(): Promise<string | null> {
    return run(this.document.diskPath());
  }
  versionsState(opts: { before?: string | number | null; limit?: number } = {}): Promise<VersionsState | null> {
    return run(this.document.hold(this.document.versionsState(opts)));
  }
  restore(ref: string | number, by: Act, path?: string | null): Promise<RestoreResult> {
    return run(this.document.hold(this.document.restore(ref, by, path)));
  }
  currentFiles() {
    return run(this.document.hold(this.document.currentFiles()));
  }
  // The operations on what's inside a document (server/operations/editor.ts): the caller checked what the person may do.
  tree(): Promise<TreeState | null> {
    return run(this.document.hold(this.document.call((c) => c.tree())));
  }
  async treeOp(op: TreeOp, by: Act): Promise<TreeAnswer> {
    return (
      (await run(this.document.hold(this.document.call((c) => c.treeOp(op, by))))) ?? {
        ok: false,
        status: 404,
        error: "There's no such document.",
      }
    );
  }
  fileList(): Promise<FileList | null> {
    return run(this.document.hold(this.document.call((c) => c.files())));
  }
  async rename(person: { id: string; name: string }, patch: { title?: string | null; slug?: string | null }): Promise<NameAnswer> {
    return (
      (await run(this.document.hold(this.document.call((c) => c.rename(person, patch))))) ?? {
        ok: false,
        error: "There's no such document.",
      }
    );
  }
  /** The directory's permissions for this document now (Directory.share pushes each change): the document's copy. */
  async setPermissions(list: { login: string; role: Role }[]): Promise<void> {
    await run(this.document.setPermissions(list));
    // The open tabs: one whose person may no longer do what it does closes; the rest hear it.
    await this.tabs.permissionsChanged((who) => run(this.document.roleOf(who)));
  }
  /** Evicts live and hibernated room sockets for `login` (or only `grant`, when given) on revoke or user removal. */
  async evict(login: string, grant?: string): Promise<number> {
    const who = login.toLowerCase();
    const matching = this.ctx.getWebSockets().filter((ws) => {
      const tab = ws.deserializeAttachment() as Tab | null;
      return tab != null && (tab.who?.login ?? tab.person.id).toLowerCase() == who && (grant == null || tab.grant == grant);
    });
    this.wsQueue.markEvicted(who, grant, matching);
    if (grant == null) {
      const dir = directoryOf(this.env);
      dir.users.forget(who);
      dir.forgetAccess(who);
    }
    return this.tabs.evict(who, grant);
  }
  /** Its comments: a list, or a change (server/operations/comments.ts checked what the person may do). */
  async comments(call: CommentCall): Promise<CommentAnswer> {
    // An agent's add names its text by a quote: the page's text in the room gives it positions.
    const placed = call.op == "add" && call.quote != null ? placeQuote(call, await this.document.roomText(call.page)) : call;
    if ("ok" in placed) return placed;
    // (Which file each page is, from the room: a thread is its file's, wherever that is now.)
    const answer = this.commentTables.run(placed, await this.document.fileNames());
    if (answer.ok && placed.op != "list" && placed.op != "image") this.tabs.commentsChanged(placed.op == "seen" ? placed.by : undefined);
    return answer;
  }
  /** A viewer's page in one call (Document.view): what they may do, which file, the version, its text. */
  view(who: Who | null, opts: { page: string; anyone?: boolean }): Promise<ViewAnswer | null> {
    return timedEvent(
      () => "view",
      async () => {
        // Someone the room refused: not on the app's word (RoomSocketQueue.admits).
        if (await refusedViewer(this.wsQueue, who)) return { role: null, name: null };
        return run(this.document.view(who, opts));
      },
      log
    );
  }

  /** Its unedited time is up (document.wake says what then). */
  async alarm(): Promise<void> {
    await run(this.document.wake());
  }

  fetch(request: Request): Promise<Response> {
    return timedEvent(
      () => `${request.method} ${new URL(request.url).pathname}`,
      () => this.answer(request),
      log
    );
  }

  private async answer(request: Request): Promise<Response> {
    const url = new URL(request.url);
    // The dev server, bringing the files of a document on disk: before the room opens, which waits for them.
    if (url.pathname == "/api/mirror") return this.mirror(request);
    const socket = request.headers.get("upgrade")?.toLowerCase() == "websocket";
    // Someone the room refused, let in by the app on a yes one of its isolates still remembers: their page comes back
    // (4403 reloads it). Not on the app's word: asked now (RoomSocketQueue.admits). (A request the app checked as a
    // public document's carries no person for the document to check.)
    if (await refusedRequest(this.wsQueue, request.headers)) {
      if (!socket) return new Response("Not allowed", { status: 403 });
      const [client, server] = Object.values(new WebSocketPair());
      server.accept();
      server.close(4403, "revoked");
      return new Response(null, { status: 101, webSocket: client });
    }
    if (!socket) return run(this.document.handle(request));
    // A tab's one socket: the room, and with ?events=1 its person's events (document/room/participants.ts).
    if (!url.pathname.startsWith("/api/room")) return new Response("Not found", { status: 404 });
    // Who may: decided here, on the document's copy of its permissions (the app asked no database).
    const allowed = await run(this.document.authorize(request));
    if (allowed instanceof Response) return allowed;
    request = allowed;
    const watch = url.searchParams.get("watch") == "view";
    const opened = watch ? null : await run(this.document.admit(request));
    if (!watch && !opened) return new Response("No such document", { status: 404 });
    const tab = tabFrom(request);
    const [client, server] = Object.values(new WebSocketPair());
    const accept = () => {
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment(tab);
      return server;
    };
    if (!opened)
      return (await run(this.tabs.watch(tab, accept)))
        ? new Response(null, { status: 101, webSocket: client })
        : new Response("No such document", { status: 404 });
    // A tab holding another epoch's history is refused, never merged (on a socket of its own, closed at once).
    if (tab.epoch && tab.epoch != opened.room.epoch) {
      server.accept();
      server.close(4409, "stale epoch");
      return new Response(null, { status: 101, webSocket: client });
    }
    accept();
    if (!this.tabs.join(server, tab)) server.close(4409, "stale epoch");
    return new Response(null, { status: 101, webSocket: client });
  }

  /** A tab's message (it may wake the object: the document then opens again from storage). */
  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const payload = typeof message == "string" ? message : bytesOf(message);
    const from = Date.now();
    let inLine: number | null = null;
    return timedEvent(
      // (How long it waited behind the socket's earlier messages and the room check, before the room took it.)
      () => `socket message${inLine == null ? ", not taken" : `, in line ${inLine} ms`}`,
      () =>
        this.wsQueue.message(
          ws,
          () => ws.deserializeAttachment() as Tab | null,
          () => {
            inLine = Date.now() - from;
            return run(this.tabs.message(ws, payload));
          }
        ),
      log
    );
  }

  webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    return this.wsQueue.enqueue(ws, async () => {
      const tab = ws.deserializeAttachment() as Tab | null;
      this.tabs.closed(ws);
      if (tab) this.maybeUntrack(ws, tab);
      try {
        ws.close(code, reason);
      } catch {
        /* already closed, or a code that can't be sent back */
      }
    });
  }

  webSocketError(ws: WebSocket): Promise<void> {
    return this.wsQueue.enqueue(ws, async () => {
      const tab = ws.deserializeAttachment() as Tab | null;
      this.tabs.closed(ws);
      if (tab) this.maybeUntrack(ws, tab);
    });
  }

  /** Untracks this document from PersonAgent when the last socket for `(login, grant)` disconnects. */
  private maybeUntrack(closed: WebSocket, tab: Tab): void {
    if (!tab.who) return;
    const who = tab.who.login.toLowerCase();
    const grant = tab.grant ?? null;
    for (const other of this.ctx.getWebSockets()) {
      if (other === closed) continue;
      const ot = other.deserializeAttachment() as Tab | null;
      if (ot?.who && ot.who.login.toLowerCase() == who && (ot.grant ?? null) == grant) return;
    }
    this.ctx.waitUntil(
      this.document
        .docId()
        .then((id) => (id ? this.env.AGENTS?.getByName(who).untrackRoom(who, id, grant) : undefined))
        .catch(() => {})
    );
  }

  /** The dev server's socket to the files of a document on disk (the app checked its secret; so does this). */
  private async mirror(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (
      (await run(this.document.diskPath())) == null ||
      !this.env.ERGA_LINK_SECRET ||
      url.searchParams.get("link") != this.env.ERGA_LINK_SECRET ||
      request.headers.get("upgrade")?.toLowerCase() != "websocket"
    ) {
      return new Response("Not found", { status: 404 });
    }
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    this.mirrors.add(server);
    const gone = () => this.mirrors.delete(server);
    server.addEventListener("close", gone);
    server.addEventListener("error", gone);
    this.disk.accept(server);
    return new Response(null, { status: 101, webSocket: client });
  }
}

/** A frame's bytes, whether it came as text, an ArrayBuffer or a view on one. */
function bytesOf(data: string | ArrayBuffer | ArrayBufferView): Uint8Array {
  if (typeof data == "string") return new TextEncoder().encode(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return new Uint8Array(data);
}
