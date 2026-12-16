// End-to-end cross-boundary composition oracle: Page (merge, pages, ops, anchors, editor-state) ->
// DocumentHost (Room + Workspace + Uploads + Comments) -> Journal / StateStore with fault-injected compaction
// & crash-recovery reloads. Zero boundary mocks.

import { Text } from "@codemirror/state";
import { Arbitrary, Effect, Schema } from "effect";
import * as Y from "yjs";
import { defineOracle, differs, pass, sameData, type Observation, type OracleTarget, type Verdict } from "../index.ts";
import { initial as initialEditor, step as editorStep } from "../../../client/shell/editor-state.ts";
import { DOC_HEADERS } from "../../../contracts/http/document.ts";
import { anchorFromJSON, resolveAnchor } from "../../../contracts/page/anchors.ts";
import { applyChanges as applyPageChanges, planPageOps, type PageOp } from "../../../contracts/page/ops.ts";
import {
  Decoder,
  Encoder,
  MSG_SYNC,
  docMessage,
  docOfMessage,
  readSyncMessage,
  writeSyncStep1,
  writeUpdate,
} from "../../../contracts/room/yjs.ts";
import { CommentTables, fileNames, placeQuote } from "../../../document/api/comments.ts";
import { DocumentHost } from "../../../document/api/host.ts";
import { applyChanges as applyYjsChanges, DocSet, idAt, textAt, textIds } from "../../../document/model/content.ts";
import { changesBetween } from "../../../document/model/changes.ts";
import { rebase } from "../../../document/model/merge.ts";
import { pageCandidates, resolvePage } from "../../../document/model/pages.ts";
import type { Connection, Participant } from "../../../document/room/room.ts";
import { Journal, KEYS, textPrefix, type Storage } from "../../../document/store/storage.ts";
import { Directory, LOCAL_DEFAULTS } from "../../../server/directory/index.ts";
import * as M from "../../../shared/manuscript.ts";
import { memory, objectSql } from "../../../tests/helpers/memory-sql.ts";
import { MemoryBlobs, MemoryStorage } from "../../../tests/helpers/memory-store.ts";
import { promised, type Promised } from "../../../tests/helpers/promised.ts";
import { testSandbox } from "../../../tests/helpers/sandbox.ts";

const DOC_ID = "docpage1";
const OWNER = "ada";
const QUOTE_TARGET = "Lisbon in May";
const INIT_INDEX_HTML = [
  "<!doctype html>",
  "<html>",
  "<head><title>Trip Plan</title></head>",
  "<body>",
  '  <h1 id="title">Trip Plan</h1>',
  '  <section id="items">',
  '    <p id="lead">We go to Lisbon in May for sun.</p>',
  '    <p id="tail">Pack light shoes.</p>',
  "  </section>",
  "</body>",
  "</html>",
].join("\n");

const CLEAN_URLS = ["", "about", "about.html", "blog", "blog/", "blog/index", "blog/post", "missing"] as const;

type FaultKind = "none" | "fail_after_snap_parts" | "fail_after_head_put" | "fail_mid_commit";

const StepSchema = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("concurrent_edit"),
    tab1Word: Schema.Literals(["bright", "warm", "sunny"]),
    serverOp: Schema.Literals(["insert_note", "replace_tail", "attr_title", "push_merge"]),
    noteId: Schema.Literals(["n1", "n2", "n3"]),
  }),
  Schema.Struct({
    op: Schema.Literal("comment_lifecycle"),
    action: Schema.Literals(["add_quoted", "check_anchors", "delete_quoted_text"]),
  }),
  Schema.Struct({
    op: Schema.Literal("tree_and_urls"),
    treeAction: Schema.Literals(["add_about", "add_blog_index", "add_blog_shadow", "add_blog_post", "rm_blog_shadow"]),
  }),
  Schema.Struct({
    op: Schema.Literal("editor_mode_flow"),
    phase: Schema.Literals(["start_edit", "fullscreen", "stop_edit", "sync"]),
  }),
  Schema.Struct({
    op: Schema.Literal("compact_crash_reload"),
    fault: Schema.Literals(["none", "fail_after_snap_parts", "fail_after_head_put", "fail_mid_commit"]),
  }),
]);

const HistorySchema = Schema.Array(StepSchema).check(Schema.isMinLength(1), Schema.isMaxLength(12));
type History = typeof HistorySchema.Type;

class InspectableDocumentHost extends DocumentHost {
  openRoom() {
    return this.room();
  }
}

/** Wraps MemoryStorage to deterministically inject faults at exact Journal compaction/commit boundaries. */
class FaultyStorage implements Storage {
  fault: FaultKind = "none";
  injected = 0;
  /** The journal that the faults hit: the page's text's (a split document's). */
  prefix: string = KEYS.room;

  constructor(readonly inner: MemoryStorage) {}

  get<T = unknown>(key: string): Promise<T | undefined>;
  get<T = unknown>(keys: string[]): Promise<Map<string, T>>;
  get<T = unknown>(k: string | string[]): Promise<T | undefined | Map<string, T>> {
    return this.inner.get(k as never) as Promise<T | undefined | Map<string, T>>;
  }

  async put<T>(k: string | Record<string, T>, value?: T): Promise<void> {
    if (typeof k == "string") {
      if (this.fault == "fail_after_snap_parts" && k == `${this.prefix}head`) {
        this.fault = "none";
        this.injected++;
        throw new Error("injected crash before room/head update");
      }
      return this.inner.put(k, value as T);
    }
    const keys = Object.keys(k);
    if (this.fault == "fail_mid_commit" && keys.some((x) => x.startsWith(`${this.prefix}log/`))) {
      this.fault = "none";
      this.injected++;
      throw new Error("injected crash mid journal commit");
    }
    return this.inner.put(k);
  }

  delete(key: string): Promise<boolean>;
  delete(keys: string[]): Promise<number>;
  async delete(k: string | string[]): Promise<boolean | number> {
    if (this.fault == "fail_after_head_put" && Array.isArray(k) && k.some((x) => x.startsWith(this.prefix))) {
      this.fault = "none";
      this.injected++;
      throw new Error("injected crash after room/head put before stale delete");
    }
    return this.inner.delete(k as never);
  }

  list<T = unknown>(options?: { prefix?: string; startAfter?: string; limit?: number }): Promise<Map<string, T>> {
    return this.inner.list<T>(options);
  }
  deleteAll(): Promise<void> {
    return this.inner.deleteAll();
  }
  getAlarm(): Promise<number | null> {
    return this.inner.getAlarm();
  }
  setAlarm(at: number): Promise<void> {
    return this.inner.setAlarm(at);
  }
  deleteAlarm(): Promise<void> {
    return this.inner.deleteAlarm();
  }
  sync(): Promise<void> {
    return this.inner.sync();
  }
}

const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
  "keygen",
]);

const FRAME_TAGS = new Set(["html", "body"]);

/** Checks that every non-void body HTML element in `html` is cleanly closed with zero broken/split tags. */
function isWellFormedHtml(html: string): boolean {
  const root = M.parseHtml(html);
  const stack: M.ElementNode[] = [root];
  let unclosed = 0;
  while (stack.length) {
    const el = stack.pop()!;
    for (const c of el.children) {
      if (c.kind != "element") continue;
      const closed =
        VOID_TAGS.has(c.tag) ||
        FRAME_TAGS.has(c.tag) ||
        c.selfClosing ||
        (html.slice(c.closeFrom, c.closeFrom + 2 + c.tag.length).toLowerCase() == `</${c.tag}` && c.to > c.closeFrom);
      if (!closed) unclosed++;
      stack.push(c);
    }
  }
  return unclosed == 0 && html.includes("</body>") && html.includes("</html>") && !/<[^<>]*</.test(html);
}

const frame = (type: number, write: (e: Encoder) => void) => {
  const e = new Encoder();
  e.writeUint(type);
  write(e);
  return e.toBytes();
};

interface TabReplica {
  doc: DocSet;
  conn: Connection;
}

/** Connects two real Yjs Y.Doc replicas to the open DocumentHost Room. */
async function attachTabs(
  host: InspectableDocumentHost,
  allocClientId: () => number
): Promise<{ tab1: TabReplica; tab2: TabReplica; detach: () => void }> {
  const opened = await host.openRoom();
  if (!opened) throw new Error("room not open");
  const { room } = opened;
  const peers: TabReplica[] = [];
  const origTell = room.tell;
  room.tell = (msg, except) => {
    origTell?.(msg, except);
    for (const p of peers) if (p.conn !== except) p.conn.send(msg);
  };
  const makeTab = (clientId: number, login: string): TabReplica => {
    const doc = new DocSet({ clientID: clientId });
    const rep: TabReplica = { doc, conn: null as unknown as Connection };
    const participant: Participant = {
      act: { login },
      author: { user: login, name: login, color: "#2f6fec", kind: "person" },
      canEdit: () => true,
    };
    // Each doc under its key (a split room: the tree, each text), and each text the tree names asked for.
    const ask = (key: string, d: Y.Doc) =>
      rep.conn.receive(
        docMessage(
          key,
          frame(MSG_SYNC, (e) => writeSyncStep1(e, d))
        )
      );
    const conn = room.connect(participant, (msg) => {
      const [key, inner] = docOfMessage(msg);
      const d = new Decoder(inner);
      if (d.readUint() != MSG_SYNC) return;
      const reply = new Encoder();
      reply.writeUint(MSG_SYNC);
      readSyncMessage(d, reply, doc.doc(key) ?? doc.textDoc(key), "remote");
      if (reply.length > 1 && rep.conn) rep.conn.receive(docMessage(key, reply.toBytes()));
      if (!key) for (const id of textIds(doc)) if (!doc.doc(id)) ask(id, doc.textDoc(id));
    });
    if (!conn) throw new Error("tab refused");
    rep.conn = conn;
    peers.push(rep);
    ask("", doc.tree);
    return rep;
  };
  const tab1 = makeTab(allocClientId(), "ada");
  const tab2 = makeTab(allocClientId(), "bob");
  return {
    tab1,
    tab2,
    detach: () => {
      for (const p of peers) p.conn.close();
      peers.length = 0;
    },
  };
}

/** Sends one local Y.Doc transaction update from `tab` to the Room. */
function tabTransact(tab: TabReplica, fn: () => void): void {
  const captured: [string, Uint8Array][] = [];
  const stop = tab.doc.onUpdate((key, u, origin) => {
    if (origin == "local") captured.push([key, u]);
  });
  tab.doc.transact(fn, "local");
  stop();
  for (const [key, u] of captured)
    tab.conn.receive(
      docMessage(
        key,
        frame(MSG_SYNC, (e) => writeUpdate(e, u))
      )
    );
}

/** Queries GET /doc/<url> on `host` as an authorized caller and returns status + Location + body digest. */
async function probeDocUrl(host: Promised<DocumentHost>, raw: string) {
  const res = await host.handle(
    new Request(`https://app.example.com/doc/${raw}`, {
      headers: {
        [DOC_HEADERS.who]: JSON.stringify({ login: OWNER, admin: true }),
        [DOC_HEADERS.person]: JSON.stringify({ id: OWNER, name: "Ada" }),
      },
    })
  );
  return {
    raw,
    status: res.status,
    location: res.headers.get("location") ?? null,
    body: res.status == 200 ? await res.text() : "",
  };
}

const realTarget: OracleTarget<History> = {
  name: "real",
  kind: "real",
  async drive(plan, observe) {
    const sql = memory();
    const dir = new Directory(sql, { admins: [OWNER], defaults: LOCAL_DEFAULTS });
    await dir.users.signedIn(OWNER, "Ada", { create: true });
    await dir.add({ id: DOC_ID, owner: OWNER, title: "Trip Plan", slug: "trip-plan", created: 1000 });
    const blobs = new MemoryBlobs();
    let wakeHost: (() => Promise<void>) | null = null;
    const rawStorage = new MemoryStorage(() => wakeHost?.() ?? Promise.resolve());
    const storage = new FaultyStorage(rawStorage);
    const commentTables = new CommentTables(objectSql());

    const makeHost = () => {
      const h = promised(
        new InspectableDocumentHost({
          storage,
          reanchor: () => {},
          directory: dir,
          tabs: { count: () => 0, closeAll: () => {} },
          sandbox: testSandbox,
          descriptionKey: async () => "",
          sites: { forget: async () => {} },
          timing: { idleMs: 60_000, maxMs: 60_000, writeDelay: 10 },
          background: (work) => void work.catch(() => {}),
          log: () => {},
          blobs,
          pageTemplate: INIT_INDEX_HTML,
        })
      );
      wakeHost = () => h.wake();
      return h;
    };

    let host = makeHost();
    await host.create(OWNER, DOC_ID, { "index.html": INIT_INDEX_HTML }, "index.html", { expires: null });
    let nextClientId = 700;
    const allocClientId = () => ++nextClientId;
    let tabs = await attachTabs(host.self, allocClientId);

    let editor = initialEditor(false, false);
    let quotedThreadId: string | null = null;
    let quoteDeleted = false;

    const reloadHost = async () => {
      tabs.detach();
      host = makeHost();
    };

    try {
      for (let i = 0; i < plan.length; i++) {
        const s = plan[i]!;
        if (s.op == "concurrent_edit") {
          const opened = await host.self.openRoom();
          if (!opened) throw new Error("expected open room");
          const beforeRoom = opened.room.text("index.html") ?? "";

          // 1) Tab 1 edits inside #title via real Yjs sync while server prepares a PageOp / push() edit concurrently.
          const titleBefore = textAt(tabs.tab1.doc, "index.html")?.toString() ?? "";
          const titleIdx = titleBefore.indexOf("</h1>");
          if (titleIdx > 0) {
            tabTransact(tabs.tab1, () => {
              textAt(tabs.tab1.doc, "index.html")?.insert(titleIdx, ` ${s.tab1Word}`);
            });
          }

          // 2) Server runs real PageOps (`planPageOps`) or real `merge` (`changesBetween` + `rebase`) + `push()`.
          const current = opened.room.text("index.html") ?? "";
          if (s.serverOp == "push_merge") {
            // Simulate concurrent offline edit against `beforeRoom` rebased onto `current` via real `rebase()`, then Room.push().
            const offlineHtml = beforeRoom.replace("Pack light shoes.", `Pack ${s.noteId} shoes.`);
            const rebased = rebase(beforeRoom, current, offlineHtml);
            const merged = rebased.apply(Text.of(current.split("\n"))).toString();
            const pushed = await Effect.runPromise(
              opened.room.push("index.html", merged, "storage", null, {
                act: { login: OWNER },
                author: { user: OWNER, name: "Ada", color: "#2f6fec", kind: "person" },
                canEdit: () => true,
              })
            );
            if (pushed.ok) observe("reach", "server-push-rebased");
          } else {
            const pageOps: PageOp[] =
              s.serverOp == "insert_note"
                ? [{ op: "insert", html: `<p data-note="${s.noteId}">Note ${s.noteId}</p>`, into: "#items" }]
                : s.serverOp == "replace_tail"
                  ? [{ op: "replace", el: "#tail", html: `<p id="tail">Updated ${s.noteId}.</p>` }]
                  : [{ op: "attr", el: "#title", name: "data-rev", value: s.noteId }];
            const planned = planPageOps(current, pageOps);
            if (!("error" in planned)) {
              const target = applyPageChanges(current, planned.changes);
              const cs = changesBetween(current, target);
              opened.room.doc.transact(() => {
                const yt = textAt(opened.room.doc, "index.html");
                if (yt) applyYjsChanges(yt, cs);
              }, "server-ops");
              observe("reach", `page-op-${s.serverOp}`);
            }
          }

          const finalRoom = opened.room.text("index.html") ?? "";
          const tab1Final = textAt(tabs.tab1.doc, "index.html")?.toString() ?? "";
          const tab2Final = textAt(tabs.tab2.doc, "index.html")?.toString() ?? "";
          const converged = finalRoom == tab1Final && finalRoom == tab2Final;
          const wellFormed = isWellFormedHtml(finalRoom);
          if (converged && wellFormed) observe("reach", "concurrent-edits-converged-valid-html");
          observe(`step:${i}`, {
            op: s.op,
            converged,
            wellFormed,
            containsTabWord: titleIdx > 0 ? finalRoom.includes(s.tab1Word) : true,
          });
        } else if (s.op == "comment_lifecycle") {
          const opened = await host.self.openRoom();
          const yText = opened ? (textAt(opened.room.doc, "index.html") ?? null) : null;
          if (s.action == "add_quoted") {
            const placed = placeQuote(
              { op: "add", by: OWNER, page: "index.html", anchor: null, quote: QUOTE_TARGET, text: "Check flights!" },
              yText
            );
            if (!("ok" in placed)) {
              const res = commentTables.run(placed, fileNames(opened?.room.doc ?? null));
              if (res.ok && "thread" in res && res.thread) {
                quotedThreadId = res.thread.id;
                observe("reach", "quoted-comment-added");
              }
              observe(`step:${i}`, {
                op: s.op,
                action: s.action,
                added: res.ok,
                hasAnchor: res.ok && "thread" in res && !!res.thread?.anchor,
              });
            } else {
              observe(`step:${i}`, { op: s.op, action: s.action, added: false, hasAnchor: false });
            }
          } else if (s.action == "delete_quoted_text") {
            if (yText) {
              const cur = yText.toString();
              const idx = cur.indexOf(QUOTE_TARGET);
              if (idx >= 0) {
                tabTransact(tabs.tab1, () => {
                  textAt(tabs.tab1.doc, "index.html")?.delete(idx, QUOTE_TARGET.length);
                });
                quoteDeleted = true;
                observe("reach", "quoted-text-deleted");
              }
            }
            observe(`step:${i}`, { op: s.op, action: s.action, quoteDeleted });
          } else {
            // check_anchors
            const listed = commentTables.run({ op: "list" }, fileNames(opened?.room.doc ?? null));
            const thread = listed.ok && "threads" in listed ? listed.threads.find((t) => t.id == quotedThreadId) : null;
            if (!thread || !thread.anchor || !yText) {
              observe(`step:${i}`, { op: s.op, action: s.action, hasThread: false });
            } else {
              const resolved = resolveAnchor(yText, anchorFromJSON(thread.anchor));
              if (resolved.kind == "found") observe("reach", "anchor-survived-edits");
              if (resolved.kind == "deleted") observe("reach", "anchor-detected-deletion");
              observe(`step:${i}`, {
                op: s.op,
                action: s.action,
                hasThread: true,
                kind: resolved.kind,
                matchedQuote: resolved.kind == "found" ? yText.toString().slice(resolved.from, resolved.to) == QUOTE_TARGET : false,
              });
            }
          }
        } else if (s.op == "tree_and_urls") {
          const treeOp =
            s.treeAction == "add_about"
              ? ({ op: "new_page", path: "about.html" } as const)
              : s.treeAction == "add_blog_index"
                ? ({ op: "new_page", path: "blog/index.html" } as const)
                : s.treeAction == "add_blog_shadow"
                  ? ({ op: "new_page", path: "blog.html" } as const)
                  : s.treeAction == "add_blog_post"
                    ? ({ op: "new_page", path: "blog/post.html" } as const)
                    : ({ op: "delete", path: "blog.html" } as const);
          await Effect.runPromise(host.self.hold(host.self.call((c) => c.treeOp(treeOp, { login: OWNER }))));

          // 1) Probe all clean URLs while the room is OPEN (`makeHttp` + `resolvePage`).
          const openProbes = await Promise.all(CLEAN_URLS.map((u) => probeDocUrl(host, u)));

          // 2) Flush and reload a fresh DocumentHost so the room is CLOSED (`storedFile` + `pageCandidates` + `resolvePage`).
          await Effect.runPromise(host.self.flush());
          await reloadHost();
          const closedProbes = await Promise.all(CLEAN_URLS.map((u) => probeDocUrl(host, u)));

          // Also cross-check `pageCandidates` covers every file `resolvePage` picks on the current file set.
          const paths = new Set(await Effect.runPromise(host.self.hold(host.self.paths())));
          let candidatesComplete = true;
          for (const u of CLEAN_URLS) {
            const fullResolve = resolvePage((p) => paths.has(p), u, "index.html");
            const cands = new Set(pageCandidates(u, "index.html"));
            const candResolve = resolvePage((p) => cands.has(p) && paths.has(p), u, "index.html");
            if (JSON.stringify(fullResolve) != JSON.stringify(candResolve)) candidatesComplete = false;
          }

          // Re-attach tabs after closed-room check (opens room again from Journal cleanly).
          tabs = await attachTabs(host.self, allocClientId);

          const parity = JSON.stringify(openProbes) == JSON.stringify(closedProbes);
          if (parity && candidatesComplete) observe("reach", "open-closed-clean-url-parity");
          observe(`step:${i}`, {
            op: s.op,
            treeAction: s.treeAction,
            parity,
            candidatesComplete,
          });
        } else if (s.op == "editor_mode_flow") {
          let modeOk = true;
          if (s.phase == "start_edit") {
            const r1 = editorStep(editor, { type: "editing", on: true });
            editor = r1.state;
            modeOk = editor.told.mode == (editor.full ? "standby" : "edit");
            if (editor.told.mode == "edit") observe("reach", "editor-state-edit");
          } else if (s.phase == "fullscreen") {
            const r1 = editorStep(editor, { type: "full", on: true });
            editor = r1.state;
            modeOk = editor.told.mode == "standby";
            const r2 = editorStep(editor, { type: "full", on: false });
            editor = r2.state;
            modeOk = modeOk && editor.told.mode == (editor.editing ? "edit" : "standby");
            if (modeOk) observe("reach", "editor-state-fullscreen-standby");
          } else if (s.phase == "stop_edit") {
            editor = editorStep(editor, { type: "editing", on: false }).state;
            modeOk = editor.told.mode == "standby";
            if (modeOk) observe("reach", "editor-state-standby");
          } else {
            const r = editorStep(editor, { type: "sync" });
            editor = r.state;
            modeOk = editor.told.mode == (editor.editing && !editor.full ? "edit" : "standby");
            if (modeOk) observe("reach", "editor-state-sync");
          }
          observe(`step:${i}`, { op: s.op, phase: s.phase, modeOk, mode: editor.told.mode });
        } else if (s.op == "compact_crash_reload") {
          // Flush current edits cleanly to storage so all committed state is durable before compaction fault.
          await Effect.runPromise(host.self.flush());
          const beforeSnap = await Effect.runPromise(host.self.hold(host.self.snapshot()));
          const opened = await host.self.openRoom();
          // (The page's text, in its own journal: a split document's.)
          const id = opened ? idAt(opened.room.doc, "index.html")! : "";
          const fullYjsState = opened ? Y.encodeStateAsUpdate(opened.room.doc.doc(id)!) : null;

          // Detach & drop the old DocumentHost (single writer per DO) before running fault-injected Journal compaction/commit.
          await reloadHost();
          storage.prefix = textPrefix(id);
          const journal = new Journal(storage, { logEntries: 1, logBytes: 1, cutEntries: 1, cutBytes: 1 }, storage.prefix);
          await journal.load();
          let faultCaught = false;
          if (s.fault == "fail_mid_commit") {
            storage.fault = "fail_mid_commit";
            try {
              await journal.commit({
                update: new Uint8Array([1, 2, 3]),
                files: {},
                remove: [],
                unwritten: [],
              });
            } catch {
              faultCaught = true;
            }
            storage.fault = "none";
          } else if (fullYjsState) {
            storage.fault = s.fault;
            try {
              await journal.compact(fullYjsState);
            } catch {
              faultCaught = true;
            }
            storage.fault = "none";
          }

          // Cold crash-recovery reload: open brand-new DocumentHost from FaultyStorage!
          const afterSnap = await Effect.runPromise(host.self.hold(host.self.snapshot()));
          const reopened = await host.self.openRoom();
          const afterIndex = reopened?.room.text("index.html") ?? "";
          const postState = reopened ? Y.encodeStateAsUpdate(reopened.room.doc.doc(id)!) : null;

          // Verify follow-up clean compaction after recovery purges stale keys and reloads cleanly.
          await Effect.runPromise(host.self.flush());
          await reloadHost();
          const postJournal = new Journal(storage, { logEntries: 1, logBytes: 1, cutEntries: 1, cutBytes: 1 }, textPrefix(id));
          await postJournal.load();
          if (postState) await postJournal.compact(postState);
          const afterCompactSnap = await Effect.runPromise(host.self.hold(host.self.snapshot()));
          tabs = await attachTabs(host.self, allocClientId);

          const exactMatch =
            sameData(beforeSnap?.files ?? {}, afterSnap?.files ?? {}) &&
            sameData(beforeSnap?.files ?? {}, afterCompactSnap?.files ?? {}) &&
            afterIndex == (beforeSnap?.files["index.html"] ?? "");
          const htmlOk = isWellFormedHtml(afterIndex);
          if (exactMatch && htmlOk) observe("reach", `crash-recovered-${s.fault}`);
          observe(`step:${i}`, {
            op: s.op,
            fault: s.fault,
            faultCaught,
            exactMatch,
            htmlOk,
          });
        }
      }
    } finally {
      tabs.detach();
      await host.delete().catch(() => {});
    }
  },
};

function runModel(plan: History): Record<string, unknown> {
  let quoteDeleted = false;
  let hasQuotedThread = false;
  const expected: Record<string, unknown> = {};
  for (let i = 0; i < plan.length; i++) {
    const s = plan[i]!;
    if (s.op == "concurrent_edit") {
      expected[`step:${i}`] = { op: s.op, converged: true, wellFormed: true, containsTabWord: true };
    } else if (s.op == "comment_lifecycle") {
      if (s.action == "add_quoted") {
        const added = !quoteDeleted;
        if (added) hasQuotedThread = true;
        expected[`step:${i}`] = { op: s.op, action: s.action, added, hasAnchor: added };
      } else if (s.action == "delete_quoted_text") {
        quoteDeleted = true;
        expected[`step:${i}`] = { op: s.op, action: s.action, quoteDeleted: true };
      } else {
        expected[`step:${i}`] = hasQuotedThread
          ? {
              op: s.op,
              action: s.action,
              hasThread: true,
              kind: quoteDeleted ? "deleted" : "found",
              matchedQuote: !quoteDeleted,
            }
          : { op: s.op, action: s.action, hasThread: false };
      }
    } else if (s.op == "tree_and_urls") {
      expected[`step:${i}`] = { op: s.op, treeAction: s.treeAction, parity: true, candidatesComplete: true };
    } else if (s.op == "editor_mode_flow") {
      expected[`step:${i}`] = { op: s.op, phase: s.phase, modeOk: true };
    } else if (s.op == "compact_crash_reload") {
      expected[`step:${i}`] = {
        op: s.op,
        fault: s.fault,
        faultCaught: s.fault != "none",
        exactMatch: true,
        htmlOk: true,
      };
    }
  }
  return expected;
}

const byCheckpoint = (trace: readonly Observation[]) => new Map(trace.map((o) => [o.checkpoint, o.value]));

const checkTrace = (plan: History, trace: readonly Observation[], expected: Record<string, unknown>): Verdict => {
  const got = byCheckpoint(trace);
  for (let i = 0; i < plan.length; i++) {
    const key = `step:${i}`;
    const s = plan[i]!;
    const actual = got.get(key) as Record<string, unknown> | undefined;
    const exp = expected[key] as Record<string, unknown> | undefined;
    if (!actual || !exp) return differs("composition.page-doc-journal", key, actual, exp, "missing observation")!;

    if (s.op == "editor_mode_flow") {
      const v = differs("composition.page-doc-journal", key, actual.modeOk, true, "editor-state mode transition failed");
      if (v) return v;
      continue;
    }
    if (s.op == "compact_crash_reload") {
      const v =
        differs("composition.page-doc-journal", key, actual.exactMatch, true, "crash-recovery lost or altered document files") ??
        differs("composition.page-doc-journal", key, actual.htmlOk, true, "crash-recovery produced corrupted HTML");
      if (v) return v;
      continue;
    }
    const v = differs("composition.page-doc-journal", key, actual, exp);
    if (v) return v;
  }
  return pass;
};

const FULL_PAGE_JOURNAL_HISTORY: History = [
  { op: "comment_lifecycle", action: "add_quoted" },
  { op: "concurrent_edit", tab1Word: "sunny", serverOp: "insert_note", noteId: "n1" },
  { op: "concurrent_edit", tab1Word: "warm", serverOp: "replace_tail", noteId: "n2" },
  { op: "concurrent_edit", tab1Word: "bright", serverOp: "attr_title", noteId: "n3" },
  { op: "concurrent_edit", tab1Word: "warm", serverOp: "push_merge", noteId: "n1" },
  { op: "comment_lifecycle", action: "check_anchors" },
  { op: "tree_and_urls", treeAction: "add_about" },
  { op: "tree_and_urls", treeAction: "add_blog_index" },
  { op: "tree_and_urls", treeAction: "add_blog_shadow" },
  { op: "tree_and_urls", treeAction: "add_blog_post" },
  { op: "tree_and_urls", treeAction: "rm_blog_shadow" },
  { op: "compact_crash_reload", fault: "fail_after_snap_parts" },
  { op: "compact_crash_reload", fault: "fail_after_head_put" },
  { op: "compact_crash_reload", fault: "fail_mid_commit" },
  { op: "compact_crash_reload", fault: "none" },
  { op: "comment_lifecycle", action: "check_anchors" },
  { op: "comment_lifecycle", action: "delete_quoted_text" },
  { op: "comment_lifecycle", action: "check_anchors" },
  { op: "editor_mode_flow", phase: "start_edit" },
  { op: "editor_mode_flow", phase: "fullscreen" },
  { op: "editor_mode_flow", phase: "sync" },
  { op: "editor_mode_flow", phase: "stop_edit" },
];

defineOracle<History, History, Record<string, unknown>>({
  id: "composition.page-doc-journal",
  law: {
    id: "composition.page-doc-journal",
    statement:
      "Page merge/ops/anchors/pages/editor-state, DocumentHost Room/Workspace/Comments, and Journal/StateStore agree on concurrent HTML convergence, comment anchor survival, open/closed clean-URL parity, editor mode transitions, and fault-injected compaction crash-recovery.",
    authority:
      "document/model/merge.ts + document/model/pages.ts + contracts/page/ops.ts + contracts/page/anchors.ts + client/shell/editor-state.ts + document/api/host.ts + document/store/storage.ts",
  },
  owns: [
    "document/model/merge.ts",
    "document/model/pages.ts",
    "contracts/page/ops.ts",
    "contracts/page/anchors.ts",
    "client/shell/editor-state.ts",
    "document/api/host.ts",
    "document/api/comments.ts",
    "document/store/storage.ts",
  ],
  arbitrary: Arbitrary.schema(HistorySchema),
  histories: {
    runs: 15,
    fixedSeeds: [505, 606],
    maxShrinks: 40,
    fixed: [
      {
        name: "full-page-doc-journal-crash-recovery",
        history: FULL_PAGE_JOURNAL_HISTORY,
        enters: [
          "quoted-comment-added",
          "page-op-insert_note",
          "page-op-replace_tail",
          "page-op-attr_title",
          "server-push-rebased",
          "concurrent-edits-converged-valid-html",
          "anchor-survived-edits",
          "open-closed-clean-url-parity",
          "crash-recovered-fail_after_snap_parts",
          "crash-recovered-fail_after_head_put",
          "crash-recovered-fail_mid_commit",
          "crash-recovered-none",
          "quoted-text-deleted",
          "anchor-detected-deletion",
          "editor-state-edit",
          "editor-state-fullscreen-standby",
          "editor-state-sync",
          "editor-state-standby",
        ],
      },
    ],
  },
  states: [
    "quoted-comment-added",
    "page-op-insert_note",
    "page-op-replace_tail",
    "page-op-attr_title",
    "server-push-rebased",
    "concurrent-edits-converged-valid-html",
    "anchor-survived-edits",
    "open-closed-clean-url-parity",
    "crash-recovered-fail_after_snap_parts",
    "crash-recovered-fail_after_head_put",
    "crash-recovered-fail_mid_commit",
    "crash-recovered-none",
    "quoted-text-deleted",
    "anchor-detected-deletion",
    "editor-state-edit",
    "editor-state-fullscreen-standby",
    "editor-state-sync",
    "editor-state-standby",
  ],
  model: (plan) => runModel(plan),
  targets: [realTarget],
  check: checkTrace,
  calibrations: [
    {
      name: "catches-open-closed-clean-url-divergence",
      law: "composition.page-doc-journal",
      history: "full-page-doc-journal-crash-recovery",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint == "step:8" ? { ...o, value: { ...(o.value as Record<string, unknown>), parity: false } } : o)),
    },
    {
      name: "catches-corrupted-html-after-concurrent-edit",
      law: "composition.page-doc-journal",
      history: "full-page-doc-journal-crash-recovery",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint == "step:1" ? { ...o, value: { ...(o.value as Record<string, unknown>), wellFormed: false } } : o)),
    },
    {
      name: "catches-data-loss-after-compaction-crash",
      law: "composition.page-doc-journal",
      history: "full-page-doc-journal-crash-recovery",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint == "step:11" ? { ...o, value: { ...(o.value as Record<string, unknown>), exactMatch: false } } : o)),
    },
  ],
  determinism: true,
});
