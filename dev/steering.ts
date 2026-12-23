// bun dev/steering.ts claude-code|pi|opencode|antigravity|hc|agy|hook|hook-end [runs] on macOS.
// Put the binaries on PATH, including claude-agent-acp (0.117.1) and pi-acp (0.0.36 with Pi 1.10.0).
// Each trial runs a new profile. The local model stops before requesting a file read. Only the next
// request, with both the tool result and exactly one copy of this trial's correction, earns "Short draft".
// A queued correction would arrive after "Wrong draft". A second turn or a duplicate echo also fails.
// hook: Claude Code in a terminal that isn't herdr-core's, whose settings get the bridge's hook while it runs
// (bridge/attach/hook.ts). hook-end: the correction comes in its last answer, which the turn goes on after.
import { chmodSync, existsSync, mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import assert from "node:assert/strict";
import { createAcpDriver } from "../bridge/drivers/acp.ts";
import { resolveAgentPreset } from "../bridge/drivers/presets.ts";
import type { AgentHandle } from "../bridge/drivers/stdio.ts";
import { createAttachedHandle } from "../bridge/attach/driver.ts";
import { decideConnectCaller, type AttachTarget } from "../bridge/attach/detect.ts";
import { addHook, flagMessages, hookCommand, quote } from "../bridge/attach/hook.ts";
import type { ErgaDaemon } from "../bridge/core/daemon.ts";
import { serveCommands } from "../bridge/core/daemon-socket.ts";
import { withoutHcTerminalIdentity } from "../bridge/core/daemon-io.ts";

function hc(...args: string[]) {
  const r = Bun.spawnSync(["hc", ...args], { env: withoutHcTerminalIdentity(process.env) });
  if (r.exitCode) throw Error(r.stderr.toString() || r.stdout.toString());
  return r.stdout.toString();
}

function anthropic(model: string, name: string, input: object, text: string) {
  const tool = !text;
  const events = [
    {
      type: "message_start",
      message: {
        type: "message",
        role: "assistant",
        model,
        id: "msg_" + crypto.randomUUID(),
        content: [],
        stop_reason: null,
        usage: { input_tokens: 10, output_tokens: 0 },
      },
    },
    {
      type: "content_block_start",
      index: 0,
      content_block: tool ? { type: "tool_use", id: "toolu_read", name, input: {} } : { type: "text", text: "" },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: tool ? { type: "input_json_delta", partial_json: JSON.stringify(input) } : { type: "text_delta", text },
    },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ];
  return new Response(events.map((e) => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join(""), {
    headers: { "Content-Type": "text/event-stream" },
  });
}

async function one(agent: string, home: string) {
  const cwd = join(home, "project");
  const file = join(cwd, "note.txt");
  await Bun.write(file, "Read succeeded");
  const start = "Write a draft for this local test " + crypto.randomUUID(),
    change = "shorten-" + crypto.randomUUID();
  const attached = Promise.withResolvers<AttachTarget>();
  const sock = join(home, "test.sock");
  // Antigravity supplies the live conversation to its own commands, as it does for erga-bridge connect.
  const attachCommand = [process.execPath, import.meta.path, "attach"].map(quote).join(" ");
  await using _listener =
    agent === "agy"
      ? Bun.serve({
          unix: sock,
          async fetch(req) {
            attached.resolve((await req.json()) as AttachTarget);
            return new Response("ok");
          },
        })
      : undefined;
  const received = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let count = 0;
  await using server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const raw = await req.text();
      const data = JSON.parse(raw || "{}");
      type Tool = { name?: string; functionDeclarations?: Tool[] };
      const tools: Tool[] = data.tools?.flatMap((t: Tool) => t.functionDeclarations ?? t) ?? [];
      const read = tools.find((t) => /^(read|read_file)$/i.test(t.name ?? ""));
      // Products may ask for a session title or run other auxiliary calls without tools.
      const main = raw.includes(start) && read;
      let text = "Title";
      if (main) {
        count++;
        if (agent === "agy" && count === 1) {
          return gemini({
            functionCall: {
              name: "run_command",
              args: { CommandLine: attachCommand, toolSummary: "Connect to local test", WaitMsBeforeAsync: 5000 },
            },
          });
        }
        if (agent === "agy" && count === 2) return gemini({ functionCall: { name: "read_file", args: { Path: file } } });
        if (count === (agent === "agy" ? 3 : 1)) {
          received.resolve();
          await release.promise;
          text = agent === "hook-end" ? "First draft. " : "";
        } else
          text =
            raw.split(change).length === 2 &&
            !raw.replace(change, "").includes("shorten-") &&
            (agent === "hook-end" || raw.includes("Read succeeded"))
              ? "Short draft"
              : "Wrong draft";
      }
      const input = read?.name === "Read" ? { file_path: file } : read?.name === "read_file" ? { Path: file } : { path: file };
      if (data.contents) {
        const part = text ? { text } : { functionCall: { name: read?.name, args: input } };
        return gemini(part);
      }
      function gemini(part: object) {
        const json = {
          candidates: [{ content: { role: "model", parts: [part] }, finishReason: "STOP", index: 0 }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
        };
        return req.url.includes("streamGenerateContent")
          ? new Response("data: " + JSON.stringify(json) + "\n\n", { headers: { "Content-Type": "text/event-stream" } })
          : Response.json(json);
      }
      return anthropic(data.model, read?.name ?? "", input, text);
    },
  });
  const url = server.url.origin;
  const env = {
    PATH: process.env.PATH!,
    HOME: home,
    TMPDIR: home,
    ERGA_STEERING_HOME: home,
    TERM: "xterm-256color",
    LANG: "en_US.UTF-8",
    HTTPS_PROXY: "http://127.0.0.1:1",
    HTTP_PROXY: "http://127.0.0.1:1",
    NO_PROXY: "127.0.0.1,localhost",
    ANTHROPIC_API_KEY: "local-only",
    ANTHROPIC_BASE_URL: url,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    PI_OFFLINE: "true",
    OPENCODE_DISABLE_AUTOUPDATE: "true",
    OPENCODE_DISABLE_MODELS_FETCH: "true",
    GEMINI_API_KEY: "local-only",
    GOOGLE_GEMINI_BASE_URL: url,
  };
  const isolated = ["-i", ...Object.entries(env).map(([k, v]) => k + "=" + v)];
  const write = (path: string, obj: object) => Bun.write(join(home, path), JSON.stringify(obj));
  await write(".gemini/antigravity-cli/settings.json", {
    modelProvider: "gemini",
    permissions: { allow: ["command(" + attachCommand + ")"] },
  });
  await write(".pi/agent/models.json", {
    providers: { local: { baseUrl: url, api: "anthropic-messages", apiKey: "local-only", models: [{ id: "test" }] } },
  });
  await write(".pi/agent/settings.json", { defaultProvider: "local", defaultModel: "test" });
  await write(".config/opencode/opencode.json", {
    model: "local/test",
    small_model: "local/test",
    enabled_providers: ["local"],
    provider: {
      local: {
        npm: "@ai-sdk/anthropic",
        name: "Local",
        options: { baseURL: url + "/v1", apiKey: "local-only" },
        models: { test: { name: "Test" } },
      },
    },
  });
  let handle: AgentHandle | undefined;
  let typed: ((text: string) => void) | undefined;
  let hook = () => {};
  let terminal = "";
  let agy: ReturnType<typeof Bun.spawn> | undefined;
  let commands: ReturnType<typeof serveCommands> | undefined;
  const hooked = agent.startsWith("hook");
  const timeout = AbortSignal.timeout(45000);
  const failed = new Promise<never>((_, reject) => timeout.addEventListener("abort", () => reject(new Error("timeout"))));
  try {
    let ended = Promise.withResolvers<void>();
    let busy = Promise.withResolvers<void>();
    if (agent === "agy") {
      agy = Bun.spawn(["/usr/bin/env", ...isolated, Bun.which("agy")!, "--no-server", "-p", start], {
        cwd,
        stderr: "inherit",
        stdout: "inherit",
      });
      const target = await Promise.race([
        attached.promise,
        failed,
        agy.exited.then(() => {
          throw Error("agy exited before attach");
        }),
      ]);
      assert(target.agent === "antigravity" && target.delivery === "antigravity" && target.cwd === cwd);
      assert(/^(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(target.lsAddress ?? ""));
      assert(!target.appDataDir || target.appDataDir.startsWith(home + "/"));
      handle = createAttachedHandle({ ...target, agyBin: Bun.which("agy")! });
    } else if (agent === "hc" || hooked) {
      const sessionId = crypto.randomUUID();
      await write(".claude.json", {
        hasCompletedOnboarding: true,
        theme: "dark",
        customApiKeyResponses: { approved: ["local-only"] },
        projects: { [cwd]: { hasTrustDialogAccepted: true } },
      });
      const wrapper = join(home, "claude");
      await Bun.write(wrapper, "#!/bin/sh\nexec /usr/bin/env " + [...isolated, Bun.which("claude")!].map(quote).join(" ") + ' "$@"\n');
      chmodSync(wrapper, 0o700);
      const run = JSON.parse(
        hc("run", "--bg", "--json", "--no-parent", "--no-notify", "--rm", "--cwd", cwd, "--", wrapper, "--session-id", sessionId)
      );
      terminal = run.address;
      const erga = join(home, ".erga");
      const attachedTo = createAttachedHandle(
        {
          agent: "claude-code",
          ...(hooked ? { delivery: "waiter" } : { delivery: "hc", hcTerminalId: terminal }),
          cwd,
          label: "Test",
          sessionId,
          claudeHome: join(home, ".claude"),
        },
        hooked ? { hook: true, onHolds: () => flagMessages(erga, attachedTo.holds) } : {}
      );
      handle = attachedTo;
      if (hooked) {
        commands = serveCommands({ home: erga, agents: { hook: () => ({ text: attachedTo.take() }) } } as unknown as ErgaDaemon);
        const launcher = join(erga, "erga-bridge");
        await Bun.write(
          launcher,
          "#!/bin/sh\nexec " + [process.execPath, join(import.meta.dir, "../bridge/core/cli.ts")].map(quote).join(" ") + ' "$@"\n'
        );
        chmodSync(launcher, 0o700);
        // (A person types in it: its pane's messages come by the hook alone.)
        typed = (text) => void hc("send", terminal, text);
        hook = () => assert.equal(addHook(hookCommand(erga, launcher), join(home, ".claude")), true);
      }
    } else {
      const cfg = resolveAgentPreset({ agent });
      assert(!cfg.command.endsWith("bunx"), "install the ACP adapter on PATH");
      handle = await createAcpDriver({
        ...cfg,
        command: "/usr/bin/env",
        args: [...isolated, cfg.command, ...cfg.args],
        extraArgs: agent === "antigravity" ? ["--disable-telemetry"] : [],
      }).open({ cwd, signal: timeout });
    }
    let output = "",
      turns = 0;
    const read: string[] = [];
    handle.onEvent((ev) => {
      if (ev.t === "read") read.push(ev.id);
      if (ev.t === "user" && ev.text.includes(change)) output += "Duplicate pane echo";
      if (ev.t === "error") console.error(ev.text);
      if (ev.t === "busy" && ev.busy) busy.resolve();
      if (ev.t === "text") output += ev.delta;
      if (ev.t === "turn_done") {
        turns++;
        ended.resolve();
      }
    });

    if (terminal) {
      // Establish an interactive session and see its first idle transition.
      const say = async (text: string) => (typed ? typed(text) : await handle!.prompt({ text }));
      await say("Say hello");
      await Promise.race([ended.promise, failed]);
      output = "";
      turns = 0;
      ended = Promise.withResolvers<void>();
      busy = Promise.withResolvers<void>();
      hook();
      await say(start);
    }
    const done = terminal || agy ? ended.promise : handle.prompt({ text: start });
    await Promise.race([
      received.promise,
      failed,
      done.then(() => {
        if (!count) throw Error("no model request");
      }),
    ]);
    if (terminal || agy) await Promise.race([busy.promise, failed]);
    const answer = handle.steer!({ text: change, id: change });
    // Antigravity answers the original ACP request on receipt and the second at the end.
    await Promise.race([answer, failed, done]);
    assert.equal(turns, 0, "the turn ended before the model continued");
    release.resolve();
    await Promise.race([Promise.all([done, answer]), failed]);
    // A terminal's transcript says when the agent read it.
    const mirrored = terminal || agy;
    assert.deepEqual(await answer, { ok: true, ...(mirrored ? { waiting: true } : {}) });
    assert.deepEqual(read, mirrored ? [change] : []);
    if (agent === "hook-end") while (!output.includes("Short draft")) await Promise.race([Bun.sleep(100), failed]);
    assert.match(output.trim(), agent === "hook-end" ? /^First draft\.\s+Short draft$/ : /^(?:pi v[\d.]+\n---\n)?Short draft$/);
    assert.equal(count, agy ? 4 : 2);
    // (Claude Code writes the end of the first answer before it asks the hook.)
    assert.equal(turns, agent === "hook-end" ? 2 : 1);
    if (agy) assert.equal(await Promise.race([agy.exited, failed]), 0);
  } finally {
    release.resolve();
    try {
      await handle?.close();
    } finally {
      commands?.server.stop(true);
      agy?.kill();
      await agy?.exited;
    }
  }
}
// Start the driver itself inside the boundary. This covers probes, agentapi, hc and cleanup too.
// Pass a clean environment at exec, since changing process.env does not cover every native spawn.
async function trial(agent: string) {
  const home = mkdtempSync("/private/tmp/steering-");
  const socket = join(home, "hc.sock");
  const env = {
    PATH: process.env.PATH!,
    HOME: home,
    TMPDIR: home,
    ERGA_STEERING_HOME: home,
    HC_SESSION: home.split("/").at(-1)!,
    HC_SOCKET: socket,
    HC_TERMINAL_SOCKET: socket,
    XDG_STATE_HOME: join(home, "state"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_DATA_HOME: join(home, "data"),
  };
  const profile = `(version 1)(allow default)(deny network-outbound)
   (allow network-outbound (remote ip "localhost:*") (remote unix-socket (subpath "${home}")))`;
  const run = (...command: string[]) =>
    Bun.spawn(["/usr/bin/sandbox-exec", "-p", profile, ...command], {
      env,
      cwd: home,
      stdout: "inherit",
      stderr: "inherit",
      timeout: 60000,
    }).exited;
  try {
    assert.equal(await run(process.execPath, "--no-env-file", import.meta.path, "trial", agent), 0);
  } finally {
    try {
      if ((agent === "hc" || agent.startsWith("hook")) && existsSync(socket))
        assert.equal(await run(Bun.which("hc")!, "server", "stop"), 0);
    } finally {
      await rm(home, { recursive: true, force: true, maxRetries: 5 });
    }
  }
}
assert.equal(process.platform, "darwin", "requires the macOS loopback sandbox");
const [agent, runs = "10"] = process.argv.slice(2);
const home = process.env.ERGA_STEERING_HOME;
if (agent === "trial" || agent === "attach") {
  assert(home && /^\/private\/tmp\/steering-[a-zA-Z0-9]+$/.test(home) && process.env.HOME === home);
  if (agent === "trial") {
    assert(process.cwd() === home && process.env.HC_SOCKET === join(home, "hc.sock"));
    await one(runs, home);
  } else {
    assert(process.cwd() === join(home, "project") && process.env.GEMINI_API_KEY === "local-only");
    const result = decideConnectCaller({ env: process.env, cwd: process.cwd(), flags: { agent: "antigravity" } });
    assert(result.kind === "attach");
    await fetch("http://localhost/", { unix: join(home, "test.sock"), method: "POST", body: JSON.stringify(result.target) });
  }
} else {
  assert(["claude-code", "pi", "opencode", "antigravity", "hc", "agy", "hook", "hook-end"].includes(agent), "choose a steering path");
  assert(Number.isInteger(Number(runs)) && Number(runs) > 0);
  for (let i = 1; i <= Number(runs); i++) {
    await trial(agent);
    console.log(agent, i, "passed");
  }
}
