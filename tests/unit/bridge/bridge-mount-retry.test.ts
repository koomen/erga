// A saved mount that fails to come back after a restart (the room's state took longer than its 15 s timeout, the
// server was down) is tried again with a longer wait each time, and is never given up: it stays in bindings.json, the
// daemon's status lists it, and the agents on its document (only those) say so at its second failure. Before, it was
// logged to nowhere and dropped from bindings.json, and the document's folder stopped syncing without a word
// (2026-12-11). A document that is gone or no longer shared (403, 404, 410) on two tries at least the last wait apart
// (60 s) is forgotten, its agents are told once, and its folder's files stay: one 404, as of a server that starts,
// forgets nothing (the merger, 2026-12-11). An unmount takes a failing mount off too, with or without agents on it.

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, type watch } from "node:fs";
import { join } from "node:path";
import * as Y from "yjs";
import type { AttachIO } from "../../../bridge/attach/driver.ts";
import { saveToken } from "../../../bridge/core/auth.ts";
import { ErgaDaemon } from "../../../bridge/core/daemon.ts";
import { managedDocDir } from "../../../bridge/core/doc-paths.ts";
import { GONE_TEXT, Refused, retryStep } from "../../../bridge/core/mount-retry.ts";
import { encodeStart } from "../../../contracts/room/socket.ts";
import { Decoder, Encoder, readSyncMessage, writeSyncStep1 } from "../../../contracts/room/yjs.ts";
import { files, roomInfo } from "../../../document/model/content.ts";
import { until } from "../../helpers/until.ts";

const noopWatch = (() => ({ close() {} })) as unknown as typeof watch;
const io: AttachIO = {
  async sendHc() {},
  async sendAntigravity() {},
  async sendCodex() {},
  probeHc: async (t) => ({ address: t, name: "cc", state: "live", exitCode: null, pid: 1 }),
  checkAntigravity: async () => "idle",
  isPidAlive: () => true,
};

/**
 * A fake Erga with the document "big", whose start answers `answer()` (a status, or 200 for the document), and a
 * daemon whose saved state has big's mount and an attached agent on big and one on "other".
 */
async function restarted(
  answer: () => number | Promise<number>,
  waits: number[],
  run: (t: ReturnType<typeof harness>) => Promise<void>,
  agents = true
) {
  const t = harness(answer, waits, agents);
  try {
    await run(t);
  } finally {
    await t.daemon.stop().catch(() => {});
    t.dispose();
  }
}

function harness(answer: () => number | Promise<number>, waits: number[], agents: boolean) {
  const doc = new Y.Doc();
  doc.transact(() => {
    roomInfo(doc).set("epoch", "ep-1");
    const t = new Y.Text();
    t.insert(0, "<h1>Big</h1>");
    files(doc).set("index.html", t);
  });
  const asked: number[] = [];
  const fromBridge: Record<string, unknown>[] = [];
  const server = Bun.serve<{ room: boolean }>({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req, srv) {
      const p = new URL(req.url).pathname;
      if (p == "/d/big/api/doc") return Response.json({ docName: { id: "big", owner: "ada", slug: "big", title: "Big" } });
      if (p == "/d/big/api/start") {
        asked.push(Date.now());
        const status = await answer();
        if (status != 200) return new Response("no", { status });
        return new Response(new Uint8Array(encodeStart({ type: "hello", epoch: "ep-1" }, Y.encodeStateAsUpdate(doc))));
      }
      if (p == "/d/big/api/room" || p == "/api/agent/bridge")
        if (srv.upgrade(req, { data: { room: p != "/api/agent/bridge" } })) return undefined;
      return new Response("not found", { status: 404 });
    },
    websocket: {
      open(ws) {
        if (!ws.data.room) return;
        const e = new Encoder();
        e.writeUint(0);
        writeSyncStep1(e, doc);
        ws.send(e.toBytes());
      },
      message(ws, data) {
        if (typeof data == "string") {
          if (!ws.data.room && data.startsWith("{")) fromBridge.push(JSON.parse(data) as Record<string, unknown>);
          return;
        }
        const d = new Decoder(new Uint8Array(data));
        if (!ws.data.room || d.readUint() != 0) return;
        const reply = new Encoder();
        reply.writeUint(0);
        readSyncMessage(d, reply, doc, ws);
        if (reply.length > 1) ws.send(reply.toBytes());
      },
    },
  });
  const root = mkdtempSync("/tmp/erga-mount-retry-");
  const home = join(root, "home");
  const prevHome = process.env.ERGA_HOME;
  const prevToken = process.env.ERGA_TOKEN;
  process.env.ERGA_HOME = home;
  delete process.env.ERGA_TOKEN;
  const origin = `http://127.0.0.1:${server.port}`;
  saveToken({ origin, clientName: "Erga Bridge", clientId: "c1", accessToken: "tok", expiresAt: Date.now() + 60_000 });
  const agent = (id: string, docId: string) => ({
    id,
    origin,
    agent: "claude-code",
    label: "Claude Code",
    docId,
    cwd: root,
    sessionId: id,
    threadId: id,
    attached: true,
    attach: { agent: "claude-code", delivery: "hc", sessionId: id, cwd: root, label: "Claude Code", hcTerminalId: id },
  });
  mkdirSync(join(home, "state"), { recursive: true });
  const bindings = join(home, "state", "bindings.json");
  writeFileSync(
    bindings,
    JSON.stringify({ mounts: [{ origin, docId: "big" }], connections: agents ? [agent("cc-big", "big"), agent("cc-other", "other")] : [] })
  );
  // The folder that the mount had before the restart, with a file of the person's.
  const folder = managedDocDir(home, origin, "ada", "big");
  const daemon = new ErgaDaemon({
    version: "v2",
    home,
    defaultOrigin: origin,
    attachIO: io,
    watch: noopWatch,
    pollEveryMs: 40,
    mountRetryMs: waits,
  });
  return {
    daemon,
    origin,
    asked,
    folder,
    /** The error lines that the agents on `doc` got. */
    errors: (doc: string) =>
      fromBridge
        .filter((m) => m.type == "event" && m.doc == doc && (m.ev as { t: string }).t == "error")
        .map((m) => (m.ev as { text: string }).text),
    bound: () => fromBridge.filter((m) => m.type == "bind").length,
    saved: () => (JSON.parse(readFileSync(bindings, "utf8")) as { mounts: { docId: string }[] }).mounts.map((m) => m.docId),
    log: () =>
      readFileSync(join(home, "state", "bridge.log"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>),
    dispose() {
      server.stop(true);
      doc.destroy();
      if (prevHome === undefined) delete process.env.ERGA_HOME;
      else process.env.ERGA_HOME = prevHome;
      if (prevToken !== undefined) process.env.ERGA_TOKEN = prevToken;
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("a saved mount that fails after a restart is tried again with backoff, stays saved, and is told to its own agents at its second failure", async () => {
  let down = true;
  await restarted(
    () => (down ? 504 : 200),
    [400, 100, 1_000],
    async (t) => {
      await t.daemon.start();
      await until(() => t.bound() == 2, 3_000);
      // After its first failure: it waits, and nobody is told yet.
      expect(t.asked.length).toBe(1);
      expect(t.errors("big")).toEqual([]);
      // It is asked again: after the first wait, the second, then the last one, again and again.
      await until(() => t.asked.length >= 5, 5_000);
      const waits = t.asked.slice(1).map((at, i) => at - t.asked[i]!);
      expect(waits.map((w, i) => w >= [400, 100, 1_000, 1_000][i]! * 0.9 && w < [400, 100, 1_000, 1_000][i]! * 2)).toEqual([
        true,
        true,
        true,
        true,
      ]);
      // Meanwhile it stays saved, the status lists it, and the log has each try.
      expect(t.saved()).toEqual(["big"]);
      expect(t.daemon.status().failing.map((f) => [f.docId, f.tries >= 4, f.why.includes("504")])).toEqual([["big", true, true]]);
      const tries = t.log().filter((e) => e.ev == "mount_retry");
      expect(tries.slice(0, 4).map((e) => [e.doc, e.tries, e.waitMs])).toEqual([
        ["big", 1, 400],
        ["big", 2, 100],
        ["big", 3, 1_000],
        ["big", 4, 1_000],
      ]);
      // Its own agent's thread says so, once; an agent on another document hears nothing.
      expect(t.errors("big").length).toBe(1);
      expect(t.errors("big")[0]).toContain("It tries again every 1 s");
      expect(t.errors("other")).toEqual([]);
      // The server answers again: the mount comes, and nothing is failing.
      down = false;
      await until(() => t.daemon.status().mounts.length == 1, 3_000);
      expect(t.daemon.status().failing).toEqual([]);
      expect(t.saved()).toEqual(["big"]);
    }
  );
}, 20_000);

test("a document that is gone or no longer shared on two tries the last wait apart is forgotten, told once, its folder's files left", async () => {
  for (const status of [403, 404, 410]) {
    await restarted(
      () => status,
      [40, 300],
      async (t) => {
        mkdirSync(t.folder, { recursive: true });
        writeFileSync(join(t.folder, "notes.html"), "<p>mine</p>");
        await t.daemon.start();
        await until(() => t.errors("big").includes(GONE_TEXT), 3_000);
        // It was asked again in between, and not forgotten before the last wait (300 ms) was past since the first.
        expect(t.asked.length).toBe(3);
        expect(t.asked.at(-1)! - t.asked[0]! >= 300).toBe(true);
        expect(t.errors("big").filter((e) => e == GONE_TEXT).length).toBe(1);
        expect(t.errors("other")).toEqual([]);
        expect(t.saved()).toEqual([]);
        expect(t.daemon.status().failing).toEqual([]);
        expect(
          t
            .log()
            .filter((e) => e.ev == "mount_gone")
            .map((e) => e.status)
        ).toEqual([status]);
        // No try again is waiting (nothing is failing, retryStep below), and the person's file stays.
        expect(existsSync(join(t.folder, "notes.html"))).toBe(true);
      }
    );
  }
}, 20_000);

test("a 404 once, as of a server that starts, then the document: the mount is kept", async () => {
  let n = 0;
  await restarted(
    () => (n++ == 0 ? 404 : 200),
    [40],
    async (t) => {
      await t.daemon.start();
      await until(() => t.daemon.status().mounts.length == 1, 3_000);
      expect(t.saved()).toEqual(["big"]);
      expect(t.errors("big")).toEqual([]);
      expect(t.log().filter((e) => e.ev == "mount_gone")).toEqual([]);
    }
  );
}, 20_000);

test("an unmount takes a failing mount off: no try again, not saved, and its agents end", async () => {
  await restarted(
    () => 504,
    [60_000],
    async (t) => {
      await t.daemon.start();
      expect(t.daemon.status().failing.map((f) => f.docId)).toEqual(["big"]);
      expect(await t.daemon.unmountDocument("big")).toMatchObject({ ok: true, kept: [] });
      expect(t.daemon.status().failing).toEqual([]);
      expect(t.saved()).toEqual([]);
      expect(t.daemon.status().connections.map((c) => c.id)).toEqual(["cc-other"]);
    }
  );
}, 20_000);

test("an unmount takes a failing mount with no agent on it off bindings.json too", async () => {
  await restarted(
    () => 504,
    [60_000],
    async (t) => {
      await t.daemon.start();
      expect(t.daemon.status().failing.map((f) => f.docId)).toEqual(["big"]);
      expect(await t.daemon.unmountDocument("big")).toMatchObject({ ok: true, kept: [] });
      expect(t.saved()).toEqual([]);
    },
    false
  );
}, 20_000);

test("a mount that fails as the daemon stops is not counted as failing, and not tried again", async () => {
  let release = (_: number) => {};
  const held = new Promise<number>((r) => (release = r));
  await restarted(
    () => held,
    [40],
    async (t) => {
      const started = t.daemon.start();
      await until(() => t.asked.length == 1, 3_000);
      const stopped = t.daemon.stop();
      release(504);
      await Promise.all([started.catch(() => {}), stopped]);
      expect(t.daemon.status().failing).toEqual([]);
      expect(t.log().filter((e) => e.ev == "mount_retry")).toEqual([]);
    }
  );
}, 20_000);

test("retryStep: the waits grow to the last one and stay; the agents are told at the second failure only; a gone document is forgotten at its second gone answer the last wait on", () => {
  const fail = (s: ReturnType<typeof retryStep>["state"], error: unknown = new Error("timed out"), at = 0) =>
    retryStep(s, { on: "failed", error, at }, [5, 15, 60]);
  let r = fail(null);
  expect(r).toEqual({ state: { tries: 1, why: "timed out" }, effects: [{ do: "retry", after: 5 }] });
  r = fail(r.state);
  expect(r.effects.map((e) => e.do)).toEqual(["retry", "tell"]);
  expect(r.effects[0]).toEqual({ do: "retry", after: 15 });
  r = fail(r.state);
  expect(r).toEqual({ state: { tries: 3, why: "timed out" }, effects: [{ do: "retry", after: 60 }] });
  expect(fail(r.state).effects).toEqual([{ do: "retry", after: 60 }]);
  expect(retryStep(r.state, { on: "mounted" })).toEqual({ state: null, effects: [] });
  expect(retryStep(r.state, { on: "unmounted" })).toEqual({ state: null, effects: [] });
  // Gone (403, 404, 410): the first answer is a failure like any, tried again; the same answer the last wait (60) or
  // more on forgets it, and tells; sooner, it is tried again.
  for (const status of [403, 404, 410]) {
    const first = fail(r.state, new Refused("no", status), 100);
    expect(first).toEqual({ state: { tries: 4, why: "no", gone: { status, at: 100 } }, effects: [{ do: "retry", after: 60 }] });
    const soon = fail(first.state, new Refused("no", status), 159);
    expect(soon).toEqual({ state: { tries: 5, why: "no", gone: { status, at: 100 } }, effects: [{ do: "retry", after: 60 }] });
    expect(fail(soon.state, new Refused("no", status), 160)).toEqual({
      state: null,
      effects: [
        { do: "forget", status },
        { do: "tell", text: GONE_TEXT },
      ],
    });
    // Another answer between starts it over: a 504, or another gone answer.
    const between = fail(first.state, new Error("504"), 130);
    expect(between.state?.gone).toBeUndefined();
    expect(fail(between.state, new Refused("no", status), 200).effects).toEqual([{ do: "retry", after: 60 }]);
    const other = status == 404 ? 410 : 404;
    expect(fail(first.state, new Refused("no", other), 200).state?.gone).toEqual({ status: other, at: 200 });
  }
  expect(fail(null, new Refused("no", 401)).effects).toEqual([{ do: "retry", after: 5 }]);
});
