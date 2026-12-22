// A bridge older than its server (2026-12-16: the server's start became a doc per text, and every bridge of before it
// was refused and synced nothing until someone ran `erga-bridge update`): the server's start answer is of a version it
// doesn't read (contracts/room/socket.ts, OtherVersion), so it checks for a newer bridge at once, and the update
// restarts it, as no agent's turn is on (bridge/core/updater.ts, updateStep).

import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ErgaDaemon } from "../../../bridge/core/daemon.ts";
import { sha256Hex, writePinnedOrigin } from "../../../bridge/core/updater.ts";
import { Encoder } from "../../../contracts/room/yjs.ts";
import { bridgeHome, fakeErga, noopWatch } from "../../helpers/erga-doc.ts";
import { until } from "../../helpers/until.ts";

test("a bridge whose server's start is of a newer version checks for a newer bridge, and restarts onto it", async () => {
  const bundle = new TextEncoder().encode("// the bridge v2\n");
  const latest = { version: "v2", sha256: sha256Hex(bundle) };
  // The server of after this bridge: its start answer has a version of its own after the hello.
  const newer = new Encoder();
  newer.writeString(JSON.stringify({ type: "hello", epoch: "ep-2" }));
  newer.writeBytes(new TextEncoder().encode("after-docs"));
  const erga = fakeErga({}, (path) => {
    if (path == "/d/big/api/doc") return Response.json({ docName: { id: "big", owner: "ada", slug: "big", title: "Big" } });
    if (path == "/d/big/api/start") return new Response(newer.toBytes());
    if (path == "/bridge/latest.json") return Response.json(latest);
    if (path == "/bridge/bridge.js") return new Response(bundle);
  });
  const { origin } = erga;
  const { home, close } = bridgeHome(origin);
  writePinnedOrigin(origin, home);
  mkdirSync(join(home, "state"), { recursive: true });
  writeFileSync(join(home, "state", "bindings.json"), JSON.stringify({ mounts: [{ origin, docId: "big" }], connections: [] }));
  const restarts: string[] = [];
  const daemon = new ErgaDaemon({
    version: "v1",
    home,
    defaultOrigin: origin,
    watch: noopWatch,
    mountRetryMs: [60_000],
    onRestart: (v) => restarts.push(v),
  });
  try {
    await daemon.start();
    await until(() => restarts.length > 0, 5_000);
    expect(restarts).toEqual(["v2"]);
  } finally {
    await daemon.stop().catch(() => {});
    close();
    erga.stop();
  }
});
