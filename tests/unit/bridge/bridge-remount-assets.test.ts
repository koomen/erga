// The files of a document that aren't text, at a remount (each start of the bridge, each self-update). In the
// document their hash is a blob's sha-256, never the bridge's own digest of the bytes, so the bridge keeps which
// document hash each file came from (assets-doc.json).
// - It fetches none of them when the folder holds them as they came. Before, it fetched each again, one by one: a
//   document with 550 images and fonts took 86 s on disk at a restart (Pete's bridge.log, 2026-12-11).
// - One that the folder changed while the bridge was off goes to the document when the document's is as it was. Before,
//   it was always kept aside (<name>.offline-…), and never uploaded: the document's hash never equalled the digest.

import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Y from "yjs";
import { YjsDiskSync } from "../../../bridge/core/yjs-sync.ts";
import { encodeStart } from "../../../contracts/room/socket.ts";
import { Decoder, Encoder, readSyncMessage, writeSyncStep1, writeUpdate } from "../../../contracts/room/yjs.ts";
import { until } from "../../helpers/until.ts";
import { DocSet, roomInfo, assetAt, dropFile, putAsset, putText, textAt } from "../../../document/model/content.ts";

/** What one file's answer takes from erga.dev, about: the server's answer time at the remount (not a pause of the test's). */
const ANSWER_MS = 20;

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const image = (i: number) => {
  const bytes = new Uint8Array(2_000).fill(i % 251);
  bytes[0] = i >> 8;
  bytes[1] = i & 255;
  return bytes;
};

/** A fake Erga with the document "big": 50 pages and `images` images, kept as blobs (named by their sha-256). */
interface Erga {
  /** A sync of the folder; `log` hears its lines. */
  mount: (log?: (line: string) => void) => YjsDiskSync;
  dir: string;
  base: string;
  doc: DocSet;
  blobs: Map<string, Uint8Array>;
  asked: { fetched: number; put: number; far: boolean; held?: { rel: string; until: Promise<void> } };
  /** The document puts `bytes` at `rel`, as a blob (null: drops it). */
  put: (rel: string, bytes: Uint8Array | null) => void;
}

async function withErga(images: number, run: (t: Erga) => Promise<void>) {
  const doc = new DocSet();
  const blobs = new Map<string, Uint8Array>();
  doc.transact(() => {
    roomInfo(doc).set("epoch", "ep-1");
    for (let i = 0; i < 50; i++) {
      const t = new Y.Text();
      t.insert(0, `<h1>Page ${i}</h1>`);
      putText(doc, `p${i}.html`, t);
    }
    for (let i = 0; i < images; i++) {
      blobs.set(`img/${i}.png`, image(i));
      putAsset(doc, `img/${i}.png`, sha256(image(i)));
    }
  });
  const asked: Erga["asked"] = { fetched: 0, put: 0, far: false };
  const sockets = new Set<Bun.ServerWebSocket<unknown>>();
  doc.tree.on("update", (u: Uint8Array, origin: unknown) => {
    const e = new Encoder();
    e.writeUint(0);
    writeUpdate(e, u);
    for (const ws of sockets) if (ws !== origin) ws.send(e.toBytes());
  });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req, srv) {
      const p = decodeURIComponent(new URL(req.url).pathname);
      if (p == "/d/big/api/start")
        return new Response(new Uint8Array(encodeStart({ type: "hello", epoch: "ep-1" }, ["", Y.encodeStateAsUpdate(doc.tree)])));
      if (p == "/d/big/api/room" && srv.upgrade(req)) return undefined;
      if (req.method == "PUT" && p.startsWith("/d/big/api/files/")) {
        const rel = p.slice("/d/big/api/files/".length);
        const bytes = new Uint8Array(await req.arrayBuffer());
        asked.put++;
        blobs.set(rel, bytes);
        putAsset(doc, rel, sha256(bytes));
        return Response.json({ ok: true, path: rel, kind: "file", hash: sha256(bytes) });
      }
      const blob = p.startsWith("/d/big/doc/") ? blobs.get(p.slice("/d/big/doc/".length)) : undefined;
      if (!blob) return new Response("not found", { status: 404 });
      asked.fetched++;
      if (asked.far) await Bun.sleep(ANSWER_MS);
      if (asked.held?.rel == p.slice("/d/big/doc/".length)) await asked.held.until;
      return new Response(new Uint8Array(blob));
    },
    websocket: {
      open(ws) {
        sockets.add(ws);
        const e = new Encoder();
        e.writeUint(0);
        writeSyncStep1(e, doc.tree);
        ws.send(e.toBytes());
      },
      message(ws, data) {
        if (typeof data == "string") return;
        const d = new Decoder(new Uint8Array(data));
        if (d.readUint() != 0) return;
        const r = new Encoder();
        r.writeUint(0);
        readSyncMessage(d, r, doc.tree, ws);
        if (r.length > 1) ws.send(r.toBytes());
      },
      close(ws) {
        sockets.delete(ws);
      },
    },
  });
  const root = mkdtempSync(join(tmpdir(), "erga-remount-assets-"));
  const dir = join(root, "dir");
  const mount = (log?: (line: string) => void) =>
    new YjsDiskSync({
      log,
      origin: `http://127.0.0.1:${server.port}`,
      docId: "big",
      dir,
      base: join(root, "base"),
      token: async () => "tok",
      watch: (() => ({ close() {} })) as never,
    });
  try {
    const put = (rel: string, bytes: Uint8Array | null) => {
      if (bytes) blobs.set(rel, bytes);
      else blobs.delete(rel);
      doc.transact(() => (bytes ? putAsset(doc, rel, sha256(bytes)) : dropFile(doc, rel)));
    };
    await run({ mount, dir, base: join(root, "base"), doc, blobs, asked, put });
  } finally {
    server.stop(true);
    doc.destroy();
    rmSync(root, { recursive: true, force: true });
  }
}

test("a remount fetches none of the files that aren't text when the folder holds them, and its disk phase takes under 2 s", async () => {
  await withErga(550, async ({ mount, asked }) => {
    const first = mount();
    await first.start();
    await first.stop();
    expect(asked.fetched).toBe(550);
    asked.fetched = 0;
    asked.far = true;
    const again = mount();
    await again.start();
    await again.stop();
    expect({ fetched: asked.fetched, inBudget: again.took.diskMs < 2_000 }).toEqual({ fetched: 0, inBudget: true });
  });
}, 60_000);

test("an image that the folder changed while the bridge was off goes to the document; one that both changed is kept aside", async () => {
  await withErga(3, async ({ mount, dir, doc, blobs, asked }) => {
    const first = mount();
    await first.start();
    await first.stop();
    const changed = image(99);
    writeFileSync(join(dir, "img", "1.png"), changed);
    // img/2.png changed in the folder and in the document: no merge is right, so the folder's stays beside it.
    writeFileSync(join(dir, "img", "2.png"), image(98));
    blobs.set("img/2.png", image(97));
    putAsset(doc, "img/2.png", sha256(image(97)));
    const again = mount();
    await again.start();
    await again.stop();
    expect({
      put: asked.put,
      inDoc: assetAt(doc, "img/1.png") == sha256(changed),
      stored: blobs.get("img/1.png")?.[1],
      folder: readdirSync(join(dir, "img"))
        .map((f) => f.replace(/offline-.*/, "offline"))
        .sort(),
      merged: again.merged,
    }).toEqual({
      put: 1,
      inDoc: true,
      stored: 99,
      folder: ["0.png", "1.png", "2.png", "2.png.offline"],
      merged: ["img/1.png"],
    });
    // Changed again while the bridge is off: it goes again, as the document's is still the one it sent.
    writeFileSync(join(dir, "img", "1.png"), image(96));
    const third = mount();
    await third.start();
    await third.stop();
    expect({ put: asked.put, stored: blobs.get("img/1.png")?.[1] }).toEqual({ put: 2, stored: 96 });
  });
}, 20_000);

/** Mounts, and stops: a start of the bridge and its end. */
const restart = async (mount: () => YjsDiskSync) => {
  const s = mount();
  await s.start();
  await s.stop();
  return s;
};

test("an image that the document changed while the bridge was off comes to the folder at the remount, and a folder change after it goes to the document", async () => {
  await withErga(3, async ({ mount, dir, doc, put, asked }) => {
    await restart(mount);
    put("img/1.png", image(90));
    await restart(mount);
    expect(readFileSync(join(dir, "img", "1.png"))[1]).toBe(90);
    // The folder changes it while the bridge is off: the document's is the one the folder holds, so it goes.
    writeFileSync(join(dir, "img", "1.png"), image(91));
    const third = await restart(mount);
    expect({ put: asked.put, inDoc: assetAt(doc, "img/1.png") == sha256(image(91)), kept: third.kept }).toEqual({
      put: 1,
      inDoc: true,
      kept: [],
    });
  });
}, 20_000);

test("a file that the document dropped while the bridge was off leaves the record, so the folder's new file of that name goes to the document", async () => {
  await withErga(3, async ({ mount, dir, doc, put, asked }) => {
    await restart(mount);
    put("img/2.png", null);
    await restart(mount);
    expect(readdirSync(join(dir, "img")).sort()).toEqual(["0.png", "1.png"]);
    writeFileSync(join(dir, "img", "2.png"), image(80));
    const again = await restart(mount);
    expect({ put: asked.put, inDoc: assetAt(doc, "img/2.png") == sha256(image(80)), kept: again.kept }).toEqual({
      put: 1,
      inDoc: true,
      kept: [],
    });
  });
}, 20_000);

test("a broken record of the document's hashes leaves the folder known: a new page made while the bridge was off goes to the document", async () => {
  await withErga(1, async ({ mount, dir, base }) => {
    await restart(mount);
    writeFileSync(join(base, "assets-doc.json"), "{ not json");
    writeFileSync(join(dir, "new.html"), "<p>made offline</p>");
    const again = await restart(mount);
    // (In the bridge's replica of the document: it goes to Erga as the room syncs.)
    expect({ inDoc: textAt(again.doc, "new.html")?.toString(), kept: again.kept }).toEqual({ inDoc: "<p>made offline</p>", kept: [] });
  });
}, 20_000);

test("an image that comes while mounted is in the record: the next start fetches it no more, and a folder change of it while off goes to the document", async () => {
  await withErga(1, async ({ mount, dir, base, doc, put, asked }) => {
    const s = mount();
    await s.start();
    put("img/live.png", image(70));
    // (Its record, which comes after the file: what the next start goes by.)
    await until(
      () => (existsSync(join(base, "assets-doc.json")) ? readFileSync(join(base, "assets-doc.json"), "utf8") : "").includes("img/live.png"),
      3_000
    );
    await s.stop();
    writeFileSync(join(dir, "img", "live.png"), image(71));
    asked.fetched = 0;
    const again = await restart(mount);
    expect({
      fetched: asked.fetched,
      put: asked.put,
      inDoc: assetAt(doc, "img/live.png") == sha256(image(71)),
      kept: again.kept,
    }).toEqual({
      fetched: 0,
      put: 1,
      inDoc: true,
      kept: [],
    });
  });
}, 20_000);

test("each image's record is written as it lands, not after the last one: a stop in between keeps the ones that came", async () => {
  await withErga(1, async ({ mount, base, doc, put, asked }) => {
    const s = mount();
    await s.start();
    let release = () => {};
    asked.held = { rel: "img/b.png", until: new Promise<void>((r) => (release = r)) };
    // (In one change of the document's: one pass of the bridge's brings both.)
    doc.transact(() => {
      put("img/a.png", image(60));
      put("img/b.png", image(61));
    });
    const record = () => (existsSync(join(base, "assets-doc.json")) ? readFileSync(join(base, "assets-doc.json"), "utf8") : "");
    try {
      // img/b.png's answer is held: img/a.png's record is there already.
      await until(() => record().includes("img/a.png"), 3_000);
      expect(record().includes("img/b.png")).toBe(false);
    } finally {
      release();
      await s.stop();
    }
  });
}, 20_000);

test("an image that could not be written to the folder has no record: the next start fetches it, and never sends the folder's old one over the document's", async () => {
  await withErga(2, async ({ mount, dir, doc, put, asked }) => {
    const lines: string[] = [];
    const s = mount((l) => lines.push(l));
    await s.start();
    // The folder takes no new file (a full disk, a folder that refuses writes): the document's new image can't land.
    chmodSync(join(dir, "img"), 0o555);
    try {
      put("img/1.png", image(50));
      await until(() => lines.some((l) => l.includes("sync error: EACCES")), 3_000);
    } finally {
      chmodSync(join(dir, "img"), 0o755);
      await s.stop();
    }
    await restart(mount);
    expect({
      put: asked.put,
      inDoc: assetAt(doc, "img/1.png") == sha256(image(50)),
      folder: readFileSync(join(dir, "img", "1.png"))[1],
    }).toEqual({ put: 0, inDoc: true, folder: 50 });
  });
}, 20_000);
