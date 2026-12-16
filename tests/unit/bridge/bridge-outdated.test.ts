// A bridge older than its server (2026-12-16: the server's start became a doc per text, and every bridge of before it
// was refused and synced nothing until someone ran `erga-bridge update`): the server's start answer is of a version it
// doesn't read (contracts/room/socket.ts, OtherVersion), so it checks for a newer bridge at once, and the update
// restarts it, as no agent's turn is on (bridge/core/updater.ts, updateStep).

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, type watch } from "node:fs";
import { join } from "node:path";
import { saveToken } from "../../../bridge/core/auth.ts";
import { ErgaDaemon } from "../../../bridge/core/daemon.ts";
import { sha256Hex, writePinnedOrigin } from "../../../bridge/core/updater.ts";
import { Encoder } from "../../../contracts/room/yjs.ts";
import { until } from "../../helpers/until.ts";

const noopWatch = (() => ({ close() {} })) as unknown as typeof watch;

test("a bridge whose server's start is of a newer version checks for a newer bridge, and restarts onto it", async () => {
  const bundle = new TextEncoder().encode("// the bridge v2\n");
  const latest = { version: "v2", sha256: sha256Hex(bundle) };
  // The server of after this bridge: its start answer has a version of its own after the hello.
  const newer = new Encoder();
  newer.writeString(JSON.stringify({ type: "hello", epoch: "ep-2" }));
  newer.writeBytes(new TextEncoder().encode("after-docs"));
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const p = new URL(req.url).pathname;
      if (p == "/d/big/api/doc") return Response.json({ docName: { id: "big", owner: "ada", slug: "big", title: "Big" } });
      if (p == "/d/big/api/start") return new Response(newer.toBytes());
      if (p == "/bridge/latest.json") return Response.json(latest);
      if (p == "/bridge/bridge.js") return new Response(bundle);
      return new Response("not found", { status: 404 });
    },
  });
  const root = mkdtempSync("/tmp/erga-outdated-");
  const home = join(root, "home");
  const prev = { home: process.env.ERGA_HOME, token: process.env.ERGA_TOKEN };
  process.env.ERGA_HOME = home;
  delete process.env.ERGA_TOKEN;
  const origin = `http://127.0.0.1:${server.port}`;
  saveToken({ origin, clientName: "Erga Bridge", clientId: "c1", accessToken: "tok", expiresAt: Date.now() + 86_400_000 });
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
    server.stop(true);
    if (prev.home === undefined) delete process.env.ERGA_HOME;
    else process.env.ERGA_HOME = prev.home;
    if (prev.token !== undefined) process.env.ERGA_TOKEN = prev.token;
    rmSync(root, { recursive: true, force: true });
  }
});
