// `erga-bridge connect --agent codex-app-server`, with no driver given to the daemon: it runs the `codex` of CODEX_BIN
// as `codex app-server` (bridge/drivers/codex-app.ts), opens a thread on it, and its hello to Erga says it can steer.
// The Codex here is a scripted executable in a temp folder that answers the app server's start and records its argv.

import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, type watch } from "node:fs";
import { join } from "node:path";
import { saveToken } from "../../../bridge/core/auth.ts";
import { ErgaDaemon } from "../../../bridge/core/daemon.ts";
import { until } from "../../helpers/until.ts";

const noopWatch = (() => ({ close() {} })) as unknown as typeof watch;

test("--agent codex-app-server runs CODEX_BIN app-server, opens its thread, and says hello with steer", async () => {
  const fromBridge: Record<string, unknown>[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, srv) {
      if (new URL(req.url).pathname == "/api/agent/bridge" && srv.upgrade(req)) return undefined;
      return new Response("not found", { status: 404 });
    },
    websocket: {
      message(_ws, data) {
        if (typeof data == "string" && data.startsWith("{")) fromBridge.push(JSON.parse(data) as Record<string, unknown>);
      },
    },
  });

  const root = mkdtempSync("/tmp/erga-codex-app-daemon-");
  const home = join(root, "home");
  const record = join(root, "codex.log");
  const codex = join(root, "codex");
  writeFileSync(
    codex,
    `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const record = (entry) => appendFileSync(${JSON.stringify(record)}, JSON.stringify(entry) + "\\n");
record({ argv: process.argv.slice(2) });
const out = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  record({ method: msg.method });
  if (msg.id === undefined) return;
  if (msg.method == "initialize") out({ id: msg.id, result: { userAgent: "codex-test" } });
  else if (msg.method == "thread/start") out({ id: msg.id, result: { thread: { id: "th-app" } } });
  else out({ id: msg.id, result: {} });
});
`
  );
  chmodSync(codex, 0o755);

  const prev = { home: process.env.ERGA_HOME, token: process.env.ERGA_TOKEN, codex: process.env.CODEX_BIN };
  process.env.ERGA_HOME = home;
  process.env.CODEX_BIN = codex;
  delete process.env.ERGA_TOKEN;
  const origin = `http://127.0.0.1:${server.port}`;
  saveToken({ origin, clientName: "Erga Bridge", clientId: "c1", accessToken: "tok", expiresAt: Date.now() + 60_000 });

  // No driverFactory: the daemon's own routing picks the Codex app server driver.
  const daemon = new ErgaDaemon({ home, defaultOrigin: origin, watch: noopWatch, pollEveryMs: 40, log: () => {} });
  try {
    await daemon.start();
    const res = await daemon.connectAgent({ origin, agent: "codex-app-server" });
    if (!res.ok) throw new Error(`connect failed: ${JSON.stringify(res)}`);
    await until(() => fromBridge.some((m) => m.type == "hello"), 5_000);

    expect(fromBridge.find((m) => m.type == "hello")).toMatchObject({
      id: res.id,
      agent: "codex-app-server",
      label: "Codex",
      sessionId: "th-app",
      steer: true,
    });
    const lines = readFileSync(record, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { argv?: string[]; method?: string });
    expect(lines[0]).toEqual({ argv: ["app-server"] });
    expect(lines.slice(1).map((l) => l.method)).toEqual(["initialize", "initialized", "thread/start"]);
    await daemon.disconnectAgent(res.id);
  } finally {
    await daemon.stop().catch(() => {});
    server.stop(true);
    for (const [key, value] of [
      ["ERGA_HOME", prev.home],
      ["ERGA_TOKEN", prev.token],
      ["CODEX_BIN", prev.codex],
    ] as const)
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);
