// Deep boundary checks for `wire-laws.ts` covering:
//   - document/room/minimal.ts
//   - contracts/room/{yjs,socket}.ts
//   - document/api/view.ts

import * as Effect from "effect/Effect";
import * as Y from "yjs";
import { DELETED_NOTE, PING, PONG } from "../../../contracts/room/socket.ts";
import {
  Awareness,
  Decoder,
  Encoder,
  OUTDATED_MS,
  applyAwarenessUpdate,
  encodeAwarenessUpdate,
  mapAwarenessUpdate,
  readSyncMessage,
  removeAwarenessStates,
} from "../../../contracts/room/yjs.ts";
import { DocumentView, MIME, docFile, mimeOf, viewPage } from "../../../document/api/view.ts";
import { assetsById, DocSet, idAt, putAsset, putText, textAt } from "../../../document/model/content.ts";
import { aligned } from "../../../document/room/minimal.ts";
import { NoSuchDocument } from "../../../document/store/storage.ts";
import { MemoryStorage } from "../../../tests/helpers/memory-store.ts";

/** A view's doc whose texts are all held: each text's ViewPage worked out as asked. */
export const held = (d: DocSet | null) =>
  d && { doc: d, page: (p: string) => Effect.succeed(textAt(d, p) ? viewPage(p, textAt(d, p)!.toString()) : null) };

const enc = (s: string) => new TextEncoder().encode(s);

function check(failures: string[], ok: boolean, label: string): void {
  if (!ok) failures.push(label);
}

export function checkMinimalAlignmentBoundaries(): string | null {
  const failures: string[] = [];

  // 1. Plain text containing ">" with no preceding "<": lt=-1 == lastIndexOf(">")=-1 must NOT treat start as tag!
  const plainGt = aligned("abc>", [{ from: 2, to: 3, insert: "X" }]);
  check(
    failures,
    plainGt.length === 1 && plainGt[0]!.from === 2 && plainGt[0]!.to === 3 && plainGt[0]!.insert === "X",
    "plain text with > not misclassified as tag"
  );

  // 2. Touching aligned spans (a.from === prev.to) MUST join into one change.
  const touching = aligned("abcd", [
    { from: 0, to: 2, insert: "XX" },
    { from: 2, to: 4, insert: "YY" },
  ]);
  check(
    failures,
    touching.length === 1 && touching[0]!.from === 0 && touching[0]!.to === 4 && touching[0]!.insert === "XXYY",
    "touching changes join at a.from === prev.to"
  );

  // 3. Adjacent non-noop changes whose join equals original text filter out completely via c.from < c.to || c.insert.
  const cancel = aligned("ab", [
    { from: 0, to: 1, insert: "" },
    { from: 1, to: 2, insert: "ab" },
  ]);
  check(failures, cancel.length === 0, "cancelling joined changes filter out empty change");

  // 4. Prefix/suffix trim bounds: from+s==to, to-e==from+s, insert.length-e==s (kills random-only & boundary mutations).
  const insEnd = aligned("xxABAB", [{ from: 2, to: 4, insert: "ABAB" }]);
  check(
    failures,
    insEnd.length === 1 && insEnd[0]!.from === 4 && insEnd[0]!.to === 4 && insEnd[0]!.insert === "AB",
    "prefix trim stops at from+s === to"
  );
  const insStart = aligned("XYABxx", [{ from: 2, to: 4, insert: "XYAB" }]);
  check(
    failures,
    insStart.length === 1 && insStart[0]!.from === 2 && insStart[0]!.to === 2 && insStart[0]!.insert === "XY",
    "suffix trim stops at to-e === from+s"
  );
  const delSuffix = aligned("xxABABxx", [{ from: 2, to: 6, insert: "AB" }]);
  check(
    failures,
    delSuffix.length === 1 && delSuffix[0]!.from === 4 && delSuffix[0]!.to === 6 && delSuffix[0]!.insert === "",
    "suffix trim stops at insert.length-e === s"
  );

  // 5. Head tag back-off BEFORE suffix trim allows suffix trim to reach tag boundary (from=0 and from>0).
  const headBack0 = aligned("<abc>b>", [{ from: 0, to: 7, insert: "<ab>" }]);
  check(
    failures,
    headBack0.length === 1 && headBack0[0]!.from === 0 && headBack0[0]!.to === 5 && headBack0[0]!.insert === "<a",
    "head back-off at from=0 frees suffix trim"
  );
  const headBackOff = aligned("xx<abc>b>", [{ from: 2, to: 9, insert: "<ab>" }]);
  check(
    failures,
    headBackOff.length === 1 && headBackOff[0]!.from === 2 && headBackOff[0]!.to === 7 && headBackOff[0]!.insert === "<a",
    "head back-off at from>0 frees suffix trim"
  );

  return failures.length ? failures.join("; ") : null;
}

export function checkWireAndAwarenessBoundaries(): string | null {
  const failures: string[] = [];

  // 1. contracts/room/socket.ts protocol constants.
  check(
    failures,
    PING === "ping" && PONG === "pong" && DELETED_NOTE === "This document was deleted.",
    "socket constants PING, PONG, DELETED_NOTE"
  );

  // 2. Decoder exact error messages & truncated multi-byte varint (pos >= arr.length vs pos > arr.length).
  const catchMsg = (fn: () => void): string | null => {
    try {
      fn();
      return null;
    } catch (e) {
      return (e as Error).message;
    }
  };
  check(failures, catchMsg(() => new Decoder(new Uint8Array([])).readUint()) === "Unexpected end of array", "empty readUint message");
  check(
    failures,
    catchMsg(() => new Decoder(new Uint8Array([0x80])).readUint()) === "Unexpected end of array",
    "truncated multi-byte varint throws Unexpected end of array"
  );
  check(
    failures,
    catchMsg(() => new Decoder(new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01])).readUint()) ===
      "Integer out of range",
    "overflow varint throws Integer out of range"
  );
  check(
    failures,
    catchMsg(() => new Decoder(new Uint8Array([5, 1, 2])).readBytes()) === "Unexpected end of array",
    "truncated readBytes throws Unexpected end of array"
  );
  // Unknown sync message kind MUST throw exact "Unknown message type" (with payload bytes so SYNC_STEP2/UPDATE wouldn't throw EOF).
  const badSync = new Encoder();
  badSync.writeUint(99);
  badSync.writeBytes(new Uint8Array([0, 0]));
  check(
    failures,
    catchMsg(() => readSyncMessage(new Decoder(badSync.toBytes()), new Encoder(), new Y.Doc(), "x")) === "Unknown message type",
    "unknown sync kind throws Unknown message type"
  );
  // mapAwarenessUpdate rejects primitive JSON state with exact message.
  const badAw = new Encoder();
  badAw.writeUint(1);
  badAw.writeUint(1);
  badAw.writeUint(1);
  badAw.writeString("123");
  check(
    failures,
    catchMsg(() => mapAwarenessUpdate(badAw.toBytes(), (_c, s) => s)) === "a presence state is an object or null",
    "non-object awareness state throws exact message"
  );

  // 3. Awareness local events (added/updated/removed, same() edge cases, origin="local", setLocalStateField,
  //    removeAwarenessStates remote vs local, encodeAwarenessUpdate on null state, applyAwarenessUpdate removed event).
  const d1 = new Y.Doc();
  d1.clientID = 501;
  const aw1 = new Awareness(d1);
  const changes: { c: { added: number[]; updated: number[]; removed: number[] }; origin: unknown }[] = [];
  const updates: { c: { added: number[]; updated: number[]; removed: number[] }; origin: unknown }[] = [];
  aw1.on("change", (c, origin) => changes.push({ c, origin }));
  aw1.on("update", (c, origin) => updates.push({ c, origin }));

  // Update from initial {} -> { x: 1 }: updated=[501], origin="local".
  aw1.setLocalState({ x: 1 });
  check(
    failures,
    changes.length === 1 &&
      changes[0]!.origin === "local" &&
      changes[0]!.c.added.length === 0 &&
      changes[0]!.c.updated[0] === 501 &&
      changes[0]!.c.removed.length === 0 &&
      updates.length === 1 &&
      updates[0]!.origin === "local",
    "setLocalState update fires change & update with origin='local'"
  );

  // Identical state -> NO change event, YES update event!
  changes.length = 0;
  updates.length = 0;
  aw1.setLocalState({ x: 1 });
  check(
    failures,
    changes.length === 0 && updates.length === 1 && updates[0]!.c.updated[0] === 501,
    "identical setLocalState skips change and emits update"
  );

  // same() edge cases: primitive vs object, null vs object, object vs null, array vs plain object, missing key with undefined value!
  const sameTransitions: Record<string, unknown>[] = [
    { x: { nested: 1 } }, // primitive (1) -> object
    { x: null }, // object -> null
    { x: { nested: 1 } }, // null -> object
    { x: [1] }, // object -> array
    { x: { 0: 1 } }, // array -> object with matching key "0"
    { a: undefined }, // key set { a: undefined }
    { b: undefined }, // different key with undefined value (k in b is false even though same(undefined, undefined) is true!)
  ];
  for (const st of sameTransitions) {
    changes.length = 0;
    aw1.setLocalState(st);
    check(failures, changes.length === 1, `same() distinguishes transition to ${JSON.stringify(st)}`);
  }

  // setLocalState(null) -> deletes from states, emits removed=[501] with origin="local", encodeAwarenessUpdate encodes null cleanly!
  changes.length = 0;
  updates.length = 0;
  aw1.setLocalState(null);
  check(
    failures,
    !aw1.states.has(501) &&
      changes.length === 1 &&
      changes[0]!.c.removed[0] === 501 &&
      changes[0]!.c.added.length === 0 &&
      changes[0]!.c.updated.length === 0 &&
      updates.length === 1 &&
      updates[0]!.c.removed[0] === 501,
    "setLocalState(null) deletes state and emits removed"
  );
  // encodeAwarenessUpdate for removed client (states.get(501) === undefined) uses ?? null -> decodable "null" state.
  const nullEnc = encodeAwarenessUpdate(aw1, [501]);
  const nullDec = new Decoder(nullEnc);
  check(
    failures,
    nullDec.readUint() === 1 && nullDec.readUint() === 501 && (nullDec.readUint(), nullDec.readString() === "null"),
    "encodeAwarenessUpdate encodes missing state as null"
  );
  // setLocalStateField on null state is a no-op!
  changes.length = 0;
  updates.length = 0;
  aw1.setLocalStateField("k", "v");
  check(failures, aw1.getLocalState() === null && changes.length === 0 && updates.length === 0, "setLocalStateField on null is no-op");

  // setLocalState({...}) from null -> added=[501], updated=[], removed=[]!
  changes.length = 0;
  aw1.setLocalState({ ok: true });
  check(
    failures,
    changes.length === 1 && changes[0]!.c.added[0] === 501 && changes[0]!.c.updated.length === 0 && changes[0]!.c.removed.length === 0,
    "setLocalState from null emits added=[id]"
  );
  aw1.setLocalStateField("extra", 9);
  check(failures, aw1.getLocalState()?.extra === 9, "setLocalStateField updates field when local state non-null");

  // Apply remote client 602, then remove via applyAwarenessUpdate(null) -> change.removed=[602], then add 603 & removeAwarenessStates remote only!
  const d2 = new Y.Doc();
  d2.clientID = 602;
  const aw2 = new Awareness(d2);
  aw2.setLocalState({ peer: 2 });
  applyAwarenessUpdate(aw1, encodeAwarenessUpdate(aw2, [602]), "net");
  changes.length = 0;
  aw2.setLocalState(null);
  applyAwarenessUpdate(aw1, encodeAwarenessUpdate(aw2, [602]), "net");
  check(failures, changes.length === 1 && changes[0]!.c.removed[0] === 602, "applyAwarenessUpdate null emits removed=[602]");

  const d3 = new Y.Doc();
  d3.clientID = 603;
  const aw3 = new Awareness(d3);
  aw3.setLocalState({ peer: 3 });
  applyAwarenessUpdate(aw1, encodeAwarenessUpdate(aw3, [603]), "net");
  const clockBeforeRemoteRemove = aw1.meta.get(501)!.clock;
  changes.length = 0;
  removeAwarenessStates(aw1, [603], "drop-remote");
  check(
    failures,
    !aw1.states.has(603) &&
      aw1.meta.get(501)!.clock === clockBeforeRemoteRemove &&
      changes.length === 1 &&
      changes[0]!.origin === "drop-remote" &&
      changes[0]!.c.removed[0] === 603,
    "removeAwarenessStates on remote client leaves local clock untouched"
  );

  // Removing local client when local state is already null does not increment clock or emit events.
  aw1.setLocalState(null);
  const clockWhileNull = aw1.meta.get(501)!.clock;
  changes.length = 0;
  removeAwarenessStates(aw1, [501], "already-null");
  check(
    failures,
    aw1.meta.get(501)!.clock === clockWhileNull && changes.length === 0,
    "removeAwarenessStates on null local client is no-op"
  );
  aw1.destroy();
  aw2.destroy();
  aw3.destroy();

  // 4. Awareness keepalive (OUTDATED_MS/2) & remote timeout (OUTDATED_MS) interval + doc.destroy() hook!
  const realDateNow = Date.now;
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  let fakeNow = 2_000_000;
  let capturedTick: (() => void) | null = null;
  let capturedMs = 0;
  let clearedCount = 0;
  Date.now = () => fakeNow;
  globalThis.setInterval = ((fn: () => void, ms?: number) => {
    capturedTick = fn;
    capturedMs = ms ?? 0;
    return 4242 as unknown as ReturnType<typeof setInterval>;
  }) as typeof setInterval;
  globalThis.clearInterval = ((id: ReturnType<typeof setInterval>) => {
    if ((id as unknown as number) === 4242) clearedCount++;
  }) as typeof clearInterval;
  try {
    const dtDoc = new Y.Doc();
    dtDoc.clientID = 701;
    const awT = new Awareness(dtDoc);
    const tEvents: { removed: number[]; origin: unknown }[] = [];
    awT.on("change", (c, origin) => tEvents.push({ removed: c.removed, origin }));
    check(failures, capturedMs === OUTDATED_MS / 10 && capturedTick !== null, "Awareness interval is OUTDATED_MS / 10");

    // Add remote peer 702 at t=2_000_000.
    const remEnc = new Encoder();
    remEnc.writeUint(1);
    remEnc.writeUint(702);
    remEnc.writeUint(1);
    remEnc.writeString(JSON.stringify({ r: 1 }));
    applyAwarenessUpdate(awT, remEnc.toBytes(), "net");
    const initLocalClock = awT.meta.get(701)!.clock;

    // Advance OUTDATED_MS/2 - 1: neither keepalive nor remote expiry fires.
    fakeNow = 2_000_000 + OUTDATED_MS / 2 - 1;
    capturedTick!();
    check(
      failures,
      awT.meta.get(701)!.clock === initLocalClock && awT.states.has(702),
      "before OUTDATED_MS/2 neither renew nor expiry fires"
    );

    // Advance to OUTDATED_MS/2: local keepalive renews (clock+1), remote 702 stays alive!
    fakeNow = 2_000_000 + OUTDATED_MS / 2;
    capturedTick!();
    check(
      failures,
      awT.meta.get(701)!.clock === initLocalClock + 1 && awT.states.has(702),
      "at OUTDATED_MS/2 local keepalive renews and remote survives"
    );

    // Advance to OUTDATED_MS - 1 since remote joined: remote still alive.
    fakeNow = 2_000_000 + OUTDATED_MS - 1;
    capturedTick!();
    check(failures, awT.states.has(702), "at OUTDATED_MS-1 remote still alive");

    // Advance to OUTDATED_MS: remote 702 expires with origin="timeout", local stays alive!
    tEvents.length = 0;
    fakeNow = 2_000_000 + OUTDATED_MS;
    capturedTick!();
    check(
      failures,
      !awT.states.has(702) && awT.states.has(701) && tEvents.some((e) => e.origin === "timeout" && e.removed.includes(702)),
      "at OUTDATED_MS remote expires with origin='timeout' while local survives"
    );

    // When local state is null, interval tick does NOT renew local state (clock unchanged)!
    awT.setLocalState(null);
    const nullLocalClock = awT.meta.get(701)!.clock;
    fakeNow += OUTDATED_MS;
    capturedTick!();
    check(failures, awT.meta.get(701)!.clock === nullLocalClock, "interval tick skips keepalive when local state is null");

    // doc.destroy() triggers awT.destroy(): clears local state and interval!
    dtDoc.destroy();
    check(failures, awT.getLocalState() === null && clearedCount === 1, "doc.destroy() destroys Awareness and clears interval");
  } finally {
    Date.now = realDateNow;
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
  }

  return failures.length ? failures.join("; ") : null;
}

export async function checkViewAndDocFileBoundaries(): Promise<string | null> {
  const failures: string[] = [];

  // 1. All MIME entries covered and exact, plus docFile default "room" store, ";" stripping, and exact 0-(len-1)/len Server-Timing.
  for (const [ext, expected] of Object.entries(MIME)) {
    if (mimeOf(`file${ext}`) !== expected) failures.push(`mimeOf(file${ext})`);
  }
  const fHtml = docFile("index.html", enc("abc"));
  check(
    failures,
    fHtml.status === 200 && fHtml.headers["Server-Timing"] === 'file;desc="room bytes 0-2/3 type text/html"',
    "docFile defaults to store='room', strips charset after ';', formats 0-(len-1)/len"
  );
  const fEmpty = docFile("empty.bin", new Uint8Array());
  check(
    failures,
    fEmpty.headers["Server-Timing"] === 'file;desc="room bytes 0-0/0 type application/octet-stream"',
    "docFile handles empty bytes Server-Timing"
  );

  // 2. Deterministic entry sorting regardless of Y.Map insertion order, text-over-asset precedence, non-HTML head ignored!
  const mkDoc = (order: [string, string][]) => {
    const d = new DocSet();
    for (const [p, s] of order) putText(d, p, new Y.Text(s));
    return d;
  };
  const dAB = mkDoc([
    ["a.html", "<head><title>A</title></head>"],
    ["b.html", "<p>B</p>"],
    ["notes.txt", "<head><title>NOT_HTML</title></head>"],
  ]);
  assetsById(dAB).set(idAt(dAB, "a.html")!, "shadowed-asset-digest");
  putAsset(dAB, "z.png", "z-digest");
  const dBA = mkDoc([
    ["b.html", "<p>B</p>"],
    ["notes.txt", "<head><title>NOT_HTML</title></head>"],
    ["a.html", "<head><title>A</title></head>"],
  ]);
  putAsset(dBA, "z.png", "z-digest");

  const vAB = new DocumentView({
    storage: new MemoryStorage(),
    isOpen: () => true,
    closing: async () => {},
    doc: () => Effect.succeed(held(dAB)),
    info: async () => ({ index: "a.html" }),
    tell: () => {},
    log: () => {},
  });
  const vBA = new DocumentView({
    storage: new MemoryStorage(),
    isOpen: () => true,
    closing: async () => {},
    doc: () => Effect.succeed(held(dBA)),
    info: async () => ({ index: "a.html" }),
    tell: () => {},
    log: () => {},
  });
  const ansAB = await Effect.runPromise(vAB.answer({ index: "a.html" }, "viewer", null, ""));
  const ansBA = await Effect.runPromise(vBA.answer({ index: "a.html" }, "viewer", null, ""));
  const greetAB = await vAB.currentGreet();
  check(
    failures,
    ansAB.ver === ansBA.ver && greetAB?.digests?.["a.html"] !== "shadowed-asset-digest" && greetAB?.digests?.["z.png"] === "z-digest",
    "DocumentView sorts entries deterministically and prefers text over same-path asset"
  );
  // Non-HTML file with <head><title> must NOT get a head; plain HTML without head must NOT have own "head" key!
  const ansTxt = await Effect.runPromise(vAB.answer({ index: "notes.txt" }, "viewer", null, ""));
  const ansPlain = await Effect.runPromise(vAB.answer({ index: "a.html" }, "viewer", null, "b"));
  const ansMissingIdx = await Effect.runPromise(vAB.answer({ index: "missing.html" }, "viewer", null, ""));
  check(
    failures,
    !("head" in ansTxt) &&
      !("head" in ansPlain) &&
      ansPlain.file === "b.html" &&
      ansPlain.canonical === "b" &&
      ansMissingIdx.file === null &&
      ansMissingIdx.canonical === null,
    "answerFrom skips non-HTML heads, omits empty head key, resolves canonical page, handles missing index"
  );

  // 3. Caching, kept flag, storage.delete(VIEW) failure retry, forget(), isOpen vs disk, NoSuchDocument, stamp() null ver.
  const baseSt = new MemoryStorage();
  let delCount = 0;
  let putCount = 0;
  let failNextDel = false;
  const spySt: MemoryStorage = Object.assign(Object.create(Object.getPrototypeOf(baseSt)), baseSt, {
    get: (k: string) => baseSt.get(k),
    put: async (k: string, v: unknown) => {
      if (k === "view-readers") putCount++;
      return baseSt.put(k, v);
    },
    delete: async (k: string) => {
      if (k === "view-readers") {
        delCount++;
        if (failNextDel) {
          failNextDel = false;
          throw new Error("del fail");
        }
      }
      return baseSt.delete(k);
    },
    list: (opts?: { prefix?: string }) => baseSt.list(opts),
  });
  let isOpen = false;
  let docCalls = 0;
  let docNull = false;
  let infoNull = false;
  const vLogs: string[] = [];
  const told: { ver: string; paths?: string[]; digests?: Record<string, string | null> }[] = [];
  let quietCount = 0;
  const realDateNow = Date.now;
  let fakeNow = 1_000_000;
  Date.now = () => fakeNow;
  try {
    const view = new DocumentView({
      storage: spySt,
      isOpen: () => isOpen,
      closing: async () => {},
      doc: () =>
        Effect.sync(() => {
          docCalls++;
          return held(docNull ? null : dAB);
        }),
      changedAfterQuiet: () => quietCount++,
      info: async () => (infoNull ? null : { index: "a.html" }),
      tell: (ver, paths, digests) => told.push({ ver, paths, digests }),
      tellEveryMs: 1,
      log: (l) => vLogs.push(l),
    });

    // Fresh view has kept=true -> first changed() deletes VIEW once; second changed() does NOT delete again!
    view.changed(["a.html"]);
    await new Promise((r) => setTimeout(r, 0));
    check(failures, delCount === 1 && quietCount === 1, "first changed() deletes VIEW and fires changedAfterQuiet");
    // QUIET_MS exact boundary: at +60_000ms -> quiet=false and changedAfterQuiet does NOT fire; at +60_001ms -> fires!
    fakeNow = 1_060_000;
    const ansNotQuiet = await Effect.runPromise(view.answer({ index: "a.html" }, "viewer", null, ""));
    view.changed(["a.html"]);
    check(
      failures,
      ansNotQuiet.quiet === false && quietCount === 1 && delCount === 2,
      "at exact QUIET_MS (60000ms) quiet=false, no changedAfterQuiet, and now() reset kept=true"
    );
    // Second consecutive changed() without now() -> kept=false -> NO extra delete!
    view.changed(["a.html"]);
    check(failures, delCount === 2, "second changed() while kept=false skips redundant storage.delete");
    // forget() resets kept=true -> next changed() deletes again! Fail that delete with infoNull=true (so news() doesn't call now())
    // -> catch logs & resets kept=true -> next changed() retries storage.delete!
    infoNull = true;
    view.forget();
    failNextDel = true;
    view.changed(["a.html"]);
    await new Promise((r) => setTimeout(r, 0));
    check(
      failures,
      delCount === 3 && vLogs.some((l) => l.includes("couldn't forget the view")),
      "forget() resets kept=true and failed delete logs and re-arms kept"
    );
    fakeNow = 1_120_001;
    view.changed(["a.html"]);
    infoNull = false;
    const ansQuiet = await Effect.runPromise(view.answer({ index: "a.html" }, "viewer", null, ""));
    check(
      failures,
      delCount === 4 && quietCount === 2 && ansQuiet.quiet === false,
      "retried delete after error & quiet boundary at 60001ms"
    );
    fakeNow = 1_180_002;
    const ansNowQuiet = await Effect.runPromise(view.answer({ index: "a.html" }, "viewer", null, ""));
    check(failures, ansNowQuiet.quiet === true, "answer.quiet=true when > QUIET_MS elapsed");

    // Cache hit (latest) while room is OPEN: second answer does not call doc() again!
    isOpen = true;
    docCalls = 0;
    await Effect.runPromise(view.answer({ index: "a.html" }, "viewer", null, ""));
    check(failures, docCalls === 0, "latest cache skips doc() on repeat answer while open");
    isOpen = false;

    // Cold storage VIEW hit sets kept=true (so subsequent changed() deletes VIEW); open room bypasses stale VIEW; disk skips put(VIEW).
    const coldView = new DocumentView({
      storage: spySt,
      isOpen: () => false,
      closing: async () => {},
      doc: () => Effect.succeed(null),
      info: async () => ({ index: "a.html" }),
      tell: () => {},
      log: () => {},
    });
    const prevDels = delCount;
    await Effect.runPromise(coldView.answer({ index: "a.html" }, "viewer", null, ""));
    coldView.changed(["a.html"]);
    check(failures, delCount === prevDels + 1, "cold VIEW hit sets kept=true so changed() deletes VIEW");

    // Open room with stale VIEW in storage MUST read live doc(), not storage VIEW!
    await spySt.put("view-readers", { ver: "lstale", index: "a.html", paths: ["a.html"], heads: {}, digests: { "a.html": "old" } });
    isOpen = true;
    view.forget();
    const liveAns = await Effect.runPromise(view.answer({ index: "a.html" }, "viewer", null, ""));
    check(failures, liveAns.ver !== "lstale", "open room ignores stored VIEW cache");
    isOpen = false;
    view.forget();
    const prevPuts = putCount;
    const diskAns = await Effect.runPromise(view.answer({ index: "a.html", disk: true }, "viewer", null, ""));
    check(failures, diskAns.ver !== "lstale" && putCount === prevPuts, "disk=true bypasses stored VIEW and skips storage.put");

    // docNull -> answer fails with NoSuchDocument; stamp returns original response without x-erga-ver; infoNull -> news() returns quietly!
    docNull = true;
    isOpen = true;
    view.forget();
    const noDocExit = await Effect.runPromise(Effect.result(view.answer({ index: "a.html", disk: true }, "viewer", null, "")));
    const unstamped = await view.stamp(
      new Request("https://example.com/doc/a.html", { headers: { "x-erga-ver": "l1" } }),
      new Response("ok", { status: 200 })
    );
    check(
      failures,
      noDocExit._tag === "Failure" &&
        noDocExit.failure instanceof NoSuchDocument &&
        noDocExit.failure.message === "There's no such document." &&
        unstamped.headers.get("x-erga-ver") === null,
      "missing doc fails NoSuchDocument and stamp leaves response unstamped"
    );
    docNull = false;

    infoNull = true;
    const toldBeforeNull = told.length;
    view.changed(["a.html"]);
    await new Promise((r) => setTimeout(r, 0));
    check(failures, told.length === toldBeforeNull, "news() with null state skips tell");
    infoNull = false;
  } finally {
    Date.now = realDateNow;
  }

  // 4. news() changeSeq guard (edit arriving while currentState() is awaited), lastToldVer empty-paths dedup,
  //    exact touched=100 vs 101 and DIGESTS_MAX=200 vs 201 boundaries — zero fixed pauses!
  const tick = () => new Promise<void>((r) => setTimeout(r, 0));
  let releaseInfo: (() => void) | null = null;
  let pauseOnce = false;
  const seqTold: { ver: string; paths?: string[]; digests?: Record<string, string | null> }[] = [];
  const docSeq = new DocSet();
  putText(docSeq, "first.html", new Y.Text("<p>1</p>"));
  putText(docSeq, "second.html", new Y.Text("<p>2</p>"));
  const realSetTimeout = globalThis.setTimeout;
  const queuedTimers: (() => void)[] = [];
  let seqNow = 3_000_000;
  Date.now = () => seqNow;
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    if (ms && ms >= 50) {
      queuedTimers.push(fn);
      return 9001 as unknown as ReturnType<typeof setTimeout>;
    }
    return realSetTimeout(fn, ms);
  }) as typeof setTimeout;
  try {
    const vSeq = new DocumentView({
      storage: new MemoryStorage(),
      isOpen: () => true,
      closing: async () => {},
      doc: () => Effect.succeed(held(docSeq)),
      info: async () => {
        if (pauseOnce) {
          pauseOnce = false;
          await new Promise<void>((r) => {
            releaseInfo = r;
          });
        }
        return { index: "first.html" };
      },
      tell: (ver, paths, digests) => seqTold.push({ ver, paths, digests }),
      tellEveryMs: 100,
      log: () => {},
    });
    pauseOnce = true;
    vSeq.changed(["first.html"]);
    await tick();
    // Concurrent changed() lands while info() is suspended -> schedules trailing timer, bumps changeSeq != before.
    textAt(docSeq, "second.html")!.insert(3, "!");
    vSeq.changed(["second.html"]);
    // First news() finishes: changeSeq != before so touched must NOT be cleared!
    releaseInfo!();
    await tick();
    // Now fire the trailing timer: must still see "second.html" in touched (and clear touched now that changeSeq == before).
    seqNow += 100;
    const trailing = queuedTimers.shift();
    if (trailing) trailing();
    await tick();
    check(
      failures,
      seqTold.length === 2 && seqTold[1]!.paths?.includes("second.html") === true,
      "news() keeps touched paths added during awaited currentState()"
    );
    // Same ver with paths=[] skips tell; new ver with paths=[] still tells!
    seqNow += 100;
    const beforeDupTell = seqTold.length;
    vSeq.changed([]);
    await tick();
    check(failures, seqTold.length === beforeDupTell, "news() skips duplicate ver when paths is empty");
    seqNow += 100;
    textAt(docSeq, "first.html")!.insert(3, "Z");
    vSeq.changed([]);
    await tick();
    check(failures, seqTold.length === beforeDupTell + 1, "news() still tells when ver changed even if paths is empty");
  } finally {
    Date.now = realDateNow;
    globalThis.setTimeout = realSetTimeout;
  }

  // Exact boundaries: touched=100 keeps paths, touched=101 omits paths; DIGESTS_MAX=200 keeps digests, 201 omits digests!
  const doc200 = new DocSet();
  for (let i = 0; i < 200; i++) putText(doc200, `f${i}.txt`, new Y.Text("x"));
  const told200: { paths?: string[]; digests?: Record<string, string | null> }[] = [];
  const v200 = new DocumentView({
    storage: new MemoryStorage(),
    isOpen: () => true,
    closing: async () => {},
    doc: () => Effect.succeed(held(doc200)),
    info: async () => ({ index: "f0.txt" }),
    tell: (_ver, paths, digests) => told200.push({ paths, digests }),
    tellEveryMs: 0,
    log: () => {},
  });
  const greet200 = await v200.currentGreet();
  v200.changed(Array.from({ length: 100 }, (_, i) => `f${i}.txt`));
  await tick();
  const at100 = told200[0];
  v200.changed(Array.from({ length: 101 }, (_, i) => `f${i}.txt`));
  await tick();
  const at101 = told200[1];
  check(
    failures,
    greet200?.digests !== undefined && at100?.paths?.length === 100 && at101?.paths === undefined && at101?.digests !== undefined,
    "exact boundaries: DIGESTS_MAX=200 keeps digests, touched=100 keeps paths, touched=101 omits paths"
  );

  putText(doc200, "f200.txt", new Y.Text("x")); // now 201 files (> DIGESTS_MAX)
  const told201: { paths?: string[]; digests?: Record<string, string | null> }[] = [];
  const v201 = new DocumentView({
    storage: new MemoryStorage(),
    isOpen: () => true,
    closing: async () => {},
    doc: () => Effect.succeed(held(doc200)),
    info: async () => ({ index: "f0.txt" }),
    tell: (_ver, paths, digests) => told201.push({ paths, digests }),
    tellEveryMs: 0,
    log: () => {},
  });
  v201.changed(Array.from({ length: 101 }, (_, i) => `f${i}.txt`));
  v201.changed(["extra-after-overflow.txt"]); // touched is already null -> must not throw!
  await tick();
  check(
    failures,
    told201[0]?.paths === undefined && told201[0]?.digests === undefined,
    "overflow >100 paths with >200 files omits both paths and digests"
  );

  return failures.length ? failures.join("; ") : null;
}
