// A daemon that starts again (a self-update restarts it at each release) brings its agents back before its documents,
// and says as it stops that it restarts for an update:
// the person's agent pane said "Disconnected" until the bridge had restored every saved mount, one by one, and the
// slowest (a document of 1,250 files) took up to 2 min (Pete, 2026-12-11: "the connection gets lost for a minute or
// two every now and then"). Now an attached agent is back while its own document is still loading, the mounts load
// three at a time, and the log says how long each took.

import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AttachIO } from "../../../bridge/attach/driver.ts";
import { ErgaDaemon } from "../../../bridge/core/daemon.ts";
import { BRIDGE_UPDATING } from "../../../contracts/bridge/protocol.ts";
import { bridgeHome, docOf, fakeErga, noopWatch } from "../../helpers/erga-doc.ts";
import { until } from "../../helpers/until.ts";

const DOCS = ["big", "d2", "d3", "d4", "d5", "d6"];

test("a restarted daemon re-attaches its agent before its slow document loads, loads documents three at a time, and closes as updating", async () => {
  const docs = Object.fromEntries(DOCS.map((id) => [id, docOf({ "index.html": `<h1>${id}</h1>` })]));
  // Each document's start waits until the test lets it go: "big" until the end, the others a moment.
  let release = () => {};
  const bigGate = new Promise<void>((r) => (release = r));
  let loading = 0,
    most = 0;
  const erga = fakeErga(docs, async (path) => {
    // ("bad" fails to load: the server answers 504, as when the room's state took too long.)
    if (path == "/d/bad/api/doc") return Response.json({ docName: { id: "bad", owner: "ada", slug: "bad", title: "bad" } });
    if (path == "/d/bad/api/start") return new Response("timed out", { status: 504 });
    if (!path.endsWith("/api/start")) return undefined;
    most = Math.max(most, ++loading);
    await (path == "/d/big/api/start" ? bigGate : Bun.sleep(150));
    loading--;
  });
  const { origin, fromBridge, closed } = erga;
  const { root, home, close } = bridgeHome(origin);

  // What the daemon before saved: six mounts, and a Claude Code session attached on the slow one.
  const attach = { agent: "claude-code", delivery: "hc", sessionId: "cc-1", cwd: root, label: "Claude Code", hcTerminalId: "t1" } as const;
  mkdirSync(join(home, "state"), { recursive: true });
  writeFileSync(
    join(home, "state", "bindings.json"),
    JSON.stringify({
      mounts: [...DOCS, "bad"].map((docId) => ({ origin, docId })),
      connections: [
        {
          id: "attach-cc",
          origin,
          agent: "claude-code",
          label: "Claude Code",
          docId: "big",
          cwd: root,
          sessionId: "cc-1",
          threadId: "th-1",
          attached: true,
          attach,
        },
      ],
    })
  );
  const io: AttachIO = {
    async sendHc() {},
    async sendAntigravity() {},
    async sendCodex() {},
    probeHc: async (t) => ({ address: t, name: "cc", state: "live", exitCode: null, pid: 1 }),
    checkAntigravity: async () => "idle",
    isPidAlive: () => true,
  };
  const daemon = new ErgaDaemon({
    mountRetryMs: [60_000],
    version: "v2",
    home,
    defaultOrigin: origin,
    attachIO: io,
    attachPollMs: 25,
    watch: noopWatch,
    pollEveryMs: 40,
  });
  try {
    const t0 = Date.now();
    const started = daemon.start();
    // The agent is back, bound to its document, while that document still loads.
    await until(() => fromBridge.some((m) => m.type == "bind" && m.doc == "big" && m.attached === true), 3_000);
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(fromBridge.find((m) => m.type == "hello")).toMatchObject({ id: "attach-cc", doc: "big", reconnect: true });
    // The other documents load beside the slow one, never more than three at a time.
    await until(() => daemon.status().mounts.length == DOCS.length - 1 && daemon.status().failing.length == 1, 5_000);
    // bindings.json written again now (another agent connects) names the one still loading and the one that failed: a
    // restart then loses no mount.
    await daemon.agents.connect({
      origin,
      attach: { agent: "codex", delivery: "codex", sessionId: "cx-1", codexHome: root, cwd: root, label: "Codex" },
    });
    const saved = JSON.parse(readFileSync(join(home, "state", "bindings.json"), "utf8")) as {
      mounts: { docId: string }[];
      connections: { id: string }[];
    };
    expect(saved.connections.length).toBe(2);
    expect(saved.mounts.map((m) => m.docId).sort()).toEqual([...DOCS, "bad"].sort());
    release();
    await started;
    expect(daemon.status().mounts.length).toBe(DOCS.length);
    expect(most).toBe(3);
    // The log says how long each mount took, and never the token.
    const log = readFileSync(join(home, "state", "bridge.log"), "utf8");
    const mounts = log
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((e) => e.ev == "mount");
    expect(mounts.map((e) => e.doc).sort()).toEqual([...DOCS].sort());
    expect(mounts.map((e) => [e.ms, e.fetchMs, e.diskMs, e.socketMs, e.bytes].map((n) => typeof n))).toEqual(
      DOCS.map(() => ["number", "number", "number", "number", "number"])
    );
    expect(log).not.toContain('tok"');
    // It stops to restart on a new version: Erga hears that, and the person's panel says "Updating … connection…".
    await daemon.stop({ exiting: true, updating: true });
    await until(() => closed.length == 2, 3_000);
    expect(closed).toEqual([BRIDGE_UPDATING, BRIDGE_UPDATING]);
  } finally {
    release();
    await daemon.stop().catch(() => {});
    close();
    erga.stop();
  }
}, 20_000);
