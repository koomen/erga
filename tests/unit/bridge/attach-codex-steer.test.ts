import { expect, test } from "bun:test";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAttachedHandle, defaultAttachIO } from "../../../bridge/attach/driver.ts";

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
  const server = Bun.serve({
    unix: socket,
    fetch(req, s) {
      if (!s.upgrade(req)) return new Response(null, { status: 400 });
    },
    websocket: {
      message(ws, data) {
        const { id, method, params } = JSON.parse(String(data));
        methods.push(method);
        const reply = (result: object) => ws.send(JSON.stringify({ id, result }));
        if (method == "initialize") reply({});
        if (method == "thread/read") {
          if (change) start("later");
          reply({ thread: { id: "mine", status: { type: status } } });
        }
        if (method == "turn/steer" && refuse) ws.send(JSON.stringify({ id, error: { code: -32600, message: "no active turn" } }));
        else if (method == "turn/steer") {
          if (params.clientUserMessageId === "lost") return ws.close();
          steers.push(params);
          user(params.input[0].text);
          reply({ turnId: "now" });
        }
      },
    },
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
    expect(lines).toEqual(["shorter"]);
    // Codex refuses the steer after its echo was awaited: the next same text in the terminal is the person's, shown.
    refuse = true;
    expect((await steer("refused")).ok).toBe(false);
    refuse = false;
    user("[erga-pane] shorter");
    expect(lines).toEqual(["shorter", "shorter"]);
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
