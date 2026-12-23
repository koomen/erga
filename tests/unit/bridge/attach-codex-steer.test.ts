import { expect, test } from "bun:test";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAttachedHandle, defaultAttachIO } from "../../../bridge/attach/driver.ts";
import { INITIAL_MIRROR_STATE, mirrorStep } from "../../../bridge/attach/transcript.ts";
import { ErgaDaemon } from "../../../bridge/core/daemon.ts";
import { until } from "../../helpers/until.ts";

function codexServer(
  socket: string,
  request: (method: string, params: Record<string, unknown>, reply: (result: object) => void, refuse: () => void, drop: () => void) => void
) {
  return Bun.serve({
    unix: socket,
    fetch(req, s) {
      if (!s.upgrade(req)) return new Response(null, { status: 400 });
    },
    websocket: {
      message(ws, data) {
        const { method, id, params } = JSON.parse(String(data));
        const reply = (result: object) => ws.send(JSON.stringify({ id, result }));
        const refuse = () => ws.send(JSON.stringify({ id, error: { code: -32600, message: "no active turn" } }));
        if (method == "initialize") reply({});
        request(method, params, reply, refuse, () => ws.close());
      },
    },
  });
}

test("a late snapshot cannot revive a completed turn or replace a newer turn", () => {
  const started = JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: "running" } });
  const pending = { ...INITIAL_MIRROR_STATE, busy: true, codexTurn: { id: "running", steers: [{ id: "s", text: "shorter" }] } };
  expect(mirrorStep(pending, { on: "line", agent: "codex", raw: started })).toEqual({ state: pending, events: [] });
  for (const type of ["task_complete", "task_started"]) {
    const raw = JSON.stringify({ type: "event_msg", payload: { type, turn_id: "live" } });
    const { state } = mirrorStep(INITIAL_MIRROR_STATE, { on: "line", agent: "codex", raw });
    expect(mirrorStep(state, { on: "codex_active", id: "snapshot" })).toEqual({ state, events: [] });
  }
});

test("connect during a silent Codex turn: the bridge reports busy and steers that turn without replaying history", async () => {
  const home = mkdtempSync("/tmp/erga-mid-");
  const dir = join(home, "app-server-control");
  const socket = join(dir, "app-server-control.sock");
  mkdirSync(dir, { mode: 0o700 });
  const transcriptPath = join(home, "rollout.jsonl");
  writeFileSync(transcriptPath, '{"type":"event_msg","payload":{"type":"task_started","turn_id":"running"}}\n');
  const sent: unknown[] = [];
  let snapshot = "inProgress";
  await using _codex = codexServer(socket, (method, params, reply, refuse) => {
    if (method == "thread/read") reply({ thread: { id: "mine", status: { type: "active" } } });
    if (method == "thread/turns/list") {
      expect(params).toEqual({ threadId: "mine", limit: 1, itemsView: "notLoaded" });
      if (snapshot == "missing") return refuse();
      if (snapshot == "detach") void daemon.agents.disconnect("cx");
      if (snapshot == "ending")
        appendFileSync(transcriptPath, '{"type":"event_msg","payload":{"type":"task_complete","last_agent_message":"Done"}}\n');
      reply({ data: [{ id: "running", status: snapshot == "ending" ? "inProgress" : snapshot }] });
    }
    if (method == "turn/steer") {
      sent.push(params);
      reply({ turnId: params.expectedTurnId });
    }
  });
  chmodSync(socket, 0o600);
  const events: unknown[] = [];
  const receipts: unknown[] = [];
  let rejectConnection = false;
  await using pane = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, s) {
      if (rejectConnection || !s.upgrade(req)) return new Response(null, { status: 400 });
    },
    websocket: {
      message(ws, data) {
        const m = JSON.parse(String(data));
        if (m.type == "steered") receipts.push(m);
        if (m.type != "event") return;
        events.push(m.ev);
        if (m.ev.t == "busy" && m.ev.busy && snapshot != "ending")
          ws.send(JSON.stringify({ type: "prompt", id: "enter", doc: "doc", text: "shorter", context: null, steer: true }));
      },
    },
  });
  const prev = process.env.ERGA_TOKEN;
  process.env.ERGA_TOKEN = "fixture";
  const origin = pane.url.origin;
  const daemon = new ErgaDaemon({
    home,
    defaultOrigin: origin,
    attachLivenessMs: 0,
    attachIO: { ...defaultAttachIO, probeHc: async () => null },
  });
  try {
    const attach = {
      agent: "codex",
      delivery: "codex",
      sessionId: "mine",
      cwd: home,
      codexHome: home,
      label: "Codex",
      transcriptPath,
      hcTerminalId: "stale",
    } as const;
    const connect = () => daemon.agents.connect({ id: "cx", restored: { docId: "doc", addDirs: [] }, attach });
    snapshot = "detach";
    await expect(connect()).rejects.toThrow("Agent closed while connecting");
    snapshot = "inProgress";
    rejectConnection = true;
    await expect(connect()).rejects.toThrow();
    expect(daemon.status().activeTurns).toBe(0);
    rejectConnection = false;
    // Simulate restarting during a turn with a saved terminal that the Codex daemon inherited.
    mkdirSync(join(home, "state"), { recursive: true });
    const saved = { id: "cx", docId: "doc", origin, attached: true, attach };
    writeFileSync(join(home, "state", "bindings.json"), JSON.stringify({ connections: [saved] }));
    expect(await daemon.start()).toBe(true);
    expect(daemon.status().activeTurns).toBe(1);
    await until(() => receipts.length);
    expect(receipts).toMatchObject([{ id: "enter", ok: true }]);
    expect(sent).toMatchObject([{ threadId: "mine", expectedTurnId: "running", clientUserMessageId: "enter" }]);
    appendFileSync(transcriptPath, '{"type":"event_msg","payload":{"type":"task_complete","turn_id":"running"}}\n');
    await until(() => events.length >= 2);
    expect(events).toEqual([
      { t: "busy", busy: true },
      { t: "busy", busy: false },
    ]);

    // The owning server still reports activity, but cannot supply the turn ID.
    snapshot = "missing";
    await connect();
    await until(() => receipts.length === 2);
    expect(receipts[1]).toMatchObject({ ok: false });
    expect(sent).toHaveLength(1);

    // A completed turn in an otherwise active thread is already idle.
    snapshot = "completed";
    await connect();
    expect(daemon.status().activeTurns).toBe(0);

    // Output arriving while we inspect the turn must survive the first hello.
    snapshot = "ending";
    events.length = 0;
    await connect();
    await until(() => events.length >= 3);
    expect(events).toEqual([
      { t: "busy", busy: true },
      { t: "text", delta: "Done" },
      { t: "busy", busy: false },
    ]);
    expect(daemon.status().activeTurns).toBe(0);
  } finally {
    await daemon.stop();
    if (prev == null) delete process.env.ERGA_TOKEN;
    else process.env.ERGA_TOKEN = prev;
    rmSync(home, { recursive: true, force: true });
  }
});

test("a stale Herdr terminal cannot disconnect a thread that Codex still has open", async () => {
  const home = mkdtempSync("/tmp/erga-hc-");
  const dir = join(home, "app-server-control");
  const socket = join(dir, "app-server-control.sock");
  mkdirSync(dir, { mode: 0o700 });
  let status = "active";
  let checks = 0;
  await using _codex = codexServer(socket, (method, _, reply) => {
    if (method === "thread/read") {
      checks++;
      reply({ thread: { id: "mine", status: { type: status } } });
    }
  });
  chmodSync(socket, 0o600);
  const h = createAttachedHandle(
    { agent: "codex", delivery: "codex", cwd: home, codexHome: home, sessionId: "mine", label: "Codex", hcTerminalId: "stale", pid: 42 },
    {
      livenessMs: 10,
      io: {
        ...defaultAttachIO,
        probeHc: async () => (status == "active" ? null : { address: "stale", state: "live", exitCode: null }),
        isPidAlive: () => false,
      },
    }
  );
  try {
    await until(() => h.closed || checks >= 2);
    expect(h.closed).toBe(false);
    status = "idle";
    const before = checks;
    await until(() => h.closed || checks >= before + 2);
    expect(h.closed).toBe(false);
    status = "notLoaded";
    await until(() => h.closed);
  } finally {
    await h.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("attached Codex steers only its mirrored turn on its own socket, with no duplicate echo and no queue fallback", async () => {
  const home = mkdtempSync(join(tmpdir(), "cx-"));
  const dir = join(home, "app-server-control");
  const socket = join(home, "s");
  const transcriptPath = join(home, "rollout.jsonl");
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(transcriptPath, "");
  const target = {
    agent: "codex",
    delivery: "codex",
    cwd: home,
    codexHome: home,
    sessionId: "mine",
    label: "Codex",
    transcriptPath,
  } as const;
  let queued = 0;
  const h = createAttachedHandle(target, {
    livenessMs: 0,
    io: {
      ...defaultAttachIO,
      async sendCodex() {
        queued++;
      },
    },
  });
  const lines: string[] = [];
  h.onEvent((e) => {
    if (e.t == "user") lines.push(e.text);
    if (e.t == "read") lines.push(`read ${e.id}`);
  });
  const line = (type: string, payload: object) => {
    appendFileSync(transcriptPath, JSON.stringify({ type, payload }) + "\n");
    h.pokeTranscript();
  };
  const start = (turn_id: string) => line("event_msg", { type: "task_started", turn_id });
  const user = (text: string) => line("response_item", { type: "message", role: "user", content: [{ type: "input_text", text }] });
  let status = "active";
  let change = false;
  let refuse = false;
  const methods: string[] = [];
  const steers: unknown[] = [];
  const server = codexServer(socket, (method, params, reply, decline, drop) => {
    methods.push(method);
    if (method == "thread/read") {
      if (change) start("later");
      reply({ thread: { id: "mine", status: { type: status } } });
    }
    if (method == "turn/steer") {
      if (refuse) return decline();
      if (params.clientUserMessageId === "lost") return drop();
      steers.push(params);
      user((params.input as { text: string }[])[0].text);
      reply({ turnId: "now" });
    }
  });
  try {
    const steer = (id: string) => h.steer!({ id, text: "shorter" });
    start("now");
    expect((await steer("no socket")).ok).toBe(false);
    // A socket others may read isn't the owner's private one: refused before Codex is asked.
    chmodSync(socket, 0o640);
    symlinkSync(socket, join(dir, "app-server-control.sock"));
    expect((await steer("not private")).ok).toBe(false);
    chmodSync(socket, 0o600);
    expect(await steer("one")).toEqual({ ok: true });
    user("shorter");
    expect(lines.splice(0)).toEqual(["read one", "shorter"]);
    // Codex refuses the steer after its echo was awaited: the next same text in the terminal is the person's, shown.
    refuse = true;
    expect((await steer("refused")).ok).toBe(false);
    refuse = false;
    user("[erga-pane] shorter");
    expect(lines).toEqual(["shorter"]);
    status = "notLoaded";
    expect((await steer("not the owner")).ok).toBe(false);
    status = "active";
    expect(await steer("lost")).toMatchObject({ ok: false, unconfirmed: true });
    change = true;
    expect((await steer("race")).ok).toBe(false);
    const check = ["initialize", "initialized", "thread/read"];
    expect(methods).toEqual([...check, "turn/steer", ...check, "turn/steer", ...check, ...check, "turn/steer", ...check]);
    expect(steers).toEqual([
      {
        threadId: "mine",
        expectedTurnId: "now",
        clientUserMessageId: "one",
        input: [{ type: "text", text: "[erga-pane] shorter", text_elements: [] }],
      },
    ]);
    // The turn ended: no turn to steer, refused before Codex is asked.
    line("event_msg", { type: "task_complete", turn_id: "later" });
    expect(await steer("after")).toEqual({ ok: false, reason: "no attached Codex turn to steer. Try again when the turn ends" });
    expect(methods).toHaveLength(check.length * 5 + 3);
    expect(queued).toBe(0);
  } finally {
    await h.close();
    await server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
});
