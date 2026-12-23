// A message for a Claude Code session outside herdr-core, in the middle of its turn (bridge/attach/hook.ts): the bridge
// adds its hook to Claude Code's settings, the hook gives the session what waits for it, once, and what no step took goes
// to `erga-bridge wait` at the turn's end. The test runs the hook's command as Claude Code does, with a real daemon.
// (With the real Claude Code: bun dev/steering.ts hook, and hook-end.)

import { expect, test } from "bun:test";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addHook, HOOK_MAX } from "../../../bridge/attach/hook.ts";
import { ErgaDaemon } from "../../../bridge/core/daemon.ts";
import { launcherScript } from "../../../shared/bridge-install.ts";
import { bridgeHome, docOf, fakeErga, noopWatch } from "../../helpers/erga-doc.ts";
import { until } from "../../helpers/until.ts";

test("the hook joins a person's settings and changes nothing else; settings that it can't join stay as they are", () => {
  const { root, close } = bridgeHome("https://erga.example.com");
  try {
    const dir = join(root, "claude"),
      path = join(dir, "settings.json"),
      real = join(root, "dotfiles.json");
    mkdirSync(dir);
    const mine = { model: "opus", hooks: { Stop: [{ hooks: [{ type: "command", command: "say done" }] }] }, theme: "dark" };
    writeFileSync(real, JSON.stringify(mine, null, 4), { mode: 0o640 });
    symlinkSync(real, path);
    expect(addHook("the hook", dir)).toBe(true);
    const text = readFileSync(path, "utf8");
    const added = { hooks: [{ type: "command", command: "the hook", timeout: 10 }] };
    expect(JSON.parse(text)).toEqual({ ...mine, hooks: { Stop: [...mine.hooks.Stop, added], PostToolBatch: [added] } });
    expect([Object.keys(JSON.parse(text)), text.split("\n")[1]]).toEqual([Object.keys(mine), '    "model": "opus",']);
    expect([lstatSync(path).isSymbolicLink(), lstatSync(real).mode & 0o777]).toEqual([true, 0o640]);
    expect([addHook("the hook", dir), readFileSync(path, "utf8")]).toEqual([true, text]);
    for (const odd of ['{ "model": "opus", // mine\n}', "[]", '{"disableAllHooks":true}', '{"hooks":[]}', '{"hooks":{"Stop":{}}}']) {
      writeFileSync(real, odd);
      expect([addHook("the hook", dir), readFileSync(real, "utf8")]).toEqual([false, odd]);
    }
    mkdirSync(join(root, "new"));
    expect(addHook("the hook", join(root, "new"))).toBe(true);
  } finally {
    close();
  }
});

test("a message sent in a turn waits for the hook at the next step; the turn's end gives it to `wait`; each one goes once", async () => {
  const erga = fakeErga({ doc1: docOf({ "index.html": "<h1>Notes</h1>" }) });
  const { origin, fromBridge, bridges } = erga;
  const { root, home, close } = bridgeHome(origin);
  const launcher = join(home, "bridge/erga-bridge"),
    bun = join(root, "bun"),
    started = join(root, "started"),
    transcriptPath = join(root, "session.jsonl"),
    claudeHome = join(root, "claude");
  // The bridge as its installer leaves it, in a folder of its own (ERGA_HOME), which Claude Code doesn't know.
  mkdirSync(join(home, "bridge/current"), { recursive: true });
  symlinkSync(join(import.meta.dir, "../../../bridge/core/cli.ts"), join(home, "bridge/current/bridge.js"));
  writeFileSync(launcher, launcherScript(), { mode: 0o700 });
  writeFileSync(bun, `#!/bin/sh\necho run >> '${started}'\nexec '${process.execPath}' "$@"\n`, { mode: 0o700 });
  // An earlier run of the bridge stopped while a message waited.
  writeFileSync(join(home, "state/message-waits"), "");
  writeFileSync(transcriptPath, "");
  mkdirSync(claudeHome);
  const daemon = new ErgaDaemon({
    home,
    defaultOrigin: origin,
    selfCmd: { command: launcher, prefix: [] },
    attachPollMs: 10,
    attachLivenessMs: 0,
    watch: noopWatch,
    pollEveryMs: 40,
    log: () => {},
  });
  const line = (o: object) => appendFileSync(transcriptPath, `${JSON.stringify(o)}\n`);
  const typed = (content: string) => line({ type: "user", message: { role: "user", content } });
  const ends = () => line({ type: "assistant", message: { stop_reason: "end_turn", content: [{ type: "text", text: "Done." }] } });
  const events = () => fromBridge.flatMap((m) => (m.type == "event" ? [m.ev as { t: string; busy?: boolean; id?: string }] : []));
  const read = () => events().flatMap((e) => (e.t == "read" ? [e.id] : []));
  const busy = () =>
    events()
      .filter((e) => e.t == "busy")
      .at(-1)?.busy;
  try {
    await daemon.start();
    expect(daemon.startSocket()).toBe(true);
    const attach = {
      agent: "claude-code",
      delivery: "waiter",
      sessionId: "s1",
      cwd: root,
      label: "Claude Code",
      transcriptPath,
      claudeHome,
    } as const;
    const res = await daemon.agents.connect({ origin, document: "/d/doc1", attach });
    if (!res.ok) throw new Error("not connected");
    expect(res.hook).toContain("Tell the user");
    await until(() => fromBridge.some((m) => m.type == "bind"));
    const settings = JSON.parse(readFileSync(join(claudeHome, "settings.json"), "utf8"));
    /** Claude Code runs the hook after a step, or at a turn's end: what it gives the model. */
    const hook = async (event: "PostToolBatch" | "Stop", more: object = {}) => {
      const p = Bun.spawn(["/bin/sh", "-c", settings.hooks[event][0].hooks[0].command], {
        stdin: new Blob([JSON.stringify({ session_id: "s1", hook_event_name: event, tool_calls: [], ...more })]),
        stderr: "pipe",
        env: { PATH: process.env.PATH, HOME: root, ERGA_BUN_BIN: bun },
      });
      const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      expect([err, code]).toEqual(["", 0]);
      const answer = out && JSON.parse(out).hookSpecificOutput;
      if (answer) expect(answer.hookEventName).toBe(event);
      return answer ? String(answer.additionalContext).split("\n\n").slice(1) : [];
    };
    const starts = () => (existsSync(started) ? readFileSync(started, "utf8").trim().split("\n").length : 0);
    const steer = async (id: string, text: string) => {
      bridges.at(-1)!.send(JSON.stringify({ type: "prompt", doc: "doc1", text, context: null, id, steer: true }));
      await until(() => fromBridge.some((m) => m.type == "steered" && m.id == id));
      return fromBridge.find((m) => m.type == "steered" && m.id == id);
    };

    typed("Tidy the notes");
    await until(() => busy() == true);
    // Nothing waits: the hook starts no program.
    expect([await hook("PostToolBatch"), starts()]).toEqual([[], 0]);
    expect(await steer("m1", "slow it down please")).toMatchObject({ ok: true, waiting: true });
    await steer("m2", "And keep the heading");
    expect(read()).toEqual([]);
    // Another session's step, or a subagent's, doesn't take it.
    expect([await hook("PostToolBatch", { session_id: "s2" }), await hook("PostToolBatch", { agent_id: "a1" })]).toEqual([[], []]);
    expect(await hook("PostToolBatch")).toEqual(["[erga-pane] slow it down please", "[erga-pane] And keep the heading"]);
    await until(() => read().length == 2);
    expect([await hook("PostToolBatch"), starts(), read()]).toEqual([[], 3, ["m1", "m2"]]);
    // One that comes in the last answer: the turn goes on with it.
    await steer("m3", "Shorter");
    expect(await hook("Stop")).toEqual(["[erga-pane] Shorter"]);

    // No step takes it (the person pressed Esc): it goes to the session's `wait`, as the turn ends.
    const waiting = daemon.agents.wait(res.id, { timeoutMs: 5_000 });
    expect(await steer("m4", "In blue")).toMatchObject({ ok: true, waiting: true });
    ends();
    expect(await waiting).toMatchObject({ kind: "prompt", text: "[erga-pane] In blue" });
    expect(await hook("PostToolBatch")).toEqual([]);

    // What is too long for the hook goes to a `wait` that is on; without one, Erga keeps it until the turn ends.
    await until(() => busy() == false);
    typed("Go on");
    await until(() => busy() == true);
    const long = "x".repeat(HOOK_MAX);
    expect(await steer("m5", long)).toMatchObject({ ok: false, busy: true });
    const next = daemon.agents.wait(res.id, { timeoutMs: 5_000 });
    expect(await steer("m6", long)).toEqual({ type: "steered", doc: "doc1", id: "m6", ok: true });
    expect(await next).toMatchObject({ kind: "prompt", text: `[erga-pane] ${long}` });
    expect(await steer("m7", "Bigger")).toMatchObject({ ok: true, waiting: true });
    expect(await steer("m8", long.slice(20))).toMatchObject({ ok: false, busy: true });
    expect(read()).toEqual(["m1", "m2", "m3", "m4", "m6"]);

    // The session goes before a step takes it: the pane says so.
    await daemon.agents.disconnect(res.id);
    await until(() => events().at(-1)?.t == "error");
    expect(events().slice(-2)).toMatchObject([
      { t: "read", id: "m7" },
      { text: expect.stringContaining("before it read your last message") },
    ]);
    expect(existsSync(join(home, "state/message-waits"))).toBe(false);
  } finally {
    await daemon.stop().catch(() => {});
    close();
    erga.stop();
  }
}, 20_000);
