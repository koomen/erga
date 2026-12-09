// Check-on-save, flicker hold, runtime problem push to bridge, and editor popup hold inside tests/e2e/agent/tools.e2e.ts.
import { mkdtempSync, readFileSync, rmSync, writeFileSync, type watch } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ErgaBridgeClient } from "../../../bridge/core/bridge-client";
import { PROBLEMS_FILE, type BridgeProblemsFile } from "../../../bridge/core/problems";
import { YjsDiskSync } from "../../../bridge/core/yjs-sync";
import type { ToBridge } from "../../../contracts/bridge/protocol";
import { expect, until, type Server, type Tab } from "../helpers/fixtures";
import { person } from "./panel";

export async function runAgentPageProblemsChecks(tab: Tab, s: Server, login: string): Promise<void> {
  const owner = await person(s, login);
  const t = await owner.tools();
  const doc = await t.create({
    title: "Problems E2E",
    files: {
      "index.html": '<!doctype html><html><body><h1>Demo</h1><script src="app.js"></script></body></html>',
      "app.js": "window.__ok = 0;\n",
    },
  });
  const d = t.on(doc.id);

  // 1. Check on save via MCP / tools API returns syntax error immediately without blocking the save.
  const badEdit = await d.ok("edit", { path: "app.js", edits: [{ oldText: "window.__ok = 0;", newText: "foo(const a = 1);" }] });
  expect(badEdit.text).toContain("1 problem in app.js:");
  expect(badEdit.text).toContain("SyntaxError: Unexpected token 'const'");
  // Restore clean app.js before opening editor.
  await d.ok("write", { path: "app.js", content: "window.__ok = 1;\n" });

  // 2. Open the document in a real editor tab and mount + attach a bridge client in parallel.
  const p = tab.page;
  tab.strict = false;
  const editorReady = () =>
    p
      .evaluate(() => ["erga-editor-ready", "erga-editing", "erga-listening"].every((c) => document.body.classList.contains(c)))
      .catch(() => false);
  const alertsView = () =>
    p.evaluate(() => {
      const card = document.querySelector("#alerts .alerts-card");
      const titles = [...document.querySelectorAll("#alerts .alert-title")].map((el) => el.textContent ?? "");
      return { shown: !!card && getComputedStyle(card).display != "none" && titles.length > 0, titles };
    });

  const syncRoot = mkdtempSync(join(tmpdir(), "erga-prob-e2e-"));
  const syncDir = join(syncRoot, "doc");
  const bridgeMsgs: ToBridge[] = [];
  const localNotices: string[] = [];
  const sync = new YjsDiskSync({
    origin: s.root,
    docId: doc.id,
    dir: syncDir,
    base: join(syncRoot, "synced"),
    token: async () => t.token,
    onCodeProblem: (notice) => localNotices.push(notice),
    watch: (() => ({ close() {} })) as unknown as typeof watch,
    problemHoldMs: 900,
    pollEveryMs: 40,
  });
  const bridge = new ErgaBridgeClient({
    origin: s.root,
    id: "prob-e2e-bridge",
    agent: "claude-code",
    label: "Claude Code (e2e)",
    version: "dev",
    attached: true,
    token: async () => t.token,
    onMessage: (m) => {
      bridgeMsgs.push(m);
      if (m.type == "problem") void sync.recordRuntimeProblem(m);
    },
  });
  const probFile = join(syncDir, PROBLEMS_FILE);
  const readProb = () => JSON.parse(readFileSync(probFile, "utf8")) as BridgeProblemsFile;
  const reloadFrame = async () => {
    const prev = await p.evaluate(() => (document.getElementById("frame") as HTMLIFrameElement).src);
    await p.evaluate(
      (q) => (window as unknown as { ergaFrames: { reload(q?: string): void } }).ergaFrames.reload(q),
      `?erga-v=${Date.now()}`
    );
    await until(
      () => p.evaluate((old) => (document.getElementById("frame") as HTMLIFrameElement)?.src != old, prev).catch(() => false),
      5_000,
      "frame swapped"
    );
  };

  try {
    await Promise.all([
      (async () => {
        await p.setViewportSize({ width: 1200, height: 800 });
        await p.addInitScript(() => {
          if (window.top == window) (window as unknown as { __ergaTimescale?: number }).__ergaTimescale = 0.3;
        });
        await p.goto(`${s.root}${doc.address}?user=${owner.login}&edit`);
        await until(editorReady, 10_000, "editor ready");
      })(),
      sync.start(),
      bridge.start(),
    ]);
    bridge.bind(doc.id, { label: "Claude Code (e2e)", attached: true });

    // 3. Half-written flicker: broken save + browser hit, fixed within the 3 s hold -> NO popup and NO bridge message.
    writeFileSync(join(syncDir, "app.js"), "flickerCall(const x = 1);\n");
    await sync.flush();
    await until(() => readProb().problems.some((x) => x.path == "app.js"), 3_000, "flicker syntax error in .erga-problems.json");
    await reloadFrame();
    expect((await alertsView()).shown, "popup held back during agent save").toBe(false);

    // Fix within the 3 s hold -> clears .erga-problems.json and cancels held popup + bridge notification.
    writeFileSync(join(syncDir, "app.js"), "window.__ok = 2;\n");
    await sync.flush();
    await until(() => readProb().problems.length == 0, 3_000, "fixing save clears flicker from .erga-problems.json");

    // 4. Persistent breakage: broken script left unfixed past the 3 s hold -> bridge gets notice AND editor popup shows.
    writeFileSync(join(syncDir, "app.js"), "realBreak(const y = 2);\n");
    await sync.flush();
    await until(
      () => readProb().problems.some((x) => x.path == "app.js" && x.line == 1),
      3_000,
      "real syntax error in .erga-problems.json"
    );
    await reloadFrame();

    await until(
      () => bridgeMsgs.some((m) => m.type == "problem" && m.path == "app.js") && localNotices.some((n) => n.includes("app.js:1")),
      8_000,
      "bridge receives problem after 3 s hold"
    );
    await expect.poll(async () => (await alertsView()).titles, { timeout: 6_000 }).toEqual(["The page's script hit an error"]);
    // Only the persistent breakage was delivered; the earlier flicker produced zero notices.
    expect(bridgeMsgs.filter((m) => m.type == "problem").length).toBe(1);
    expect(localNotices.length).toBe(1);
    expect(localNotices[0]).toMatch(/^\[erga\] app\.js:1 SyntaxError: Unexpected token 'const' \(after your save at .+\)$/);

    // 5. Fixing save clears `.erga-problems.json`.
    writeFileSync(join(syncDir, "app.js"), "window.__ok = 3;\n");
    await sync.flush();
    await until(() => readProb().problems.length == 0, 3_000, "final fix clears .erga-problems.json");
  } finally {
    bridge.stop();
    await sync.stop();
    rmSync(syncRoot, { recursive: true, force: true });
  }
}
