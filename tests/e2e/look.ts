#!/usr/bin/env bun
// bun run look: opens a document in the editor in headless Chromium, presses keys as a person would, then saves a
// screenshot and prints the visible snapshot (tests/e2e/helpers/visible.ts). The way to see a change as a person does.

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { chromium } from "playwright-core";
import { openEditor } from "./helpers/editor";
import { ROOT } from "./helpers/env";
import * as Effect from "effect/Effect";
import { writeLook } from "../../deploy/deployer/control";
import { writeSpec } from "../../deploy/deployer/instance";
import { deployerSql } from "./helpers/deployer";
import { killTree } from "../../dev/workflow/pid";
import { copyFixture, startServer, type Server } from "./helpers/server";

const HELP = `bun run look [--doc <fixture | file.html | folder>] [--out <file.png>] [--source] [--latency <ms>] [--keep | --stop] [step ...]
bun run look --view [--doc ...] [--out <file.png>] [tap:<selector> | type:<text> | <key> | shows:<selector>]...
                                                            the document as a reader sees it, with no editor
bun run look --path /documents [--out <file.png>] [tap:<selector> | type:<text> | <key> | shows:<selector>]...
                                                            a page of the server by its path, signed in
                                                            (/admin/deploy: a made-up instance, whose deployer holds
                                                            no token until a step pastes one)

Opens a copy of the document in the editor, clicks at the end of its first text block, runs the steps,
then saves a screenshot and prints the page as a person sees it: "|" is the caret, "[" "]" a selection.

  --doc     a folder of tests/e2e/fixtures (default: empty, one empty paragraph), or an HTML file or folder
  --out     where the screenshot goes (default: a new folder in .e2e/shots/ of this checkout)
  --width   the window's width in px (default 1100; a phone: 390), and --height (default 800)
  --dark    the browser asks for dark pages (prefers-color-scheme: dark)
  --touch   the browser is a phone's: a finger for a pointer (pointer: coarse), so the editor shows its row of
            tools at the window's bottom; use it with --width 390
  --real    the editor's timed behaviour at a person's speed (default: ten times faster, as in the journeys):
            the save mark's check stays its 3 s
  --source  print the page's body as HTML too
  --latency a network's delay between the tab and the room, each way: 120, or a range 60-180 (ms);
            a server left running with --keep has the delay it started with
  --keep    leave the dev server running, for the next look (a new server takes about 10 s)
  --stop    stop the server that --keep left running

Steps, one argument each, in order:
  type:<text>          types the text, a character at a time
  <key>                presses a key or combination: Enter, Tab, Shift+Tab, Backspace, ArrowUp, Home,
                       Shift+Enter, ControlOrMeta+z (undo), ControlOrMeta+Shift+z (redo), ...
  <key>*<n>            presses it n times: Backspace*3
  click:<selector>     clicks at the end of the element's text (a CSS selector in the page)
  below:<selector>     clicks in the empty space below the element (a CSS selector in the page)
  above:<selector>     clicks in the space between the element and the one before it (a heading after a demo, say)
  triple:<selector>    clicks three times in the element's text: the browser selects its block
  hover:<selector>     puts the pointer on the element's text, and gives a link's tooltip the time to show
  tap:<selector>       clicks a control of Erga's window around the page: tap:#btn-settings opens the settings
  bar:<selector>       clicks a control of the editor's own bar on the page (over a selection): bar:#type opens the type menu
  say:<text>           sends the text to the agent in its panel, and waits for the turn's end. The agent is the
                       scripted test model (agents/script-model.ts): "@script [steps]" in the text plays the steps.
                       (A server that --keep left running before a look with say: has no agent.)
  ask:<text>           sends the text to the agent, and does not wait: the screenshot shows the turn as it runs
                       (a script's last step with "delay": 20000 holds it). The look ends the turn afterwards (a new conversation).
  wait:<text>          waits until the page shows the text: an edit of the agent's, for example
  open:<fixture>       opens another document in the same tab, in the editor: a copy of that folder of tests/e2e/fixtures.
                       The same name opens the same copy again (the name of --doc: the first document). The agent's
                       panel is open there if it was open.
  shows:<selector>     waits until Erga's window around the page has an element that matches: shows:#save-state[data-at=error].
                       After 5 s with none, it says so and goes on.
  offline              the connection goes: the browser is offline, and each open socket closes. online: it is back.
  shot:<file.png>      a screenshot at this step, too

Example:
  bun run look 'type:Groceries' Enter 'type:- Milk' Enter 'type:Eggs' Enter Tab 'type:Brown'`;

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  if (i >= 0) args.splice(i, 1);
  return i >= 0;
};
const option = (name: string) => {
  const i = args.indexOf(name);
  return i < 0 ? undefined : args.splice(i, 2)[1];
};
if (flag("--help") || flag("-h")) {
  console.log(HELP);
  process.exit(0);
}

/** The kept server's record, one for each checkout. */
const KEPT = join(tmpdir(), `erga-look-${Bun.hash(ROOT).toString(36)}.json`);
type Kept = { pid: number; root: string; scratch: string; secret: string };
/** The kept server, if it still answers. */
const kept = async (): Promise<Kept | null> => {
  if (!existsSync(KEPT)) return null;
  const k = JSON.parse(readFileSync(KEPT, "utf8")) as Kept;
  if (
    await fetch(`${k.root}/documents`, { redirect: "manual", signal: AbortSignal.timeout(5000) }).then(
      (r) => r.ok,
      () => false
    )
  )
    return k;
  // Gone: its PID may be another process's by now, so nothing is killed.
  rmSync(k.scratch, { recursive: true, force: true });
  rmSync(KEPT, { force: true });
  return null;
};
const stopKept = (k: Kept) => {
  killTree(k.pid);
  rmSync(k.scratch, { recursive: true, force: true });
  rmSync(KEPT, { force: true });
};

if (flag("--stop")) {
  const k = await kept();
  if (k) stopKept(k);
  console.log(k ? `stopped the server at ${k.root} (pid ${k.pid})` : "no server was kept");
  process.exit(0);
}

const docArg = option("--doc") ?? "empty";
// In the checkout, not the system's temporary folder: an agent may read only its own worktree.
const shots = join(ROOT, ".e2e", "shots");
mkdirSync(shots, { recursive: true });
const out = resolve(option("--out") ?? join(mkdtempSync(join(shots, "look-")), "page.png"));
const latency = option("--latency");
const keep = flag("--keep"),
  source = flag("--source"),
  dark = flag("--dark"),
  touch = flag("--touch"),
  real = flag("--real"),
  view = flag("--view");
const pathArg = option("--path");
const viewport = { width: Number(option("--width")) || 1100, height: Number(option("--height")) || 800 };
const unknown = args.find((a) => a.startsWith("--"));
if (unknown) {
  console.error(`unknown option ${unknown}\n\n${HELP}`);
  process.exit(2);
}

// The document: a fixture's folder, or a file or folder of yours. A copy opens, so the steps never change the original.
const fixtureDir = join(ROOT, "tests/e2e/fixtures", docArg);
const path = existsSync(fixtureDir) ? fixtureDir : resolve(docArg);
if (!existsSync(path)) {
  console.error(`no fixture, file or folder ${docArg}\n\n${HELP}`);
  process.exit(2);
}
const isDir = statSync(path).isDirectory();

// The editor's files, built for the server (startServer runs it with ERGA_BUILT).
const built = spawnSync("bun", [join(ROOT, "client/build.ts")], { cwd: ROOT, stdio: ["ignore", "ignore", "inherit"] });
if (built.status != 0) process.exit(built.status ?? 1);

/** The server: the kept one, or a new one (kept, or stopped at the end, by its PID). */
let root: string, scratch: string, secret: string, stop: (() => void) | undefined;
/** The Deploy page (/admin/deploy), which shows a server's own deploys: the look gives the server made-up ones. */
const deployPage = !!pathArg?.startsWith("/admin/deploy");
const k = await kept();
if (k) ({ root, scratch, secret } = k);
else {
  // (With a say: step, or a step that types "@script" (a comment to the agent), the agent is on, on the scripted model.)
  const s = await startServer({
    keep,
    latency,
    env: {
      ...(args.some((a) => /^(say|ask):/.test(a) || a.includes("@script")) ? { ERGA_AGENT_MODEL: "script" } : {}),
      // The Deploy page: the server runs the release 222222222222, and its deploy facts name a Worker, so it has a
      // deployer to ask: the dev server's pretend one (dev/vite-plugin.ts, /__deployer).
      ...(deployPage
        ? { ERGA_VERSION: "2".repeat(12), ERGA_DEPLOY: JSON.stringify({ account: "0123456789abcdef0123456789abcdef", worker: "erga" }) }
        : {}),
    },
  });
  ({ root, scratch, secret } = s);
  if (keep) {
    writeFileSync(KEPT, JSON.stringify({ pid: s.pid()!, root, scratch, secret } satisfies Kept));
  } else stop = () => s.dispose();
}
// The Deploy page's instance: its spec, and its deployer's look at GitHub just now. It tracks main, with auto-deploy
// for every commit, and runs the commit before the head. Its deployer holds no token: a step pastes one in the page.
// (A server that --keep left running before a look of another page has no deployer: --stop it first.)
if (deployPage) {
  const sql = deployerSql({ root, secret });
  const sha = (n: number) => String(n).repeat(40);
  const subjects = ["Search finds a document by its title", "Sign-in says why it refused", "A page keeps its place after a reload"];
  await fetch(`${root}/__deployer`, { method: "DELETE" });
  // (Its code is the release that the server runs: it gave itself that code after its deploy, three hours ago.)
  const code = { version: "2".repeat(12), renewed: { at: Date.now() - 3 * 3_600_000, version: "2".repeat(12), why: null } };
  await fetch(`${root}/__deployer`, { method: "PUT", body: JSON.stringify(code) });
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* writeSpec(sql, {
        repo: "github.com/example/erga",
        branch: "main",
        target: {
          kind: "cloudflare",
          account: "0123456789abcdef0123456789abcdef",
          worker: "erga",
          database: "erga",
          app: { kind: "domain", zoneName: "example.com", hostname: "example.com" },
          pages: { kind: "zone", zoneName: "example-pages.com" },
        },
        settings: {},
        secrets: [],
      });
      const commits = subjects.map((title, i) => ({
        sha: sha(3 - i),
        title,
        at: Date.now() - (i + 1) * 3_600_000,
        release: "released" as const,
      }));
      yield* writeLook(sql, { head: sha(3), error: null, commits });
      yield* sql("UPDATE deploy_control SET auto = 1, auto_mode = 'commits' WHERE id = 1", []);
    })
  );
}
/** The documents open so far, by name: the first one (--doc), and each fixture of an open: step. */
const opened = new Map<string, { dir: string; address: string }>();
/** What openEditor needs of a server: a copy of the document, opened; the same copy for the same name. */
const server = {
  async fixture(name: string) {
    const was = opened.get(name);
    if (was) return was;
    const dir = join(scratch, "docs", `look-${Date.now()}`);
    if (name != docArg) copyFixture(name, dir);
    else if (path == fixtureDir) copyFixture(isDir ? docArg : dirname(docArg), dir);
    else cpSync(isDir ? path : dirname(path), dir, { recursive: true });
    const r = await fetch(`${root}/__erga/open`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: dir }),
      redirect: "manual",
    });
    if (r.status != 303) throw new Error(`opening ${dir}: ${r.status} ${await r.text()}`);
    const doc = { dir, address: root + r.headers.get("location")!.replace(/[?&]edit$/, "") };
    opened.set(name, doc);
    return doc;
  },
} as unknown as Server;

const browser = await chromium.launch();
let code = 0;
try {
  const page = await browser.newPage({
    viewport,
    colorScheme: dark ? "dark" : "light",
    ...(touch ? { hasTouch: true, isMobile: true } : {}),
  });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  // And the page editor's check: where the page does not show its HTML (page-runtime/room/check.ts).
  page.on("console", (m) => {
    if (m.type() == "error" && m.text().includes("does not show its HTML")) errors.push(m.text());
  });
  if (view || pathArg) {
    // No editor: the page as it loads, once its requests and its fonts are done. Then the steps: a click on each control.
    await page.goto(pathArg ? root + pathArg : (await server.fixture(docArg)).address);
    await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {});
    for (const f of page.frames()) await f.evaluate(() => document.fonts.ready.then(() => null)).catch(() => {});
    for (const step of args) {
      // A click on a control; then keys into what has the focus (a field of a settings page), and a wait for a state.
      const [, verb, rest] = /^(tap|type|shows):([\s\S]*)$/.exec(step) ?? [];
      if (verb == "tap") await page.click(rest);
      else if (verb == "type") await page.keyboard.type(rest);
      else if (verb == "shows")
        await page
          .waitForSelector(rest, { state: "attached", timeout: 5000 })
          .catch(() => console.log(`shows: nothing matched ${rest} in 5 s`));
      else await page.keyboard.press(step);
      // (What the click opened has come to rest: no animation runs.)
      await page
        .waitForFunction(() => !document.getAnimations().some((a) => a.playState == "running"), null, { timeout: 5_000 })
        .catch(() => {});
    }
    await page.screenshot({ path: out });
    console.log(`screenshot: ${out}`);
    if (errors.length) console.log(`page errors:\n${errors.join("\n")}`);
    throw null;
  }
  const tab = { page, errors, strict: false, own: () => Promise.reject(new Error("no server of its own")) };
  // For the step offline: every socket that a page of the tab opens, in each frame, to close them as a lost connection
  // does. (In this file: a proof runs it in the folder of "before" too, with that folder's helpers.)
  await page.addInitScript(() => {
    const sockets: WebSocket[] = ((window as any).__sockets = []);
    const Native = window.WebSocket;
    window.WebSocket = class extends Native {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        sockets.push(this);
      }
    } as typeof WebSocket;
  });
  const speed = real ? { timescale: 1 } : {};
  let ed = await openEditor(tab, server, docArg, { ...speed, file: isDir ? undefined : basename(path) });
  await ed.clickEnd("[data-erga-text]:not(.erga-locked)");
  await ed.idle();
  /** The editor's own bar on the page is at rest: drawn (in the frame after a change), and its fade done. */
  const barRests = () =>
    ed
      .frame(
        `new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => Promise.all((document.querySelector("erga-controls")?.shadowRoot.getAnimations() ?? []).map((a) => a.finished.catch(() => null))).then(() => done(null)))))`
      )
      .catch(() => {});
  for (const step of args) {
    const [, verb, rest] = /^(type|click|below|above|triple|hover|tap|bar|shot|say|ask|wait|shows|open):([\s\S]*)$/.exec(step) ?? [];
    if (verb == "type") await ed.type(rest);
    else if (step == "offline") {
      await page.context().setOffline(true);
      for (const f of page.frames()) await f.evaluate(`(window.__sockets ?? []).forEach((s) => s.close())`).catch(() => {});
    } else if (step == "online") await page.context().setOffline(false);
    else if (verb == "shows")
      await page
        .waitForSelector(rest, { state: "attached", timeout: 5000 })
        .catch(() => console.log(`shows: nothing matched ${rest} in 5 s`));
    else if (verb == "open") {
      const agentOpen = () => page.evaluate(() => document.body.classList.contains("agent-open"));
      const was = await agentOpen();
      ed = await openEditor(tab, server, rest, { ...speed, ...(rest == docArg && !isDir ? { file: basename(path) } : {}) });
      // The agent's panel as it was (a phone's closes on each page), once it has read its thread.
      if (was && !(await agentOpen())) await page.click("#agent-fab");
      if (was) await page.waitForFunction(() => document.getElementById("agent-model")!.textContent, null, { timeout: 10_000 });
    } else if (verb == "wait") await page.frameLocator("#frame").getByText(rest).first().waitFor({ timeout: 15_000 });
    else if (verb == "say" || verb == "ask") {
      // The turn's end: one more answer or error in the panel, and the agent no longer at work.
      const ended = () =>
        page.evaluate(() =>
          document.getElementById("agent-fab")!.classList.contains("busy") || document.querySelector("#agent-log .msg-user.pending")
            ? -1
            : document.querySelectorAll("#agent-log .msg-assistant, #agent-log .msg-error").length
        );
      const before = await ended();
      if (!(await page.evaluate(() => document.body.classList.contains("agent-open")))) await page.click("#agent-fab");
      await page.focus("#agent-input");
      await page.keyboard.insertText(rest);
      await page.keyboard.press("Enter");
      if (verb == "say")
        await page.waitForFunction(
          (n) =>
            !document.getElementById("agent-fab")!.classList.contains("busy") &&
            !document.querySelector("#agent-log .msg-user.pending") &&
            document.querySelectorAll("#agent-log .msg-assistant, #agent-log .msg-error").length > n,
          Math.max(0, before),
          { timeout: 15_000 }
        );
    } else if (verb == "click") {
      await ed.clickEnd(rest);
      // (A click where the caret can't go: a widget, a part not editable by hand.)
      await ed.idle().catch(() => ed.settle());
    } else if (verb == "below") {
      const at = await ed.frame<{ x: number; y: number }>(
        `(() => { const el = document.querySelector(${JSON.stringify(rest)}); el.scrollIntoView({ block: "center" }); const r = el.getBoundingClientRect(); return { x: r.left + r.width * 0.3, y: Math.min(innerHeight - 20, r.bottom + 120) }; })()`
      );
      const f = await ed.frameAt();
      await ed.click(f.x + at.x, f.y + at.y);
      await ed.idle().catch(() => ed.settle());
    } else if (verb == "above") {
      const at = await ed.frame<{ x: number; y: number }>(
        `(() => { const el = document.querySelector(${JSON.stringify(rest)}); el.scrollIntoView({ block: "center" }); const r = el.getBoundingClientRect(), p = el.previousElementSibling?.getBoundingClientRect(); return { x: r.left + r.width * 0.3, y: p ? (p.bottom + r.top) / 2 : r.top - 8 }; })()`
      );
      const f = await ed.frameAt();
      await ed.click(f.x + at.x, f.y + at.y);
      await ed.idle().catch(() => ed.settle());
    } else if (verb == "triple") {
      const at = await ed.rectOf(rest, 0.3);
      await ed.click(at.x, at.y, { clickCount: 3 });
    } else if (verb == "hover") {
      const at = await ed.rectOf(rest, 0.3);
      // (The page scrolled to the element, which takes a tooltip away: the pointer moves after that.)
      await ed.frame(`new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(null))))`);
      await page.mouse.move(at.x - 3, at.y);
      await page.mouse.move(at.x, at.y);
      // (A link's tooltip shows after the pointer rests on it: up to a second for it.)
      await ed.frame(
        `new Promise((done) => { const t = document.querySelector("erga-controls")?.shadowRoot.getElementById("tip"), end = performance.now() + 1000; const look = () => (!t || !t.hidden || performance.now() > end ? done(null) : requestAnimationFrame(look)); look(); })`
      );
    } else if (verb == "bar") {
      await barRests();
      await ed.clickIn("erga-controls", rest);
      await ed.settle();
    } else if (verb == "tap") {
      await page.click(rest);
      await ed.settle();
    } else if (verb == "shot") {
      await ed.settle();
      await barRests();
      await page.screenshot({ path: resolve(rest) });
      console.log(`screenshot: ${resolve(rest)}`);
    } else {
      const [, key, times] = /^(.+?)(?:\*(\d+))?$/.exec(step)!;
      for (let i = 0; i < Number(times ?? 1); i++) await ed.press(key);
    }
  }
  await ed.idle().catch(() => ed.settle());
  await barRests();
  await page.screenshot({ path: out });
  // A turn that still runs (ask:) ends here, with a new conversation: the next look on a kept server finds the agent at rest.
  if (await page.locator("#agent-fab.busy").count()) {
    await page.click("#agent-reset");
    await page.click("#agent-ask .go");
    await page.waitForFunction(() => !document.getElementById("agent-fab")!.classList.contains("busy"));
  }
  console.log(await ed.visible());
  if (source) console.log(`\n${(await ed.source()).replace(/[\s\S]*<body[^>]*>\n?|<\/body>[\s\S]*/g, "")}`);
  console.log(`\nscreenshot: ${out}`);
  if (errors.length) console.log(`page errors:\n${errors.join("\n")}`);
} catch (e) {
  // null: the picture of --view or --path is done.
  if (e) {
    console.error((e as Error).message);
    code = 1;
  }
} finally {
  await browser.close();
  stop?.();
}
process.exit(code);
