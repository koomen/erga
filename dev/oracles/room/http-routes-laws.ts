// Oracles for DocumentHost HTTP routes, live page ranking, /api/stored, work API, and upload limits (`document/api/{http,host,uploads}.ts`).
// Owned modules: document/api/http.ts, document/api/host.ts, document/api/uploads.ts.

import * as Effect from "effect/Effect";
import { Arbitrary, Schema } from "effect";
import { DOC_HEADERS } from "../../../contracts/http/document.ts";
import { DocumentHost } from "../../../document/api/host.ts";
import type { DocumentDeps, DocumentDirectory } from "../../../document/life/document.ts";
import type { Sockets, Tab, TabSocket } from "../../../document/room/participants.ts";
import { TEXT_MAX } from "../../../document/model/content.ts";
import { KEYS } from "../../../document/store/storage.ts";
import { sha256Hex } from "../../../shared/bytes.ts";
import { MemoryBlobs, MemoryStorage } from "../../../tests/helpers/memory-store.ts";
import { defineOracle, differs, pass, violation, type OracleTarget } from "../index.ts";
import { checkHostLifecycleAndCold } from "./room-host-checks.ts";
import { checkHttpRoutesDeep } from "./room-http-checks.ts";
import { handleFast } from "./room-http-harness.ts";
import { checkUploadsDeep } from "./room-uploads-checks.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const STREAM_BIN = new Uint8Array(TEXT_MAX + 64);
STREAM_BIN.fill(0x3c);
const STREAM_BIN_HASH = await sha256Hex(STREAM_BIN);

function makeDeps(
  storage: MemoryStorage,
  blobs: MemoryBlobs,
  opts: {
    maxProjectGb?: number;
    perms?: { login: string; role: "owner" | "editor" | "viewer" }[];
    render?: DocumentDeps["render"];
  } = {}
): DocumentDeps {
  let row = {
    id: "doc1",
    owner: "ada",
    title: "Doc",
    slug: "doc",
    titleSet: false,
    slugSet: false,
    created: 1,
    modified: null,
    expires: null,
  };
  const perms = opts.perms ?? [{ login: "ada", role: "owner" }];
  const directory: DocumentDirectory = {
    get: async () => row,
    rename: async (_id, patch) => {
      row = { ...row, ...(patch.title != null ? { title: patch.title, titleSet: Boolean(patch.title) } : {}) };
      return { doc: row };
    },
    add: async () => ({ doc: row }),
    edited: async () => ({ doc: row, renamed: false }),
    setPages: async () => {},
    setExpires: async () => {},
    keep: async () => {},
    remove: async () => {},
    decide: async (who, doc, list) =>
      who ? (list.find((p) => p.login === who.login)?.role ?? (who.login === doc.owner ? "owner" : null)) : null,
    permissions: async () => perms,
    activity: { add: async () => {}, mergeFellBack: async () => {} },
    config: {
      get: async (k) => (k === "max_file_mb" ? 100 : k === "max_project_gb" ? (opts.maxProjectGb ?? 5) : null),
    },
  };
  return {
    storage,
    reanchor: () => {},
    blobs,
    directory,
    tabs: { count: () => 0, closeAll: () => {} },
    sandbox: async () => {
      throw new Error("no sandbox");
    },
    ...(opts.render ? { render: opts.render } : {}),
    descriptionKey: async () => "",
    sites: { forget: async () => {} },
    timing: { idleMs: 60_000, maxMs: 300_000, writeDelay: 60_000, fileDelay: 60_000 },
    background: () => {},
    log: () => {},
  };
}

const HttpRoutesPlanSchema = Schema.Struct({
  mode: Schema.Literals(["routes-and-live", "limits-and-big-arrive", "http-deep", "host-cold-and-lifecycle", "uploads-deep"]),
});
type HttpRoutesPlan = typeof HttpRoutesPlanSchema.Type;

const realHttpRoutesTarget: OracleTarget<HttpRoutesPlan> = {
  name: "real",
  kind: "real",
  async drive(plan, observe) {
    const adaHdrs = {
      [DOC_HEADERS.who]: JSON.stringify({ login: "ada" }),
      [DOC_HEADERS.person]: JSON.stringify({ id: "ada", name: "Ada" }),
    };
    const boHdrs = {
      [DOC_HEADERS.who]: JSON.stringify({ login: "bo" }),
      [DOC_HEADERS.person]: JSON.stringify({ id: "bo", name: "Bo" }),
    };

    if (plan.mode === "http-deep") {
      await checkHttpRoutesDeep();
      observe("out", { ok: true });
      return;
    }
    if (plan.mode === "host-cold-and-lifecycle") {
      await checkHostLifecycleAndCold();
      observe("out", { ok: true });
      return;
    }
    if (plan.mode === "uploads-deep") {
      await checkUploadsDeep();
      observe("out", { ok: true });
      return;
    }
    if (plan.mode === "routes-and-live") {
      const storage = new MemoryStorage();
      const blobs = new MemoryBlobs();
      const socks = new Map<TabSocket, Tab>();
      const sentAda: unknown[] = [];
      const sockets: Sockets<TabSocket> = {
        all: () => [...socks.keys()],
        tabOf: (s) => socks.get(s) ?? null,
        keep: (s, t) => void socks.set(s, t),
      };
      const host = new DocumentHost(
        makeDeps(storage, blobs, {
          perms: [
            { login: "ada", role: "owner" },
            { login: "bo", role: "viewer" },
          ],
          render: async (job) => ({ errors: [], value: job.html }),
        }),
        sockets
      );
      await Effect.runPromise(
        host.create(
          "ada",
          "doc1",
          {
            "index.html": '<h1>Home</h1><img src="pic.png"><p>body</p>',
            "other.html": '<h1>Other</h1><a href="https://example.com">x</a>',
            "pic.png": new Uint8Array([1, 2, 3, 4]),
          },
          "index.html",
          { expires: null }
        )
      );
      await storage.put(KEYS.unwritten, ["index.html"]);
      const passHdr = { [DOC_HEADERS.checked]: "files" };
      const docRoot = await handleFast(host.handle(new Request("https://example.com/doc/", { headers: passHdr })));
      const docRootEtag = docRoot.headers.get("etag") ?? "";
      const doc304 = await handleFast(
        host.handle(new Request("https://example.com/doc/index.html", { headers: { ...passHdr, "if-none-match": docRootEtag } }))
      );
      const docBlobOpen = await handleFast(host.handle(new Request("https://example.com/doc/pic.png", { headers: passHdr })));
      const doc404Open = await handleFast(host.handle(new Request("https://example.com/doc/nope.html", { headers: passHdr })));
      const docBadOpen = await handleFast(host.handle(new Request("https://example.com/doc/..%2Fsecret", { headers: passHdr })));

      // GET /api/doc & GET /api/start
      const infoRes = await handleFast(host.handle(new Request("https://example.com/api/doc", { headers: adaHdrs })));
      const infoJson = (await infoRes.json()) as { name: string; userId: string; canEdit: boolean; maxFileMb: number };
      const startRes = await handleFast(host.handle(new Request("https://example.com/api/start", { headers: adaHdrs })));
      const startBytes = new Uint8Array(await startRes.arrayBuffer());

      // /api/stored GET/PUT: bad path 400, viewer 403, binary 415, stale If-Match 412, valid If-Match 200
      const storedBadGet = await handleFast(host.handle(new Request("https://example.com/api/stored/..%2Fx", { headers: adaHdrs })));
      const storedBadPut = await handleFast(
        host.handle(new Request("https://example.com/api/stored/..%2Fx", { method: "PUT", headers: adaHdrs, body: "x" }))
      );
      const storedViewerPut = await handleFast(
        host.handle(new Request("https://example.com/api/stored/index.html", { method: "PUT", headers: boHdrs, body: "x" }))
      );
      const storedBinPut = await handleFast(
        host.handle(new Request("https://example.com/api/stored/pic.png", { method: "PUT", headers: adaHdrs, body: "x" }))
      );
      const storedStalePut = await handleFast(
        host.handle(
          new Request("https://example.com/api/stored/index.html", {
            method: "PUT",
            headers: { ...adaHdrs, "if-match": '"wrong-etag"' },
            body: "<h1>New</h1>",
          })
        )
      );
      const curStored = await handleFast(host.handle(new Request("https://example.com/api/stored/index.html", { headers: adaHdrs })));
      const storedOkPut = await handleFast(
        host.handle(
          new Request("https://example.com/api/stored/index.html", {
            method: "PUT",
            headers: { ...adaHdrs, "if-match": curStored.headers.get("etag") ?? "" },
            body: '<h1>Home2</h1><img src="pic.png"><p>body</p>',
          })
        )
      );

      // eval_in_page preview (valid & bad aim) + live with no tabs open + open_page missing & 0 tabs
      const previewOk = await handleFast(
        host.handle(
          new Request("https://example.com/api/operations/eval_in_page", {
            method: "POST",
            headers: { ...adaHdrs, "content-type": "application/json" },
            body: JSON.stringify({
              path: "index.html",
              expression: "1",
              edits: [{ oldText: "body", newText: "previewed" }],
            }),
          })
        )
      );
      const previewBad = await handleFast(
        host.handle(
          new Request("https://example.com/api/operations/eval_in_page", {
            method: "POST",
            headers: { ...adaHdrs, "content-type": "application/json" },
            body: JSON.stringify({
              path: "index.html",
              expression: "1",
              edits: [{ oldText: "NOT_PRESENT", newText: "x" }],
            }),
          })
        )
      );
      const liveNoTabs = await handleFast(
        host.handle(
          new Request("https://example.com/api/operations/eval_in_page", {
            method: "POST",
            headers: { ...adaHdrs, "content-type": "application/json" },
            body: JSON.stringify({ expression: "1", live: true }),
          })
        )
      );
      const openNoTabs = await handleFast(
        host.handle(
          new Request("https://example.com/api/operations/open_page", {
            method: "POST",
            headers: { ...adaHdrs, "content-type": "application/json" },
            body: JSON.stringify({ path: "other" }),
          })
        )
      );
      const openMissing = await handleFast(
        host.handle(
          new Request("https://example.com/api/operations/open_page", {
            method: "POST",
            headers: { ...adaHdrs, "content-type": "application/json" },
            body: JSON.stringify({ path: "no-such-page" }),
          })
        )
      );

      // Live page with 2 open tabs: declined tab loses to focused (rank: 2) tab via POST /api/live
      const opened = (await Effect.runPromise(
        host.admit(
          new Request("https://example.com/api/doc", {
            headers: { [DOC_HEADERS.person]: JSON.stringify({ id: "ada", name: "Ada" }), [DOC_HEADERS.access]: "edit" },
          })
        )
      ))!;
      const ws1: TabSocket = { send: (m) => sentAda.push(m), close: () => {} };
      const ws2: TabSocket = { send: () => {}, close: () => {} };
      socks.set(ws1, { id: "t1", readOnly: false, epoch: opened.room.epoch, person: { id: "ada", name: "Ada" }, events: true });
      socks.set(ws2, { id: "t2", readOnly: false, epoch: opened.room.epoch, person: { id: "ada", name: "Ada" }, events: true });
      host.participants.join(ws1);
      host.participants.join(ws2);
      const livePromise = handleFast(
        host.handle(
          new Request("https://example.com/api/operations/eval_in_page", {
            method: "POST",
            headers: { ...adaHdrs, "content-type": "application/json" },
            body: JSON.stringify({ expression: "1+1", live: true }),
          })
        )
      );
      let liveMsg: { type: string; id?: string } | undefined;
      for (let i = 0; i < 40 && !liveMsg; i++) {
        await new Promise((r) => setTimeout(r, 0));
        liveMsg = sentAda
          .filter((m): m is string => typeof m === "string" && m.startsWith("{"))
          .map((m) => JSON.parse(m) as { type: string; id?: string })
          .find((m) => m.type === "live");
      }
      if (liveMsg?.id) {
        await handleFast(
          host.handle(
            new Request("https://example.com/api/live", {
              method: "POST",
              headers: { ...adaHdrs, "content-type": "application/json" },
              body: JSON.stringify({
                id: liveMsg.id,
                value: JSON.stringify({ inspect: { value: "declined" }, tab: { page: "index.html" } }),
                declined: true,
                rank: 2,
              }),
            })
          )
        );
        await handleFast(
          host.handle(
            new Request("https://example.com/api/live", {
              method: "POST",
              headers: { ...adaHdrs, "content-type": "application/json" },
              body: JSON.stringify({
                id: liveMsg.id,
                value: JSON.stringify({ inspect: { value: "focused-win" }, tab: { page: "index.html", focused: true } }),
                rank: 2,
              }),
            })
          )
        );
      }
      const liveRes = await livePromise;
      const liveText = await liveRes.text();

      // Work API: GET /api/undo (undoable), POST /api/undo, POST /api/redo, POST /api/undo-turn, GET /api/turn-diff
      const undoableRes = await handleFast(host.handle(new Request("https://example.com/api/undo", { headers: adaHdrs })));
      const undoRes = await handleFast(host.handle(new Request("https://example.com/api/undo", { method: "POST", headers: adaHdrs })));
      const redoRes = await handleFast(host.handle(new Request("https://example.com/api/redo", { method: "POST", headers: adaHdrs })));
      const undoTurnRes = await handleFast(
        host.handle(new Request("https://example.com/api/undo-turn", { method: "POST", headers: adaHdrs }))
      );
      const turnDiffRes = await handleFast(host.handle(new Request("https://example.com/api/turn-diff", { headers: adaHdrs })));

      // treeOp move, delete, invalid; rename; relative refs; restore; delete doc
      const treeBefore = (await Effect.runPromise(host.call((c) => c.tree())))!;
      const idxRel = treeBefore.entries.find((e) => e.path === "index.html")?.relative === true;
      const otherRel = treeBefore.entries.find((e) => e.path === "other.html")?.relative === false;
      const moveRes = await Effect.runPromise(
        host.call((c) => c.treeOp({ op: "move", from: "other.html", to: "moved.html" }, { login: "ada" }))
      );
      const delRes = await Effect.runPromise(host.call((c) => c.treeOp({ op: "delete", path: "moved.html" }, { login: "ada" })));
      const badTreeRes = await Effect.runPromise(host.call((c) => c.treeOp({ op: "delete", path: "index.html" }, { login: "ada" })));
      const renRes = await Effect.runPromise(host.call((c) => c.rename({ id: "ada", name: "Ada" }, { title: "Title2" })));
      const restoreRes = await Effect.runPromise(host.restore(1, { login: "ada" }));
      const restoredIdx = (await host.roomText("index.html"))?.toString() ?? "";
      await Effect.runPromise(host.delete());
      const afterDeleteView = await Effect.runPromise(host.view({ login: "ada" }, { page: "" }));

      observe("out", {
        docStatuses: [docRoot.status, doc304.status, docBlobOpen.status, doc404Open.status, docBadOpen.status],
        infoOk:
          infoRes.status === 200 &&
          infoJson.name === "index.html" &&
          infoJson.userId === "ada" &&
          infoJson.canEdit &&
          infoJson.maxFileMb === 100,
        startOk: startRes.status === 200 && startRes.headers.get("cache-control") === "no-store" && startBytes.length > 10,
        storedStatuses: [
          storedBadGet.status,
          storedBadPut.status,
          storedViewerPut.status,
          storedBinPut.status,
          storedStalePut.status,
          storedOkPut.status,
        ],
        previewAndOpen: {
          previewOk: previewOk.status === 200 && (await previewOk.text()).includes("previewed"),
          previewBad: previewBad.status === 400 && (await previewBad.text()).includes("Nothing was rendered"),
          liveNoTabs: liveNoTabs.status === 400 && (await liveNoTabs.text()).includes("no editor tab open"),
          openNoTabs: openNoTabs.status === 200 && (await openNoTabs.text()).includes("no editor open"),
          openMissingStatus: openMissing.status,
          liveWinner: liveRes.status === 200 && liveText.includes("focused-win"),
        },
        workStatuses: [undoableRes.status, undoRes.status, redoRes.status, undoTurnRes.status, turnDiffRes.status],
        treeAndLifecycle: {
          idxRel,
          otherRel,
          moveOk: moveRes?.ok === true,
          delOk: delRes?.ok === true,
          badTreeFailed: badTreeRes?.ok === false && badTreeRes.status === 400,
          renOk: renRes?.ok === true && renRes.name.title === "Title2",
          restoredOk: restoreRes.ok && restoredIdx.includes("<h1>Home</h1>"),
          deletedGone: afterDeleteView === null,
        },
      });
      return;
    }

    // Mode 2: max_project_gb limit, big (>TEXT_MAX) streaming arrival (fresh + dedup + index refusal), revoked writer 403 before reading body
    const storage = new MemoryStorage();
    const blobs = new MemoryBlobs();
    let boRole: "editor" | "viewer" = "editor";
    const deps = makeDeps(storage, blobs, {
      maxProjectGb: 0.000001,
      perms: [
        { login: "ada", role: "owner" },
        { login: "bo", role: "editor" },
      ],
    });
    const baseDir = deps.directory;
    deps.directory = {
      ...baseDir,
      permissions: async () => [
        { login: "ada", role: "owner" },
        { login: "bo", role: boRole },
      ],
    };
    const host = new DocumentHost(deps);
    await Effect.runPromise(host.create("ada", "doc1", { "index.html": "<p>ok</p>" }, "index.html", { expires: null }));

    const projCapPut = await Effect.runPromise(
      host.handle(
        new Request("https://example.com/api/files/over.txt", {
          method: "PUT",
          headers: { ...adaHdrs, "content-length": "2000" },
          body: "a".repeat(2000),
        })
      )
    );
    const projCapWait = await Effect.runPromise(
      host.write(
        { "over-wait.bin": { hash: STREAM_BIN_HASH, size: 2000, at: 1 } },
        [],
        { login: "ada" },
        { who: { login: "ada" }, name: "Ada", origin: "https://example.com" }
      )
    );

    // Revoked writer BEFORE reading body: 403 and zero bytes read (highWaterMark: 0 prevents eager pull)!
    const smallBytes = enc("secret-bytes");
    const smallHash = await sha256Hex(smallBytes);
    await Effect.runPromise(
      host.write(
        { "bo-file.txt": { hash: smallHash, size: smallBytes.length, at: 1 } },
        [],
        { login: "bo" },
        { who: { login: "bo" }, name: "Bo", origin: "https://example.com" }
      )
    );
    boRole = "viewer";
    await Effect.runPromise(
      host.setPermissions([
        { login: "ada", role: "owner" },
        { login: "bo", role: "viewer" },
      ])
    );
    let bodyRead = false;
    const unreadBody = new ReadableStream<Uint8Array>(
      {
        pull(c) {
          bodyRead = true;
          c.enqueue(smallBytes);
          c.close();
        },
      },
      { highWaterMark: 0 }
    );
    const revokedPre403 = await Effect.runPromise(
      host.handle(
        new Request(`https://example.com/api/blobs/${smallHash}`, {
          method: "PUT",
          headers: { "content-length": String(smallBytes.length) },
          body: unreadBody,
        })
      )
    );

    // Big (> TEXT_MAX) streaming arrival: fresh stream + dedup stream (blob lands in store between write & arrive) + index refusal
    const bigBlobs = new MemoryBlobs();
    const bigHost = new DocumentHost(makeDeps(new MemoryStorage(), bigBlobs));
    await Effect.runPromise(bigHost.create("ada", "doc2", { "index.html": "<p>ok</p>" }, "index.html", { expires: null }));
    await Effect.runPromise(
      bigHost.write(
        {
          "big1.bin": { hash: STREAM_BIN_HASH, size: STREAM_BIN.length, at: 1 },
          "index.html": { hash: STREAM_BIN_HASH, size: STREAM_BIN.length, at: 1 },
        },
        [],
        { login: "ada" },
        { who: { login: "ada" }, name: "Ada", origin: "https://example.com" }
      )
    );
    const bigFreshRes = await Effect.runPromise(
      bigHost.handle(
        new Request(`https://example.com/api/blobs/${STREAM_BIN_HASH}`, {
          method: "PUT",
          headers: { "content-length": String(STREAM_BIN.length) },
          body: STREAM_BIN,
        })
      )
    );
    const bigFreshJson = (await bigFreshRes.json()) as { ok: boolean; written?: string[]; refused?: { path: string }[] };

    // Dedup inside arrived(): create wait before blob exists, then seed blob store before PUT arrives
    const bigBlobs2 = new MemoryBlobs();
    const bigHost2 = new DocumentHost(makeDeps(new MemoryStorage(), bigBlobs2));
    await Effect.runPromise(bigHost2.create("ada", "doc3", { "index.html": "<p>ok</p>" }, "index.html", { expires: null }));
    await Effect.runPromise(
      bigHost2.write(
        { "big2.bin": { hash: STREAM_BIN_HASH, size: STREAM_BIN.length, at: 2 } },
        [],
        { login: "ada" },
        { who: { login: "ada" }, name: "Ada", origin: "https://example.com" }
      )
    );
    await bigBlobs2.put(STREAM_BIN_HASH, STREAM_BIN, STREAM_BIN.length);
    const bigDedupRes = await Effect.runPromise(
      bigHost2.handle(
        new Request(`https://example.com/api/blobs/${STREAM_BIN_HASH}`, {
          method: "PUT",
          headers: { "content-length": String(STREAM_BIN.length) },
          body: STREAM_BIN,
        })
      )
    );

    observe("out", {
      projCapPutStatus: projCapPut.status,
      projCapLimit: projCapWait.refused[0]?.limit?.setting ?? null,
      revokedPre403Status: revokedPre403.status,
      revokedReadZeroBytes: !bodyRead,
      bigFreshOk:
        bigFreshRes.status === 200 &&
        bigFreshJson.ok &&
        bigFreshJson.written?.includes("big1.bin") === true &&
        bigFreshJson.refused?.some((r) => r.path === "index.html") === true,
      bigDedupStatus: bigDedupRes.status,
    });
  },
};

defineOracle<HttpRoutesPlan, HttpRoutesPlan, Record<string, unknown>>({
  id: "room.http-routes-live-stored-and-limits",
  owns: ["document/api/http.ts", "document/api/host.ts", "document/api/uploads.ts"],
  law: {
    id: "room.http-routes-live-stored-and-limits",
    statement:
      "HTTP serves /api/doc, /api/start, /api/stored (with If-Match/412/403/415), /api/live ranking, work undo/redo API, tree move/delete & rename, restore/delete lifecycle, max_project_gb limits, zero-byte refusal for revoked waits, and big blob streaming arrival.",
    authority: "document/api/{http,host,uploads}.ts",
  },
  arbitrary: Arbitrary.schema(HttpRoutesPlanSchema),
  histories: {
    fixedSeeds: [0],
    runs: 2,
    fixed: [
      { name: "routes-and-live", history: { mode: "routes-and-live" } },
      { name: "limits-and-big-arrive", history: { mode: "limits-and-big-arrive" } },
      { name: "http-deep", history: { mode: "http-deep" } },
      { name: "host-cold-and-lifecycle", history: { mode: "host-cold-and-lifecycle" } },
      { name: "uploads-deep", history: { mode: "uploads-deep" } },
    ],
  },
  targets: [realHttpRoutesTarget],
  model: (plan) =>
    plan.mode === "http-deep" || plan.mode === "host-cold-and-lifecycle" || plan.mode === "uploads-deep"
      ? { ok: true }
      : plan.mode === "routes-and-live"
        ? {
            docStatuses: [200, 304, 200, 404, 404],
            infoOk: true,
            startOk: true,
            storedStatuses: [400, 400, 403, 415, 412, 200],
            previewAndOpen: {
              previewOk: true,
              previewBad: true,
              liveNoTabs: true,
              openNoTabs: true,
              openMissingStatus: 400,
              liveWinner: true,
            },
            workStatuses: [200, 200, 200, 200, 200],
            treeAndLifecycle: {
              idxRel: true,
              otherRel: true,
              moveOk: true,
              delOk: true,
              badTreeFailed: true,
              renOk: true,
              restoredOk: true,
              deletedGone: true,
            },
          }
        : {
            projCapPutStatus: 413,
            projCapLimit: "max_project_gb",
            revokedPre403Status: 403,
            revokedReadZeroBytes: true,
            bigFreshOk: true,
            bigDedupStatus: 200,
          },
  check: (_p, trace, expected) => {
    const got = trace.find((o) => o.checkpoint === "out")?.value;
    if (!got) return violation("room.http-routes-live-stored-and-limits", "out", "missing observation");
    return differs("room.http-routes-live-stored-and-limits", "out", got, expected) ?? pass;
  },
  calibrations: [
    {
      name: "catches-revoked-wait-reading-body",
      law: "room.http-routes-live-stored-and-limits",
      history: "limits-and-big-arrive",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "out" ? { ...o, value: { ...(o.value as object), revokedReadZeroBytes: false } } : o)),
    },
  ],
  determinism: true,
});
