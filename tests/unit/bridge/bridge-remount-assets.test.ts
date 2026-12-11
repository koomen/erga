// A remount (each start of the bridge, each self-update) asks Erga for none of the document's files that aren't text
// when the folder holds them as they were: their hash in the document is a blob's sha-256, not the bridge's own digest
// of the bytes, so the bridge keeps which document hash its file came from. Before, it fetched each of them again, one
// by one: a document with 550 images and fonts took 86 s on disk at a restart (Pete's bridge.log, 2026-12-11).

import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Y from "yjs";
import { YjsDiskSync } from "../../../bridge/core/yjs-sync.ts";
import { encodeStart } from "../../../contracts/room/socket.ts";
import { Decoder, Encoder, readSyncMessage, writeSyncStep1 } from "../../../contracts/room/yjs.ts";
import { assets, files, roomInfo } from "../../../document/model/content.ts";

const IMAGES = 550;
/** What one file's answer takes from erga.dev, about: the server's answer time at the remount (not a pause of the test's). */
const ANSWER_MS = 20;

test("a remount fetches none of the files that aren't text when the folder holds them, and its disk phase takes under 2 s", async () => {
  const doc = new Y.Doc();
  const blobs = new Map<string, Uint8Array>();
  doc.transact(() => {
    roomInfo(doc).set("epoch", "ep-1");
    for (let i = 0; i < 50; i++) {
      const t = new Y.Text();
      t.insert(0, `<h1>Page ${i}</h1>`);
      files(doc).set(`p${i}.html`, t);
    }
    for (let i = 0; i < IMAGES; i++) {
      const bytes = new Uint8Array(2_000).fill(i % 251);
      bytes[0] = i >> 8;
      bytes[1] = i & 255;
      blobs.set(`img/${i}.png`, bytes);
      // (As Erga's blob store names it: the bytes' sha-256.)
      assets(doc).set(`img/${i}.png`, createHash("sha256").update(bytes).digest("hex"));
    }
  });
  let fetched = 0;
  let far = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req, srv) {
      const p = decodeURIComponent(new URL(req.url).pathname);
      if (p == "/d/big/api/start")
        return new Response(new Uint8Array(encodeStart({ type: "hello", epoch: "ep-1" }, Y.encodeStateAsUpdate(doc))));
      if (p == "/d/big/api/room" && srv.upgrade(req)) return undefined;
      const blob = p.startsWith("/d/big/doc/") ? blobs.get(p.slice("/d/big/doc/".length)) : undefined;
      if (!blob) return new Response("not found", { status: 404 });
      fetched++;
      if (far) await Bun.sleep(ANSWER_MS);
      return new Response(new Uint8Array(blob));
    },
    websocket: {
      open(ws) {
        const e = new Encoder();
        e.writeUint(0);
        writeSyncStep1(e, doc);
        ws.send(e.toBytes());
      },
      message(ws, data) {
        if (typeof data == "string") return;
        const d = new Decoder(new Uint8Array(data));
        if (d.readUint() != 0) return;
        const r = new Encoder();
        r.writeUint(0);
        readSyncMessage(d, r, doc, ws);
        if (r.length > 1) ws.send(r.toBytes());
      },
    },
  });
  const root = mkdtempSync(join(tmpdir(), "erga-remount-assets-"));
  const mount = () =>
    new YjsDiskSync({
      origin: `http://127.0.0.1:${server.port}`,
      docId: "big",
      dir: join(root, "dir"),
      base: join(root, "base"),
      token: async () => "tok",
      watch: (() => ({ close() {} })) as never,
    });
  try {
    const first = mount();
    await first.start();
    await first.stop();
    expect(fetched).toBe(IMAGES);
    fetched = 0;
    far = true;
    const again = mount();
    await again.start();
    await again.stop();
    expect({ fetched, inBudget: again.took.diskMs < 2_000 }).toEqual({ fetched: 0, inBudget: true });
  } finally {
    server.stop(true);
    doc.destroy();
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
