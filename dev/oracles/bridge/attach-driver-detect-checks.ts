// Deep checks for bridge/attach/detect.ts and bridge/attach/driver.ts:
//   - detect.ts: formatAttachLabel, attachConnectionId, sanitizeAttachForDisk, canRestoreAttachedTarget,
//     decideConnectCaller (all agents, aliases, truthy/parsePid edge cases, refusals, optional target fields),
//     encodeClaudeProjectDir, findClaudeTranscript, findAntigravityTranscript, resolveTranscriptPath.
//   - driver.ts: formatPanePrompt, checkLiveAntigravityState, defaultAttachIO (sendAntigravity/runCliSend errors), attachedAlive,
//     createAttachedHandle (antigravity/waiter delivery, delivery errors, waiterWarnMs, waitNext abort/timeout/replace/detached,
//     checkAlive for antigravity gone/2-idle-checks, dead pid, close/onClose).
// Codex is joined on its own server (bridge/attach/codex-join.ts): tests/unit/bridge/bridge-codex-join.test.ts.

import { mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  attachConnectionId,
  type AttachTarget,
  canRestoreAttachedTarget,
  decideConnectCaller,
  encodeClaudeProjectDir,
  findAntigravityTranscript,
  findClaudeTranscript,
  formatAttachLabel,
  resolveTranscriptPath,
  sanitizeAttachForDisk,
} from "../../../bridge/attach/detect.ts";
import {
  type AttachIO,
  attachedAlive,
  checkLiveAntigravityState,
  createAttachedHandle,
  defaultAttachIO,
  formatPanePrompt,
  INITIAL_WAITER_STATE,
  waiterStep,
} from "../../../bridge/attach/driver.ts";
import type { DriverEvent } from "../../../bridge/drivers/stdio.ts";
import { createVirtualWatcher, flushTurns, withControlledTimers, withEnv, withFetchStub, withTempDir } from "./helpers.ts";
import { deadline } from "../index.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const REAL_SET_TIMEOUT = globalThis.setTimeout;
const REAL_CLEAR_TIMEOUT = globalThis.clearTimeout;

function settleFast<T>(p: Promise<T>, label: string, ms = 150): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  return new Promise((resolve, reject) => {
    const t = REAL_SET_TIMEOUT(() => reject(new Error(`did not settle promptly: ${label}`)), deadline(ms));
    t.unref?.();
    p.then(
      (value) => {
        REAL_CLEAR_TIMEOUT(t);
        resolve({ ok: true, value });
      },
      (error) => {
        REAL_CLEAR_TIMEOUT(t);
        resolve({ ok: false, error });
      }
    );
  });
}

async function withSpawnStub<T>(stub: typeof Bun.spawn, fn: () => Promise<T> | T): Promise<T> {
  const orig = Bun.spawn;
  (Bun as unknown as { spawn: unknown }).spawn = stub;
  try {
    return await fn();
  } finally {
    (Bun as unknown as { spawn: unknown }).spawn = orig;
  }
}

async function withIntervals<T>(
  fn: (iv: {
    delays: () => number[];
    count: () => number;
    fire: (ms: number) => void;
    grab: (ms: number) => (() => void) | undefined;
  }) => Promise<T> | T
): Promise<T> {
  const origSet = globalThis.setInterval;
  const origClr = globalThis.clearInterval;
  let nextId = 1;
  const active = new Map<number, { fn: () => void; ms: number }>();
  (globalThis as unknown as { setInterval: unknown }).setInterval = (cb: () => void, ms?: number) => {
    const id = nextId++;
    active.set(id, { fn: cb, ms: ms ?? 0 });
    return id;
  };
  (globalThis as unknown as { clearInterval: unknown }).clearInterval = (id: unknown) => {
    active.delete(Number(id));
  };
  try {
    return await fn({
      delays: () => [...active.values()].map((v) => v.ms),
      count: () => active.size,
      fire: (ms) => {
        for (const e of [...active.values()]) if (e.ms === ms) e.fn();
      },
      grab: (ms) => [...active.values()].find((v) => v.ms === ms)?.fn,
    });
  } finally {
    globalThis.setInterval = origSet;
    globalThis.clearInterval = origClr;
  }
}

export async function runAttachDriverDetectChecks(): Promise<void> {
  // ================================================================ 1. detect.ts pure helpers
  assert(
    formatAttachLabel("claude-code", { label: "  My Pane  ", cwd: "/a/b" }) === "My Pane" &&
      formatAttachLabel("codex", { cwd: "/a/my-repo///" }) === "Codex (my-repo)" &&
      formatAttachLabel("antigravity", { cwd: "/" }) === "Antigravity",
    "formatAttachLabel precedence (explicit > folder > bare)"
  );

  const idA = attachConnectionId({ agent: "codex", sessionId: "s1", cwd: "/a" });
  const idC = attachConnectionId({ agent: "codex", sessionId: "", cwd: "/a" });
  assert(
    /^attach-codex-[0-9a-f]{10}$/.test(idA) &&
      idA === attachConnectionId({ agent: "codex", sessionId: "s1", cwd: "/other" }) &&
      idA !== idC &&
      idC !== attachConnectionId({ agent: "codex", sessionId: "", cwd: "/b" }),
    "attachConnectionId deterministic & follows sessionId > cwd"
  );

  const plainT: AttachTarget = {
    agent: "claude-code",
    delivery: "waiter",
    sessionId: "s",
    cwd: "/w",
    label: "L",
    pid: 7,
    pidStartedAt: "then",
  };
  const secretT: AttachTarget = { ...plainT, agent: "antigravity", delivery: "antigravity", csrfToken: "sec" };
  assert(
    sanitizeAttachForDisk(plainT) === plainT &&
      !("csrfToken" in sanitizeAttachForDisk(secretT)) &&
      sanitizeAttachForDisk(secretT).sessionId === "s",
    "sanitizeAttachForDisk strips csrfToken only"
  );

  const isRestorable = (t: AttachTarget | undefined): boolean => canRestoreAttachedTarget(t);
  assert(
    isRestorable(undefined) === false &&
      isRestorable(plainT) === true &&
      isRestorable({ ...plainT, pid: undefined }) === false &&
      isRestorable({ ...plainT, pidStartedAt: undefined }) === false &&
      isRestorable({ ...plainT, agent: "codex", delivery: "codex", sessionId: "cx1" }) === true &&
      isRestorable({ ...plainT, agent: "codex", delivery: "codex", sessionId: "" }) === false &&
      isRestorable(secretT) === false,
    "canRestoreAttachedTarget allows only waiter+its process and codex+sessionId"
  );
  const alive = (t: AttachTarget, isPidAlive: boolean, startedAt: string | null) =>
    attachedAlive(t, { isPidAlive: () => isPidAlive, pidStartedAt: () => startedAt });
  assert(
    alive(plainT, true, "then") === true &&
      alive(plainT, false, "then") === false &&
      alive(plainT, true, "later") === false &&
      alive(plainT, true, null) === false &&
      alive({ ...plainT, pid: undefined }, true, "then") === false &&
      alive({ ...plainT, pidStartedAt: undefined }, true, null) === false,
    "attachedAlive: the saved process runs, started when the saved one did"
  );

  // ================================================================ 2. decideConnectCaller matrix
  assert(
    decideConnectCaller({ env: { CLAUDECODE: "1" }, cwd: "/w", flags: { new: true } }).kind === "spawn" &&
      decideConnectCaller({ env: { CLAUDECODE: "1" }, cwd: "/w", flags: { acp: "x" } }).kind === "spawn" &&
      decideConnectCaller({ env: { CLAUDECODE: "1" }, cwd: "/w", flags: { resume: "r" } }).kind === "spawn" &&
      decideConnectCaller({ env: { CLAUDECODE: "0", ANTIGRAVITY_AGENT: "FALSE", CODEX_SANDBOX: "  " }, cwd: "/w", flags: {} }).kind ===
        "spawn",
    "explicit spawn flags & falsy env values return spawn"
  );

  // Dual env + alias matching + mismatched --agent refusal (including unknown agent name killing L90!)
  const dualCodex = decideConnectCaller({
    env: {
      CLAUDECODE: "1",
      CLAUDE_CODE_SESSION_ID: "cs1",
      CODEX_THREAD_ID: "ct1",
      CODEX_HOME: " /cx ",
      HC_TERMINAL_ID: "hc-cx",
      HC_TERMINAL_SOCKET: "/cx.sock",
      CLAUDE_PID: "77",
    },
    cwd: "/w",
    flags: { agent: "CODEX", cwd: "/alt" },
    startedAt: () => "then",
  });
  assert(
    dualCodex.kind === "attach" &&
      dualCodex.target.agent === "codex" &&
      dualCodex.target.delivery === "codex" &&
      dualCodex.target.cwd === resolve("/alt") &&
      dualCodex.target.codexHome === "/cx" &&
      dualCodex.target.label === "Codex (alt)" &&
      Object.keys(dualCodex.target).sort().join() === "agent,codexHome,cwd,delivery,label,sessionId",
    `dual env picks requested codex: ${JSON.stringify(dualCodex)}`
  );
  const mismatch = decideConnectCaller({
    env: { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "cs1" },
    cwd: "/w",
    flags: { agent: "custom-unknown" },
  });
  assert(
    mismatch.kind === "refuse" && mismatch.agent === "claude-code" && mismatch.error.includes("custom-unknown"),
    "mismatch refuses with custom agent name"
  );

  // Antigravity: missing ONLY csrfToken or ONLY lsAddress refuses with exact message; complete with & without optional fields!
  const agyMissLs = decideConnectCaller({
    env: { ANTIGRAVITY_CONVERSATION_ID: "c1", ANTIGRAVITY_CSRF_TOKEN: "tok" },
    cwd: "/w",
    flags: {},
  });
  const agyMissCsrf = decideConnectCaller({
    env: { ANTIGRAVITY_CONVERSATION_ID: "c1", ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9" },
    cwd: "/w",
    flags: {},
  });
  assert(
    agyMissLs.kind === "refuse" &&
      agyMissLs.error.includes("ANTIGRAVITY_CONVERSATION_ID") &&
      agyMissCsrf.kind === "refuse" &&
      agyMissCsrf.agent === "antigravity",
    "incomplete agy env refuses on missing lsAddress or csrfToken"
  );
  const agyMinimal = decideConnectCaller({
    env: { ANTIGRAVITY_CONVERSATION_ID: "conv-m", ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9", ANTIGRAVITY_CSRF_TOKEN: "tok" },
    cwd: "/w",
    flags: {},
  });
  assert(
    agyMinimal.kind === "attach" &&
      agyMinimal.target.agent === "antigravity" &&
      !("agyBin" in agyMinimal.target) &&
      !("appDataDir" in agyMinimal.target) &&
      !("pid" in agyMinimal.target),
    "minimal agy attach omits optional fields"
  );
  const agyOk = decideConnectCaller({
    env: {
      ANTIGRAVITY_CONVERSATION_ID: "conv-1",
      ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9",
      ANTIGRAVITY_CSRF_TOKEN: "tok",
      ANTIGRAVITY_AGENTAPI_EXE: "/bin/agy",
      ANTIGRAVITY_APP_DATA_DIR: "/app",
      HC_TERMINAL_ID: "h1",
      HC_TERMINAL_SOCKET: "/s.sock",
    },
    cwd: "/w",
    flags: {},
  });
  assert(
    agyOk.kind === "attach" &&
      agyOk.target.agent === "antigravity" &&
      agyOk.target.delivery === "antigravity" &&
      agyOk.target.agyBin === "/bin/agy" &&
      agyOk.target.appDataDir === "/app" &&
      agyOk.target.label === "Antigravity (w)" &&
      !("pid" in agyOk.target),
    "complete agy env attaches with optional fields"
  );

  // Codex: CODEX_SANDBOX without thread id -> refuse; CODEX_SESSION_ID fallback -> attach without optional fields
  const cxMiss = decideConnectCaller({ env: { CODEX_SANDBOX: "1" }, cwd: "/w", flags: {} });
  const cxSess = decideConnectCaller({ env: { CODEX_SESSION_ID: "s-cx" }, cwd: "/w", flags: {} });
  assert(
    cxMiss.kind === "refuse" &&
      cxMiss.agent === "codex" &&
      cxMiss.error.includes("CODEX_THREAD_ID") &&
      cxSess.kind === "attach" &&
      cxSess.target.sessionId === "s-cx" &&
      !("codexHome" in cxSess.target) &&
      !("pid" in cxSess.target),
    "codex refusal & minimal CODEX_SESSION_ID fallback"
  );

  // Claude Code: missing id/pid (including 0, -5, 1.5!) -> refuse; always the waiter, with its process when known!
  const clMiss0 = decideConnectCaller({ env: { CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_PID: "0" }, cwd: "/w", flags: {} });
  const clMissNeg = decideConnectCaller({ env: { CLAUDECODE: "1", CLAUDE_PID: "-5" }, cwd: "/w", flags: {} });
  const clMissFloat = decideConnectCaller({ env: { CLAUDECODE: "1", CLAUDE_PID: "1.5" }, cwd: "/w", flags: {} });
  const clProc = decideConnectCaller({
    env: { CLAUDECODE: "1", HC_TERMINAL_ID: "h2", HC_TERMINAL_SOCKET: "/h2.sock", CLAUDE_PID: "99", CLAUDE_CONFIG_DIR: "/cl" },
    cwd: "/w",
    flags: {},
    startedAt: () => "then",
  });
  const clWait = decideConnectCaller({
    env: { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "cs-only", CLAUDE_PID: "0" },
    cwd: "/w",
    flags: {},
  });
  const clEnvPid = decideConnectCaller({
    env: { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "cs-pid", CLAUDE_PID: "4321" },
    cwd: "/w",
    flags: {},
  });
  assert(
    clMiss0.kind === "refuse" &&
      clMiss0.error.includes("CLAUDE_CODE_SESSION_ID") &&
      clMissNeg.kind === "refuse" &&
      clMissFloat.kind === "refuse" &&
      clProc.kind === "attach" &&
      clProc.target.delivery === "waiter" &&
      clProc.target.sessionId === "pid-99" &&
      clProc.target.pid === 99 &&
      clProc.target.pidStartedAt === "then" &&
      clProc.target.claudeHome === "/cl" &&
      Object.keys(clProc.target).sort().join() === "agent,claudeHome,cwd,delivery,label,pid,pidStartedAt,sessionId" &&
      clEnvPid.kind === "attach" &&
      clEnvPid.target.pid === 4321 &&
      !("pidStartedAt" in clEnvPid.target) &&
      clWait.kind === "attach" &&
      clWait.target.delivery === "waiter" &&
      clWait.target.sessionId === "cs-only" &&
      !("claudeHome" in clWait.target) &&
      !("pid" in clWait.target),
    "claude-code refusal (pid 0/-5/1.5), its process by CLAUDE_PID, no terminal's fields, and minimal waiter"
  );

  // ================================================================ 3. transcript path discovery
  await withTempDir("erga-detect-paths-", async (home) => {
    assert(encodeClaudeProjectDir("/a/b_c.d-e") === "-a-b-c-d-e", "encodeClaudeProjectDir");
    const clHome = join(home, "cl");
    const cwdDir = join(home, "work");
    mkdirSync(cwdDir, { recursive: true });
    const encCwd = encodeClaudeProjectDir(cwdDir);
    const projCwd = join(clHome, "projects", encCwd);
    const projOtherA = join(clHome, "projects", "000-other");
    const projOtherZ = join(clHome, "projects", "zzz-other");
    mkdirSync(projCwd, { recursive: true });
    mkdirSync(projOtherA, { recursive: true });
    mkdirSync(projOtherZ, { recursive: true });
    writeFileSync(join(clHome, "projects", "stray-file.txt"), "not a dir");

    // Real sessionId in cwd beats duplicates in EVERY other project dir regardless of readdir order (kills L339!)
    const pCwd = join(projCwd, "s-in-cwd.jsonl");
    const pOther = join(projOtherZ, "s-in-other.jsonl");
    writeFileSync(pCwd, "");
    writeFileSync(join(projOtherA, "s-in-cwd.jsonl"), "");
    writeFileSync(join(projOtherZ, "s-in-cwd.jsonl"), "");
    writeFileSync(pOther, "");
    assert(
      findClaudeTranscript("s-in-cwd", cwdDir, clHome) === pCwd &&
        findClaudeTranscript("s-in-other", cwdDir, clHome) === pOther &&
        findClaudeTranscript("s-future", cwdDir, clHome) === join(projCwd, "s-future.jsonl") &&
        findClaudeTranscript("s-future", "", clHome) === null &&
        findClaudeTranscript("pid-1", join(home, "no-such-cwd"), clHome) === null,
      "findClaudeTranscript real sessionId paths & missing project dir -> null"
    );
    // pid-* fallback picks newest .jsonl by mtime; use actual readdirSync order so first two tie (kills > -> >=) and last is older (kills if(true)!)
    writeFileSync(join(projCwd, "a-new.jsonl"), "");
    writeFileSync(join(projCwd, "z-old.jsonl"), "");
    writeFileSync(join(projCwd, "ignore.txt"), "");
    const jsonls = readdirSync(projCwd).filter((n) => n.endsWith(".jsonl"));
    utimesSync(join(projCwd, jsonls[0]!), 200, 200);
    utimesSync(join(projCwd, jsonls[1]!), 200, 200);
    utimesSync(join(projCwd, jsonls[2]!), 100, 100);
    assert(findClaudeTranscript("pid-1", cwdDir, clHome) === join(projCwd, jsonls[0]!), "pid-* picks first max-mtime jsonl");

    // findAntigravityTranscript: empty -> null, compact fallback, full preferred, future full path
    const agyApp = join(home, "agy");
    assert(findAntigravityTranscript("", agyApp) === null, "empty agy id -> null");
    const agyLogs = join(agyApp, "brain", "c1", ".system_generated", "logs");
    assert(findAntigravityTranscript("c1", agyApp) === join(agyLogs, "transcript_full.jsonl"), "future full path");
    mkdirSync(agyLogs, { recursive: true });
    writeFileSync(join(agyLogs, "transcript.jsonl"), "");
    assert(findAntigravityTranscript("c1", agyApp) === join(agyLogs, "transcript.jsonl"), "compact fallback");
    writeFileSync(join(agyLogs, "transcript_full.jsonl"), "");
    assert(findAntigravityTranscript("c1", agyApp) === join(agyLogs, "transcript_full.jsonl"), "full preferred over compact");

    // resolveTranscriptPath: explicit override + the two agents with a transcript; Codex has none
    assert(
      resolveTranscriptPath({ ...plainT, transcriptPath: "/explicit.jsonl" }) === "/explicit.jsonl" &&
        resolveTranscriptPath({ ...plainT, sessionId: "s-in-cwd", cwd: cwdDir, claudeHome: clHome }) === pCwd &&
        resolveTranscriptPath({ ...secretT, sessionId: "c1", appDataDir: agyApp }) === join(agyLogs, "transcript_full.jsonl") &&
        resolveTranscriptPath({ ...plainT, agent: "codex", delivery: "codex", sessionId: "th1", codexHome: home }) === null,
      "resolveTranscriptPath dispatches explicit + Claude Code + Antigravity, and none for Codex"
    );
  });

  // ================================================================ 4. driver.ts pure waiterStep edge checks, helpers & defaultAttachIO
  const wsDetIdle = waiterStep(INITIAL_WAITER_STATE, { on: "detach" });
  const wsDetPrompt = waiterStep(wsDetIdle.state, { on: "prompt", item: { text: "t", rawText: "t" } });
  const wsDetWait = waiterStep(wsDetIdle.state, { on: "wait_start" });
  const wsWait1 = waiterStep(INITIAL_WAITER_STATE, { on: "wait_start" });
  const wsDeliv = waiterStep(wsWait1.state, { on: "prompt", item: { text: "a", rawText: "a" } });
  const wsQ1 = waiterStep(INITIAL_WAITER_STATE, { on: "prompt", item: { text: "b", rawText: "b" } });
  const wsDrain = waiterStep(wsQ1.state, { on: "wait_start" });
  assert(
    wsDetIdle.effect === null &&
      wsDetPrompt.effect === null &&
      wsDetWait.effect?.do === "resolve_detached" &&
      wsDeliv.state.at === "open" &&
      wsDeliv.state.waiting === false &&
      wsDeliv.effect?.do === "deliver" &&
      wsDrain.state.at === "open" &&
      wsDrain.state.waiting === false &&
      wsDrain.effect?.do === "deliver",
    "waiterStep exact state & effect invariants"
  );

  assert(
    formatPanePrompt({ rawText: "  hello  " }) === "[erga-pane] hello" &&
      formatPanePrompt({ rawText: "   " }) === "[erga-pane]" &&
      formatPanePrompt({
        rawText: "look",
        attachments: [{ name: "a.txt", type: "text/plain", kind: "text", data: "x" }],
      }) === "[erga-pane] look\n\nAttached file a.txt:\nx",
    "formatPanePrompt trims body, handles blank, appends attachment notes"
  );

  // checkLiveAntigravityState (missing either lsAddress or csrfToken returns gone WITHOUT fetching!)
  let agyStateMode: "running" | "idle" | "500" | "throw" = "running";
  let lastFetchReq: { url: string; init?: RequestInit } | null = null;
  let agyFetches = 0;
  await withFetchStub(
    (input, init) => {
      agyFetches++;
      lastFetchReq = { url: String(input), init };
      if (agyStateMode === "throw") throw new Error("net");
      if (agyStateMode === "500") return Response.json({ state: { runState: "RUN_STATE_RUNNING" } }, { status: 500 });
      return Response.json({ state: { runState: agyStateMode === "running" ? "RUN_STATE_RUNNING" : "RUN_STATE_IDLE" } });
    },
    async () => {
      assert(
        (await checkLiveAntigravityState({ sessionId: "s", lsAddress: "127.0.0.1:8" })) === "gone" &&
          (await checkLiveAntigravityState({ sessionId: "s", csrfToken: "tok" })) === "gone" &&
          agyFetches === 0,
        "missing lsAddress or csrfToken returns gone without fetching"
      );
      const tA = { lsAddress: "127.0.0.1:8", csrfToken: "c-tok", sessionId: "conv-9" };
      assert((await checkLiveAntigravityState(tA)) === "running", "RUN_STATE_RUNNING -> running");
      const hdrs = new Headers(lastFetchReq!.init?.headers);
      assert(
        lastFetchReq!.url === "http://127.0.0.1:8/product.v1.ConversationService/GetConversation" &&
          lastFetchReq!.init?.method === "POST" &&
          hdrs.get("content-type") === "application/json" &&
          hdrs.get("connect-protocol-version") === "1" &&
          hdrs.get("x-antigravity-csrf-token") === "c-tok" &&
          lastFetchReq!.init?.body === JSON.stringify({ conversationId: "conv-9" }),
        "checkLiveAntigravityState sends exact ConnectRPC request"
      );
      agyStateMode = "idle";
      assert((await checkLiveAntigravityState(tA)) === "idle", "other state -> idle");
      agyStateMode = "500";
      assert((await checkLiveAntigravityState(tA)) === "gone", "non-OK -> gone even with JSON body");
      agyStateMode = "throw";
      assert((await checkLiveAntigravityState(tA)) === "gone", "fetch throw -> gone");
    }
  );

  // defaultAttachIO sendAntigravity & runCliSend error priority (stderr > stdout > exit code)
  const cliCalls: {
    cmd: string[];
    opts: { cwd: string; env: Record<string, string>; stdin?: string; stdout?: string; stderr?: string };
  }[] = [];
  let cliRes = { code: 0, stdout: "", stderr: "" };
  await withEnv({ AGY_BIN: "/env/agy", HC_TERMINAL_ID: "strip" }, async () => {
    await withSpawnStub(
      ((cmd: string[], opts: { cwd: string; env: Record<string, string>; stdin?: string; stdout?: string; stderr?: string }) => {
        cliCalls.push({ cmd: [...cmd], opts });
        return {
          stdout: new Blob([cliRes.stdout]).stream(),
          stderr: new Blob([cliRes.stderr]).stream(),
          exited: Promise.resolve(cliRes.code),
        };
      }) as unknown as typeof Bun.spawn,
      async () => {
        const agyT = { ...secretT, lsAddress: "127.0.0.1:7", csrfToken: "tok" };
        await defaultAttachIO.sendAntigravity({ ...agyT, agyBin: "/custom/agy" }, "yo");
        assert(
          JSON.stringify(cliCalls[0]!.cmd) ===
            JSON.stringify(["/custom/agy", "agentapi", "send-message", "--title", "Erga pane", "s", "yo"]) &&
            cliCalls[0]!.opts.stdin === "ignore" &&
            cliCalls[0]!.opts.stdout === "pipe" &&
            cliCalls[0]!.opts.stderr === "pipe" &&
            cliCalls[0]!.opts.cwd === "/w" &&
            cliCalls[0]!.opts.env.ANTIGRAVITY_LS_ADDRESS === "127.0.0.1:7" &&
            cliCalls[0]!.opts.env.ANTIGRAVITY_CSRF_TOKEN === "tok" &&
            !("HC_TERMINAL_ID" in cliCalls[0]!.opts.env),
          "sendAntigravity custom bin, exact stdio & env"
        );
        let missAgyErr = "";
        try {
          await defaultAttachIO.sendAntigravity({ ...secretT, lsAddress: undefined }, "yo");
        } catch (e) {
          missAgyErr = e instanceof Error ? e.message : String(e);
        }
        assert(missAgyErr === "Missing Antigravity LS address or CSRF token." && cliCalls.length === 1, "sendAntigravity missing creds");
        // runCliSend non-zero exit: stderr > stdout > exit code fallback
        const catchSend = async () => {
          try {
            await defaultAttachIO.sendAntigravity(agyT, "x");
            return "";
          } catch (e) {
            return e instanceof Error ? e.message : String(e);
          }
        };
        cliRes = { code: 2, stdout: "out", stderr: "err-detail" };
        assert((await catchSend()) === "err-detail" && cliCalls.at(-1)!.cmd[0] === "/env/agy", "runCliSend prefers stderr");
        cliRes = { code: 2, stdout: "out-detail", stderr: "" };
        assert((await catchSend()) === "out-detail", "runCliSend falls back to stdout");
        cliRes = { code: 7, stdout: "", stderr: "" };
        assert((await catchSend()) === "/env/agy exited with code 7", "runCliSend falls back to exit code");
      }
    );
  });

  // ================================================================ 5. LiveAttachedHandle lifecycle
  await withTempDir("erga-attach-handle-", async (dir) => {
    await withControlledTimers(async (timers) => {
      await withIntervals(async (iv) => {
        const vw = createVirtualWatcher();
        const sent: string[] = [];
        let failDelivery = false;
        let agyCheck: "running" | "idle" | "gone" = "idle";
        let pidAlive = true;
        const io: AttachIO = {
          sendAntigravity: async (t, text) => {
            if (failDelivery) throw new Error("agy-down");
            sent.push(`agy:${t.sessionId}:${text}`);
          },
          checkAntigravity: async () => agyCheck,
          isPidAlive: () => pidAlive,
          pidStartedAt: () => "then",
        };

        const mkHandle = (
          t: Partial<AttachTarget> & { delivery: AttachTarget["delivery"]; sessionId: string },
          o: Parameters<typeof createAttachedHandle>[1] = {}
        ) =>
          createAttachedHandle(
            { agent: "claude-code", cwd: dir, label: t.sessionId, transcriptPath: join(dir, `${t.sessionId}.jsonl`), ...t },
            { io, pollMs: 10_000, livenessMs: 0, watch: vw.watch, ...o }
          );

        // (a0) Default opts (pollMs:250, livenessMs:3000, waiterWarnMs:4000) & livenessMs:0 (no liveness interval) & close() clears timers/intervals!
        const hDef = createAttachedHandle(
          { agent: "claude-code", delivery: "waiter", sessionId: "def", cwd: dir, label: "D", transcriptPath: join(dir, "def.jsonl") },
          { io, watch: vw.watch }
        );
        assert(iv.delays().includes(250) && iv.delays().includes(3000), "default pollMs=250 and livenessMs=3000");
        await hDef.prompt({ text: "x", rawText: "x" });
        assert(timers.delays().includes(4000), "default waiterWarnMs=4000");
        await hDef.close();
        assert(timers.count() === 0 && iv.count() === 0, "close clears tailer, liveness, and waiterWarn timers");

        // (a) Waiter delivery: attached:true, waiterWarnMs (dedup + with & without connectionId), immediate live delivery, waitNext replace/abort/timeout/detach (all bounded by settleFast!), closed guards!
        const hWait = mkHandle({ delivery: "waiter", sessionId: "ws1", label: "W" }, { waiterWarnMs: 50, connectionId: "cid-1" });
        assert(iv.delays().length === 1 && iv.delays()[0] === 10_000, "livenessMs:0 registers no liveness timer");
        const wEvs: DriverEvent[] = [];
        hWait.onEvent((e) => wEvs.push(e));
        assert(
          hWait.attached === true && (await hWait.answer("x", true)) === false && hWait.sessionId === "ws1",
          "attached:true, answer:false, sessionId"
        );
        await hWait.prompt({ text: "wrapped", rawText: "first-w" });
        await hWait.prompt({ text: "wrapped2", rawText: "second-w" });
        assert(timers.delays().filter((d) => d === 50).length === 1, "waiterWarnMs scheduled only once across 2 queued prompts");
        timers.fireAll();
        assert(
          wEvs.some((e) => e.t === "thinking" && e.delta.includes("erga-bridge wait cid-1")),
          "waiterWarn fires thinking hint with connectionId"
        );
        // Drains both queued prompts with ok:true
        const w1 = await hWait.waitNext();
        const w2 = await hWait.waitNext();
        assert(
          w1.ok === true &&
            w1.kind === "prompt" &&
            w1.rawText === "first-w" &&
            w2.ok === true &&
            w2.kind === "prompt" &&
            w2.rawText === "second-w",
          "waitNext drains FIFO with ok:true"
        );
        // Live immediate delivery to an active waiter with signal+timeoutMs cleans up timer & abort listener so firing old timer/signal does NOT cancel a later waiter!
        const timersBeforeLive = timers.count();
        const pLiveZero = hWait.waitNext({ timeoutMs: 0 });
        assert(timers.count() === timersBeforeLive, "timeoutMs:0 schedules no timer");
        await hWait.prompt({ text: "wrapped3", rawText: "live-3" });
        const liveW = await settleFast(pLiveZero, "live wait delivery");
        assert(
          liveW.ok && liveW.value.ok === true && liveW.value.kind === "prompt" && liveW.value.rawText === "live-3",
          "prompt delivers immediately to active waiter"
        );
        const oldAc = new AbortController();
        const pClean = hWait.waitNext({ signal: oldAc.signal, timeoutMs: 99 });
        await hWait.prompt({ text: "wrapped4", rawText: "live-4" });
        const rClean = await settleFast(pClean, "cleaned waiter");
        assert(rClean.ok && rClean.value.kind === "prompt", "waiter resolved before timeout/abort");
        const pNext = hWait.waitNext({ timeoutMs: -5 });
        timers.fireAll(); // old 99ms timer was cleared (would cancel pNext if not!) & timeoutMs:-5 scheduled nothing!
        oldAc.abort(); // old abort listener was removed (would cancel pNext if not!)
        await hWait.prompt({ text: "wrapped5", rawText: "live-5" });
        const rNext = await settleFast(pNext, "next waiter survives old timer and abort");
        assert(
          rNext.ok && rNext.value.kind === "prompt" && rNext.value.rawText === "live-5",
          "resolved waiter clears timeout & abort listener without poisoning next waiter"
        );
        // Pre-aborted signal returns ok:true timeout immediately
        const preAc = new AbortController();
        preAc.abort();
        const preRes = await hWait.waitNext({ signal: preAc.signal });
        assert(preRes.ok === true && preRes.kind === "timeout", "pre-aborted waitNext returns ok:true timeout");
        // Replacing stale waiter resolves first with ok:true replaced, mid-wait abort resolves second with ok:true timeout
        const pStale = hWait.waitNext({ timeoutMs: 500 });
        const midAc = new AbortController();
        const pMid = hWait.waitNext({ signal: midAc.signal });
        const rStale = await settleFast(pStale, "stale waiter");
        assert(rStale.ok && rStale.value.ok === true && rStale.value.kind === "replaced", "new waiter ends the stale waiter as replaced");
        midAc.abort();
        const rMid = await settleFast(pMid, "mid-wait abort");
        assert(rMid.ok && rMid.value.ok === true && rMid.value.kind === "timeout", "mid-wait abort resolves with timeout");
        // Timeout fires via timer
        const pTo = hWait.waitNext({ timeoutMs: 120 });
        timers.fireAll();
        const rTo = await settleFast(pTo, "waitNext timeoutMs");
        assert(rTo.ok && rTo.value.ok === true && rTo.value.kind === "timeout", "waitNext timeoutMs resolves with timeout");
        // Active waiter resolved with ok:true detached on close(); onClose unsub works!
        let wClosed = 0;
        let wUnsubbed = 0;
        const uC = hWait.onClose(() => wUnsubbed++);
        uC();
        hWait.onClose(() => wClosed++);
        const pDet = hWait.waitNext();
        await hWait.close();
        await hWait.close();
        const rDet = await settleFast(pDet, "waiter detach on close");
        const rClosedW = await hWait.waitNext();
        assert(
          rDet.ok &&
            rDet.value.ok === true &&
            rDet.value.kind === "detached" &&
            wClosed === 1 &&
            wUnsubbed === 0 &&
            rClosedW.ok === true &&
            rClosedW.kind === "detached",
          "close resolves waiter ok:true detached & fires onClose once"
        );
        // Closed guards on prompt, notify, explicitReply
        let closedPromptErr = "";
        try {
          await hWait.prompt({ text: "x" });
        } catch (e) {
          closedPromptErr = e instanceof Error ? e.message : String(e);
        }
        const evLenClosed = wEvs.length;
        await hWait.notify!("ignored");
        hWait.explicitReply("ignored");
        assert(closedPromptErr === "Attached session is closed." && wEvs.length === evLenClosed, "closed guards hold");

        // Waiter without connectionId formats `erga-bridge wait` cleanly (no "undefined"!), and waitNext cancels warn timer!
        const hWaitNoId = mkHandle({ delivery: "waiter", sessionId: "ws2", label: "W2" }, { waiterWarnMs: 60 });
        const w2Evs: DriverEvent[] = [];
        hWaitNoId.onEvent((e) => w2Evs.push(e));
        await hWaitNoId.prompt({ text: "a", rawText: "a" });
        await hWaitNoId.waitNext(); // clears 60ms warn timer!
        timers.fireAll();
        assert(!w2Evs.some((e) => e.t === "thinking"), "waitNext clears pending waiterWarn timer");
        await hWaitNoId.prompt({ text: "b", rawText: "b" });
        timers.fireAll();
        assert(
          w2Evs.some((e) => e.t === "thinking" && e.delta.includes("`erga-bridge wait`")),
          "waiterWarn without connectionId omits id"
        );
        await hWaitNoId.close();

        // (b) A delivery that fails: logged, an error in the pane, the turn finished; then the agent is asked whether it lives!
        const agyLogs: string[] = [];
        const hFail = mkHandle(
          { agent: "antigravity", delivery: "antigravity", sessionId: "af", label: "AF" },
          { log: (l) => agyLogs.push(l) }
        );
        const failEvs: DriverEvent[] = [];
        hFail.onEvent((e) => failEvs.push(e));
        await hFail.notify!("[erga] notice");
        assert(sent.includes("agy:af:[erga] notice"), "notify delivers raw text without pane tag");
        failDelivery = true;
        await hFail.prompt({ text: "f1" });
        assert(
          failEvs.some((e) => e.t === "error" && e.text === "Could not deliver message to AF: agy-down") &&
            failEvs.some((e) => e.t === "turn_done") &&
            agyLogs.some((l) => l.includes("attach prompt delivery failed (antigravity)")) &&
            hFail.closed === false,
          "a failed delivery logs, emits error, and finishes turn"
        );
        agyCheck = "gone";
        await hFail.prompt({ text: "f2" });
        assert((hFail as { closed: boolean }).closed === true, "a failed delivery to an Antigravity that is gone closes handle");
        agyCheck = "idle";
        const sentBeforeClosedNotify = sent.length;
        failDelivery = false;
        await hFail.notify!("must-not-send");
        assert(sent.length === sentBeforeClosedNotify, "notify on closed handle does not send");

        // Delivery non-Error rejection formats String(e), Error formats e.message (without "Error: ")
        const hNonErr = mkHandle(
          { agent: "antigravity", delivery: "antigravity", sessionId: "ne", label: "NE" },
          {
            io: {
              ...io,
              sendAntigravity: async () => {
                throw "raw-string-boom";
              },
            },
          }
        );
        const neEvs: DriverEvent[] = [];
        hNonErr.onEvent((e) => neEvs.push(e));
        await hNonErr.prompt({ text: "hi" });
        assert(
          neEvs.some((e) => e.t === "error" && e.text === "Could not deliver message to NE: raw-string-boom"),
          `non-Error rejection uses String(e): ${JSON.stringify(neEvs)}`
        );
        await hNonErr.close();

        // (c) Antigravity delivery + checkAlive 2 consecutive idle checks (plus race where tailer.poke() already finished turn!) + in-flight close guards!
        const hAgy = mkHandle({ agent: "antigravity", delivery: "antigravity", sessionId: "a1", label: "Agy" });
        const agyEvs: DriverEvent[] = [];
        hAgy.onEvent((e) => agyEvs.push(e));
        await hAgy.prompt({ text: "hi-agy" });
        assert(sent.includes("agy:a1:[erga-pane] hi-agy"), "antigravity delivery called");
        await hAgy.close();

        // Test checkAlive interval on Antigravity (running resets idleChecks; 2 consecutive idle finishes turn; poke-completes-first skips duplicate turn_done; gone closes; in-flight & post-close guards!) AND Claude Code's dead pid!
        const a2Path = join(dir, "a2.jsonl");
        writeFileSync(a2Path, "");
        const hAgyLive = mkHandle(
          { agent: "antigravity", delivery: "antigravity", sessionId: "a2", label: "Agy2", transcriptPath: a2Path },
          { livenessMs: 77 }
        );
        const a2Evs: DriverEvent[] = [];
        hAgyLive.onEvent((e) => a2Evs.push(e));
        await hAgyLive.prompt({ text: "run-agy" });
        agyCheck = "idle";
        iv.fire(77); // idleChecks = 1
        await flushTurns(3);
        agyCheck = "running";
        iv.fire(77); // resets idleChecks = 0!
        await flushTurns(3);
        agyCheck = "idle";
        iv.fire(77); // idleChecks = 1 (still busy!)
        await flushTurns(3);
        assert(!a2Evs.some((e) => e.t === "turn_done"), "single idle check after running does not finish turn");
        iv.fire(77); // idleChecks = 2 -> pokes tailer & finishes turn!
        await flushTurns(3);
        const isClosed = (h: { closed: boolean }) => h.closed;
        assert(a2Evs.filter((e) => e.t === "turn_done").length === 1 && !isClosed(hAgyLive), "2 consecutive idle checks finish turn");
        // Second turn where transcript PLANNER_RESPONSE finishes turn during tailer.poke() -> NO duplicate turn_done (kills L427!)
        await hAgyLive.prompt({ text: "run-agy-2" });
        iv.fire(77); // idleChecks = 1
        await flushTurns(3);
        writeFileSync(a2Path, `${JSON.stringify({ step_index: 99, status: "DONE", type: "PLANNER_RESPONSE", content: "via-poke" })}\n`);
        iv.fire(77); // idleChecks = 2 -> poke() reads PLANNER_RESPONSE & clears busy -> no second turn_done!
        await flushTurns(3);
        assert(
          a2Evs.filter((e) => e.t === "turn_done").length === 2 && a2Evs.some((e) => e.t === "text" && e.delta === "via-poke"),
          `poke finishing turn skips duplicate idle_check finishTurn: ${JSON.stringify(a2Evs)}`
        );
        agyCheck = "gone";
        iv.fire(77);
        await flushTurns(3);
        assert(isClosed(hAgyLive) === true, "antigravity gone closes handle");

        // Post-close & in-flight checkAlive guards
        let pidChecks = 0;
        const hMidPid = mkHandle(
          { delivery: "waiter", sessionId: "mp", label: "MP", pid: 4444 },
          { io: { ...io, isPidAlive: () => (pidChecks++, false) }, livenessMs: 91 }
        );
        const pidCb = iv.grab(91)!;
        await hMidPid.close();
        pidCb(); // already closed -> must NOT ask about the process!
        assert(pidChecks === 0, "a closed handle asks about no process");

        let resolveSlowAgy!: (v: "running" | "idle" | "gone") => void;
        let slowPhase = 0;
        const hMidAgy = mkHandle(
          { agent: "antigravity", delivery: "antigravity", sessionId: "ma", label: "MA" },
          {
            io: {
              ...io,
              checkAntigravity: () => (++slowPhase === 1 ? Promise.resolve("idle") : new Promise((r) => (resolveSlowAgy = r))),
            },
            livenessMs: 92,
          }
        );
        await hMidAgy.prompt({ text: "go" });
        const maEvs: DriverEvent[] = [];
        hMidAgy.onEvent((e) => maEvs.push(e));
        const agyCb = iv.grab(92)!;
        agyCb(); // idleChecks = 1
        await flushTurns(2);
        agyCb(); // 2nd check in-flight!
        await hMidAgy.close();
        resolveSlowAgy("idle");
        await flushTurns(2);
        assert(maEvs.length === 0, "close during 2nd in-flight checkAntigravity suppresses idle_check turn_done");

        // Claude Code: its own process gone closes the handle; one with no process on record is never closed by the check!
        pidAlive = true;
        const hCc = mkHandle({ delivery: "waiter", sessionId: "cc1", label: "Cc", pid: 4444 }, { livenessMs: 88 });
        const hNoPid = mkHandle({ delivery: "waiter", sessionId: "cc2", label: "Cc2" }, { livenessMs: 88 });
        iv.fire(88);
        await flushTurns(2);
        assert(!isClosed(hCc), "live pid keeps handle open");
        pidAlive = false;
        iv.fire(88);
        await flushTurns(2);
        assert(isClosed(hCc) === true && !isClosed(hNoPid), "dead pid closes handle");
        await hNoPid.close();
      });
    });
  });
}
