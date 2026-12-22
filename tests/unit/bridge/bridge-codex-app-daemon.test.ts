// `erga-bridge connect --agent codex-app-server`, with no driver given to the daemon: it runs the `codex` of CODEX_BIN
// as `codex app-server` (bridge/drivers/codex-app.ts), opens a thread on it, and its hello to Erga says it can steer.
// The Codex here is a scripted executable in a temp folder that answers the app server's start and records its argv.

import { expect, test } from "bun:test";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ErgaDaemon } from "../../../bridge/core/daemon.ts";
import { bridgeHome, fakeErga, noopWatch } from "../../helpers/erga-doc.ts";
import { until } from "../../helpers/until.ts";

test("--agent codex-app-server runs CODEX_BIN app-server, opens its thread, and says hello with steer", async () => {
  const erga = fakeErga({});
  const { origin, fromBridge } = erga;
  const { root, home, close } = bridgeHome(origin);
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

  const prevCodex = process.env.CODEX_BIN;
  process.env.CODEX_BIN = codex;

  // No driverFactory: the daemon's own routing picks the Codex app server driver.
  const daemon = new ErgaDaemon({ home, defaultOrigin: origin, watch: noopWatch, pollEveryMs: 40, log: () => {} });
  try {
    await daemon.start();
    const res = await daemon.agents.connect({ origin, agent: "codex-app-server" });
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
    await daemon.agents.disconnect(res.id);
  } finally {
    await daemon.stop().catch(() => {});
    if (prevCodex === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = prevCodex;
    close();
    erga.stop();
  }
}, 20_000);
