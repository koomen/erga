#!/usr/bin/env bun
// bun dev/rerender/run.ts [--view] [--fixed <name>|all] [--random <runs>] [--seed <n>] [--length <n>]
//                                  [--mutant <name>|all] [--out <dir>]
// The re-render oracle (./law.ts) in a real browser: a test server, a document in the editor (or the viewer with
// --view), and histories of steps (typing, an agent's edits, another person's, a change on disk, a release, zoom, the
// agent's panel, a reload, offline). The recorder (./recorder.ts) sees every new document, large replacement, blank
// frame and lost place; `judge` names each one that had no allowed cause. Headless Chromium, a throwaway profile.
// Not in `bun run test`: a history takes 20 to 90 s. --mutant plants a fault of MUTANTS (below) in a copy of the
// repository, and runs this there: the oracle must catch it. The working tree is never changed. A run is red (exit 1)
// when the law breaks or when the driver itself failed a step.

import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type BrowserContext, type Page, type Route } from "playwright-core";
import { MISS_MS } from "../../client/live/release-state";
import { editor } from "../../tests/e2e/helpers/editor";
import { ROOT } from "../../tests/e2e/helpers/env";
import { agentClosed, settle, until } from "../../tests/e2e/helpers/fixtures";
import { newToken } from "../../tests/e2e/helpers/new-token";
import { descendants, startServer, type Server } from "../../tests/e2e/helpers/server";
import { idOf, runTool } from "../../tests/e2e/helpers/tools";
import { inDoc } from "../../tests/e2e/viewer/viewer";
import {
  AS_FRESH,
  AWAY_MS,
  judge,
  LAWS,
  type Look,
  LOOK_MS,
  ONLY_FOR_A_REASON,
  READ_MS,
  RELEASE_WAITS,
  type Ran,
  type Step,
  unlike,
} from "./law.ts";
import { blanks, docPage, place, record, type Raw } from "./recorder.ts";

const args = process.argv.slice(2);
const option = (name: string) => {
  const i = args.indexOf(name);
  return i < 0 ? undefined : args[i + 1];
};
const VIEW = args.includes("--view");

// ------------------------------------------------------------------ histories

/** Erga's timed behaviour in the tab, scaled (shared/browser/timescale.ts): the 10 minutes of away are 60 s. */
const SCALE = 0.1;
/** The person reads: a turn of the wheel in the document every few seconds, this long. */
const READ_STEP_MS = 75_000;

const FIXED: Record<string, Step[]> = {
  // Typing, an agent's text, another tab's text, the disk: all in place.
  text: [
    { k: "type", text: " typed" },
    { k: "enter" },
    { k: "type", text: "New line" },
    { k: "agentText" },
    { k: "diskText" },
    { k: "otherText" },
    { k: "idle" },
  ],
  // The page's look and code: style in place, a script reloads the page behind the one shown.
  code: [{ k: "agentStyle" }, { k: "idle" }, { k: "agentScript" }, { k: "type", text: " after" }, { k: "idle" }],
  // The first law's histories. A release the page's code can talk to: no reload while the person works in the tab;
  // one once they leave it, and the page says why when they come back.
  quiet: [
    { k: "type", text: " one" },
    { k: "release" },
    { k: "type", text: " two three" },
    { k: "idle" },
    { k: "idle" },
    { k: "type", text: " four" },
  ],
  away: [{ k: "type", text: " one" }, { k: "release" }, { k: "idle" }, { k: "hide" }, { k: "show" }, { k: "type", text: " back" }],
  // One the page's code can't talk to, landing while the person's edit is in flight, by each kind of input. (The
  // input after the release goes on for 12 s with no pause: the release is heard within it, whatever the machine's load.)
  // Dictation: text with no keys.
  dictation: [
    { k: "dictate", text: " one" },
    { k: "releaseWire" },
    { k: "dictate", text: " two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen" },
    { k: "idle" },
    { k: "idle" },
  ],
  // An input method: compositions, then commits.
  composition: [
    { k: "compose", text: " one" },
    { k: "releaseWire" },
    { k: "compose", text: " two three four" },
    { k: "compose", text: " five six" },
    { k: "idle" },
    { k: "idle" },
  ],
  // Keys that change no text: the person selects, word by word.
  selecting: [{ k: "type", text: " one" }, { k: "releaseWire" }, { k: "select", n: 100 }, { k: "idle" }, { k: "idle" }],
  // Keys that type.
  release: [
    { k: "type", text: " one" },
    { k: "releaseWire" },
    { k: "type", text: " two three four five" },
    { k: "type", text: " six seven eight" },
    { k: "idle" },
    { k: "idle" },
    { k: "type", text: " after" },
  ],
  // Erga's stylesheet alone: in place.
  restyle: [{ k: "releaseStyle" }, { k: "idle" }, { k: "idle" }],
  // Zoom and the panel: layout only.
  layout: [
    { k: "zoom", dir: "in" },
    { k: "zoom", dir: "out" },
    { k: "zoom", dir: "reset" },
    { k: "panel" },
    { k: "panel" },
    { k: "type", text: " x" },
  ],
  // The viewer, zoomed at once, and zoomed after a while.
  zoomFirst: [
    { k: "zoom", dir: "in" },
    { k: "zoom", dir: "in" },
    { k: "zoom", dir: "reset" },
  ],
  zoomLater: [{ k: "idle" }, { k: "idle" }, { k: "zoom", dir: "in" }, { k: "zoom", dir: "reset" }],
  // The person's reload, and the connection going and coming.
  // The server restarts (a deploy of the same code): the document stays as it is.
  restart: [{ k: "type", text: " before" }, { k: "restart" }, { k: "idle" }, { k: "type", text: " after" }, { k: "idle" }],
  // A release the page can't talk to, then a stylesheet's and one it can: the tab's reload took the first (the bug
  // hunt's seed 8012 of 2026-12-11, the driver's: the server went on answering with another WIRE after it).
  releaseAfterWire: [
    { k: "releaseWire" },
    { k: "idle" },
    { k: "offline" },
    { k: "online" },
    { k: "releaseStyle" },
    { k: "panel" },
    { k: "release" },
    { k: "agentText" },
    { k: "restart" },
    { k: "agentStyle" },
    { k: "diskText" },
    { k: "zoom", dir: "in" },
    { k: "idle" },
    { k: "idle" },
  ],
  // The API answers 404 for a moment (a server that starts again), after a release the page can talk to: the release
  // waits all the same, and what the person types meanwhile reaches the file.
  restart404: [{ k: "release" }, { k: "type", text: " one" }, { k: "restart404", text: " two" }, { k: "idle" }, { k: "idle" }],
  // An input method's word, after a release the page's code can't talk to: the reload waits until the word is in
  // (seed 9003 of the hunt, 2026-12-11: it came 14 ms after a composed letter, as no key reaches the shell).
  composeAfterWire: [
    { k: "type", text: " a" },
    { k: "releaseWire" },
    { k: "compose", text: " kanakanakanakanakanakanakana" },
    { k: "idle" },
    { k: "idle" },
  ],
  // Zoomed in the editor, two reloads: the second came back 5 px lower (seed 9010 of the hunt, 2026-12-11). The
  // viewer says the zoom twice as the page loads (for the page's width, then for its column), and its place had gone
  // back after the first word.
  // In the viewer (--view): a release on the wire while an agent's script change comes, then offline. The tab's reload
  // for the release went while offline, and the browser's copy was the page before the release; its greet on
  // reconnect then swapped the frame (seeds 10005, 10016 and 10028 of the hunt, 2026-12-11).
  wireScriptOffline: [{ k: "releaseWire" }, { k: "agentScript" }, { k: "offline" }, { k: "online" }, { k: "idle" }],
  zoomTwoReloads: [{ k: "zoom", dir: "in" }, { k: "reload" }, { k: "reload" }, { k: "reload" }, { k: "idle" }],
  // An agent changes the page's script three times in a row: each change reaches the page (the third was refused as a
  // reload loop: the hunt's seed 9087, 2026-12-11).
  threeScripts: [{ k: "agentScript" }, { k: "agentScript" }, { k: "agentScript" }, { k: "idle" }],
  zoomReload: [
    { k: "zoom", dir: "in" },
    { k: "reload" },
    { k: "idle" },
    { k: "zoom", dir: "out" },
    { k: "zoom", dir: "out" },
    { k: "reload" },
    { k: "idle" },
  ],
  // A person who reads, past the away time: no reload. One who leaves it be: the release comes, and says so.
  readerScrolls: [{ k: "type", text: " one" }, { k: "release" }, { k: "read" }, { k: "idle" }],
  readerLeaves: [{ k: "type", text: " one" }, { k: "release" }, { k: "away" }, { k: "idle" }],
  reload: [{ k: "reload" }, { k: "offline" }, { k: "type", text: " offline" }, { k: "online" }, { k: "idle" }],
};
const VIEW_STEPS = new Set<Step["k"]>([
  "restart",
  "restart404",
  "agentText",
  "agentStyle",
  "agentScript",
  "diskText",
  "release",
  "releaseWire",
  "releaseStyle",
  "hide",
  "show",
  "read",
  "away",
  "zoom",
  "panel",
  "reload",
  "offline",
  "online",
  "idle",
]);

/** A seeded history (mulberry32): `n` steps drawn from what the mode allows. */
function randomHistory(seed: number, n: number): Step[] {
  let a = seed >>> 0;
  const rnd = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const all: Step[] = [
    { k: "type", text: " w" },
    { k: "type", text: " words" },
    { k: "enter" },
    { k: "dictate", text: " said" },
    { k: "compose", text: " kana" },
    { k: "agentText" },
    { k: "agentStyle" },
    { k: "agentScript" },
    { k: "otherText" },
    { k: "diskText" },
    { k: "release" },
    { k: "releaseWire" },
    { k: "releaseStyle" },
    { k: "hide" },
    { k: "zoom", dir: "in" },
    { k: "zoom", dir: "out" },
    { k: "zoom", dir: "reset" },
    { k: "panel" },
    { k: "reload" },
    { k: "offline" },
    { k: "restart" },
    { k: "idle" },
  ];
  const pool = VIEW ? all.filter((s) => VIEW_STEPS.has(s.k)) : all;
  const out: Step[] = [];
  let offline = false;
  for (let i = 0; i < n; i++) {
    let s = pool[Math.floor(rnd() * pool.length)];
    // (A person who leaves the tab comes back to it next.)
    if (out[out.length - 1]?.k == "hide") s = { k: "show" };
    else if (s.k == "show") s = { k: "idle" };
    // (Offline, only what a person can do offline; and back online before the end.)
    if (offline && !["type", "dictate", "compose", "enter", "zoom", "panel", "idle", "offline"].includes(s.k)) s = { k: "online" };
    if (s.k == "offline") {
      if (offline) s = { k: "online" };
      offline = !offline;
    } else if (s.k == "online") offline = false;
    out.push(s);
  }
  if (out[out.length - 1]?.k == "hide") out.push({ k: "show" });
  if (offline) out.push({ k: "online" });
  // (A closing wait: what the history set going has its time to come.)
  out.push({ k: "idle" }, { k: "idle" });
  return out;
}

// ------------------------------------------------------------------ the document

const PARAS = 60;
const INDEX = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Field notes</title><link rel="stylesheet" href="style.css"></head>
<body><main>
<h1>Field notes</h1>
${Array.from({ length: PARAS }, (_, i) => `<p id="p${i + 1}">Paragraph ${i + 1}. The river ran low this week and the herons came back to the shallow bank by the old mill, where the reeds grow thick.</p>`).join("\n")}
<p id="agent">Agent line A0.</p>
<p id="disk">Disk line D0.</p>
<p id="other">Other line.</p>
</main>
<script src="widget.js"></script>
</body></html>
`;
const STYLE = (n: number) =>
  `body { font: 17px/1.5 Georgia, serif; max-width: 42rem; margin: 2rem auto; color: rgb(${20 + n}, 20, 20); }\n`;
const WIDGET = (n: number) => `window.__widget = ${n};\n`;

// ------------------------------------------------------------------ mutants: faults the oracle must catch

/** `view`: the history runs in the viewer (--view). */
type Mutant = { file: string; from: string; to: string; law: string; catches: string; history: string; view?: boolean };
const MUTANTS: Record<string, Mutant> = {
  // The fix of 2026-12-11 taken out: an edit with no key holds no release reload.
  "edit-holds-none": {
    file: "client/shell/reload-state.ts",
    from: `if (kind == "edit") return { holds: true, chrome: "hide" };`,
    to: `if (kind == "edit") return { holds: false, chrome: "hide" };`,
    law: RELEASE_WAITS.id,
    catches: "tab reload",
    history: "dictation",
  },
  // A key holds no release reload either.
  "key-holds-none": {
    file: "client/shell/reload-state.ts",
    from: `if (kind == "key") return { holds: true, chrome: "key" };`,
    to: `if (kind == "key") return { holds: false, chrome: "key" };`,
    law: RELEASE_WAITS.id,
    catches: "tab reload",
    history: "selecting",
  },
  // Every typed change makes the page afresh (as a patch that fails would).
  "patch-reloads": {
    file: "page-runtime/room/change.ts",
    from: `if (ed.unshown) requestReload(ed, "unshown");`,
    to: `requestReload(ed, "unshown");`,
    law: ONLY_FOR_A_REASON.id,
    catches: "page reload",
    history: "text",
  },
  // A release reloads the tab at once, while the person types.
  "release-not-quiet": {
    file: "client/live/live.ts",
    from: `if (now() - lastActivity < QUIET_MS) return "active";`,
    to: `if (now() - lastActivity < 0) return "active";`,
    law: RELEASE_WAITS.id,
    catches: "tab reload",
    history: "release",
  },
  // A release the page can talk to reloads the tab the person is using (as before release-quiet).
  "release-not-patient": {
    file: "client/live/release-state.ts",
    from: `const isAway = (a: Away) => a.hidden || a.idle >= AWAY_MS;`,
    to: `const isAway = (_a: Away) => true;`,
    law: RELEASE_WAITS.id,
    catches: "tab reload",
    history: "quiet",
  },
  // The page doesn't tell the shell that the person reads: the release reloads the tab under their eyes.
  "reading-not-told": {
    file: "page-runtime/reader/reader.ts",
    from: `tellReading(window, () => tell({ type: "erga-activity", kind: "read" }));`,
    to: ``,
    law: RELEASE_WAITS.id,
    catches: "tab reload",
    history: "readerScrolls",
  },
  // A hidden tab is not looked at again: the release never comes.
  "hidden-never-reloads": {
    file: "client/live/release-state.ts",
    from: `const isAway = (a: Away) => a.hidden || a.idle >= AWAY_MS;`,
    to: `const isAway = (a: Away) => a.idle >= AWAY_MS;`,
    law: RELEASE_WAITS.id,
    catches: "no reload",
    history: "away",
  },
  // The reloaded page says nothing.
  "no-word-why": {
    file: "client/live/live.ts",
    from: `session.set(KEYS.updated, "1");`,
    to: ``,
    law: ONLY_FOR_A_REASON.id,
    catches: "no word why",
    history: "away",
  },
  // A page reload in the frame itself, not behind the one shown.
  "reload-in-place": {
    file: "client/common/frame-swap.ts",
    from: `if (s.at == "loading" || s.at == "placing") return { state: { at: "loading", n: s.n + 1, tries: 0 }, effects: ["replace"] };`,
    to: `return { state: { at: "booting", n: s.n + 1, tries: 0 }, effects: ["replace"] };`,
    law: ONLY_FOR_A_REASON.id,
    catches: "blank flash",
    history: "code",
  },
  // A patch that keeps an element's attributes as they were: the text shows, the class doesn't.
  "patch-keeps-attributes": {
    file: "page-runtime/reader/viewer-patch.ts",
    from: `          syncAttrs(lEl, nEl, true);
          if (!patchChildren(doc, lEl, nEl)) return false;`,
    to: `          if (!patchChildren(doc, lEl, nEl)) return false;`,
    law: AS_FRESH.id,
    catches: "not as fresh",
    history: "text",
    view: true,
  },
  // A zoom reloads the page.
  "zoom-reloads": {
    file: "client/viewer/zoom.ts",
    from: `    const p = place();
    send({ type: "zoom", by,`,
    to: `    const p = place();
    ergaFrames.reload("?erga-edit");
    send({ type: "zoom", by,`,
    law: ONLY_FOR_A_REASON.id,
    catches: "page reload",
    history: "layout",
  },
};

// ------------------------------------------------------------------ the run

interface Ctx {
  server: Server;
  browser: Browser;
  context: BrowserContext;
  page: Page;
  decoder: Page;
  address: string;
  dir: string;
  id: string;
  token: string;
  raw: Raw[];
  keys: number[];
  n: { agent: number; disk: number; style: number; script: number; release: number; other: number };
  /** The release the server answers with: Erga's code renamed (`full`), with another WIRE (`wire`), its stylesheet alone. */
  release: { full: boolean; wire: number; style: number };
  other?: Page;
  panel: boolean;
  /** The API answers 404 (restart404). */
  gone?: boolean;
  /** A step took the caret from the page (a reload, the panel): the next key puts it back first. */
  lostCaret?: boolean;
  shots: string;
}

async function openDoc(c: Ctx) {
  await c.page.goto(VIEW ? c.address : `${c.address}?edit`);
  await ready(c);
  // (The viewer's page shows before its loader has finished: it loads once more as the tab's worker takes it, 0.1 to
  // 0.5 s later. That is the opening, not the first step's.)
  await rest(c, 800);
  // Down the page a way, and the caret in the paragraph at the top of the window.
  await inDoc(c.page, `scrollTo(0, 900)`);
  if (!VIEW) await caret(c);
}

/** The document is up: the editor on its page, or the viewer's page shown (in the history's tab, or in `page`). */
async function ready(c: Ctx, page = c.page) {
  if (VIEW)
    await until(
      async () =>
        (await inDoc<boolean>(
          page,
          `getComputedStyle(document.documentElement).visibility == "visible" && !!document.getElementById("p1")`
        )) == true,
      15_000,
      "the page"
    );
  else await editor(page, { address: c.address, dir: c.dir, file: join(c.dir, "index.html") }).loaded();
  await settle(page);
}

/** What the document shows (./law.ts's Look). */
const look = (page: Page) =>
  inDoc<Look>(
    page,
    `(() => {
      const m = document.querySelector("main");
      if (!m) return null;
      return {
        text: m.innerText.replace(/\\s+/g, " ").trim(),
        shape: [...m.querySelectorAll("*")].map((e) => e.localName + (e.id ? "#" + e.id : "") + [...e.classList].map((c) => "." + c).join("")),
        color: getComputedStyle(document.body).color,
        script: window.__widget ?? null,
      };
    })()`
  );

/**
 * The third law: the document as the history left it, and as a new tab loads it fresh, in the same mode. The two may
 * take a while to agree (the room, a reload behind the page); how they differ, if they never do.
 */
async function asFresh(c: Ctx): Promise<string | null> {
  const context = await c.browser.newContext({ viewport: { width: 1100, height: 800 } });
  try {
    const page = await context.newPage();
    await agentClosed(page);
    await page.goto(VIEW ? c.address : `${c.address}?edit`);
    await ready(c, page);
    let differs: string | null = "nothing to look at";
    await until(
      async () => {
        const [shown, fresh] = await Promise.all([look(c.page), look(page)]);
        differs = shown && fresh ? unlike(shown, fresh) : "nothing to look at";
        return !differs;
      },
      20_000,
      "the page as loaded fresh"
    ).catch(() => {});
    return differs;
  } finally {
    await context.close().catch(() => {});
  }
}

/** Clicks at the end of the first paragraph wholly in the window, where it is: nothing scrolls. */
async function caret(c: Ctx) {
  const f = await docPage(c.page);
  const at = await f?.evaluate(() => {
    for (const p of document.querySelectorAll("main p")) {
      const r = p.getBoundingClientRect();
      if (r.top < 90 || r.bottom > innerHeight - 20) continue;
      const range = document.createRange();
      range.selectNodeContents(p);
      const rs = range.getClientRects();
      const last = rs[rs.length - 1];
      return { x: last.right - 2, y: last.top + last.height / 2, w: innerWidth };
    }
    return null;
  });
  const box = await c.page.evaluate(() => {
    const r = document.getElementById("frame")!.getBoundingClientRect();
    return { l: r.left, t: r.top, w: r.width };
  });
  if (!at) throw new Error("no paragraph in the window to click");
  const k = box.w / at.w;
  c.keys.push(Date.now());
  await c.page.mouse.click(box.l + at.x * k, box.t + at.y * k);
  await settle(c.page);
}

const shown = (c: Ctx, text: string) =>
  until(
    async () => ((await inDoc<string>(c.page, `document.body?.innerText ?? ""`)) ?? "").includes(text),
    15_000,
    `the page shows ${text}`
  );
const tool = async (c: Ctx, path: string, oldText: string, newText: string) => {
  const r = await runTool(c.server.root, "edit", { document: c.id, path, edits: [{ oldText, newText }] }, { token: c.token });
  if (!r.ok) throw new Error(`edit ${path}: ${r.error}`);
};
/** No new record for `ms`, for up to `max`. */
async function rest(c: Ctx, ms = 900, max = 8000): Promise<void> {
  const end = Date.now() + max;
  let n = c.raw.length,
    since = Date.now();
  while (Date.now() < end) {
    await c.page.waitForTimeout(100).catch(() => {});
    if (c.raw.length != n) {
      n = c.raw.length;
      since = Date.now();
    } else if (Date.now() - since >= ms) break;
  }
  await settle(c.page).catch(() => {});
}

const cut = (r: Route) => r.abort("internetdisconnected");

async function act(c: Ctx, s: Step) {
  const key = () => c.keys.push(Date.now());
  switch (s.k) {
    case "compose": {
      if (c.lostCaret) await caret(c);
      c.lostCaret = false;
      // (An input method: the word as it is composed, then its commit, with no key the shell sees as a key.)
      const cdp = await c.page.context().newCDPSession(c.page);
      for (const word of s.text.split(/(?= )/)) {
        for (let n = 1; n <= word.length; n++) {
          key();
          await cdp.send("Input.imeSetComposition", { text: word.slice(0, n), selectionStart: n, selectionEnd: n });
          await c.page.waitForTimeout(120);
        }
        key();
        await cdp.send("Input.insertText", { text: word });
      }
      await cdp.detach().catch(() => {});
      return rest(c);
    }
    case "select":
      for (let i = 0; i < s.n; i++) {
        key();
        await c.page.keyboard.press("Shift+ArrowLeft");
        await c.page.waitForTimeout(120);
      }
      return rest(c);
    case "type":
    case "dictate":
      if (c.lostCaret) await caret(c);
      c.lostCaret = false;
      for (const ch of s.text) {
        key();
        // (Keys, as a keyboard sends them; dictation, as the Mac's or a phone's: text with no key.)
        if (s.k == "type") await c.page.keyboard.type(ch);
        else await c.page.keyboard.insertText(ch);
        // (At a person's pace: 8 characters a second.)
        await c.page.waitForTimeout(120);
      }
      return rest(c);
    case "enter":
      if (c.lostCaret) await caret(c);
      c.lostCaret = false;
      key();
      await c.page.keyboard.press("Enter");
      return rest(c);
    case "agentText":
      await tool(c, "index.html", `Agent line A${c.n.agent}.`, `Agent line A${++c.n.agent}.`);
      await shown(c, `A${c.n.agent}.`);
      return rest(c);
    case "agentStyle":
      await tool(c, "style.css", STYLE(c.n.style).trim(), STYLE(++c.n.style).trim());
      return rest(c, 1200);
    case "agentScript":
      await tool(c, "widget.js", WIDGET(c.n.script).trim(), WIDGET(++c.n.script).trim());
      await until(async () => (await inDoc<number>(c.page, "window.__widget")) == c.n.script, 15_000, "the new script runs");
      await rest(c, 1200);
      c.lostCaret = true;
      return;
    case "restart404": {
      // (As it comes back, for a moment shorter than the page's MISS_MS in its time: a server that starts again, not an
      // API gone.)
      await c.server.restart();
      c.gone = true;
      const end = Date.now() + 0.6 * MISS_MS * SCALE;
      if (s.text && !VIEW) {
        if (c.lostCaret) await caret(c);
        c.lostCaret = false;
        for (const ch of s.text) {
          key();
          await c.page.keyboard.type(ch);
          await c.page.waitForTimeout(120);
        }
      }
      await c.page.waitForTimeout(Math.max(0, end - Date.now()));
      c.gone = false;
      return rest(c, 2500, 15_000);
    }
    case "diskText": {
      const f = join(c.dir, "index.html");
      // (Its text and its class: a patch that keeps either as it was shows other than a fresh load, the third law.)
      const n = ++c.n.disk;
      writeFileSync(
        f,
        readFileSync(f, "utf8").replace(/<p id="disk"[^>]*>Disk line D\d+\./, `<p id="disk" class="d${n}">Disk line D${n}.`)
      );
      await shown(c, `D${n}.`);
      return rest(c);
    }
    case "otherText": {
      if (!c.other) {
        const ctx = await c.browser.newContext({ viewport: { width: 900, height: 700 } });
        c.other = await ctx.newPage();
        await agentClosed(c.other);
        await c.other.goto(`${c.address}?edit`);
        await editor(c.other, { address: c.address, dir: c.dir, file: join(c.dir, "index.html") }).loaded();
      }
      const ed = editor(c.other, { address: c.address, dir: c.dir, file: join(c.dir, "index.html") });
      await ed.clickEnd("#other");
      const word = ` o${++c.n.other}`;
      await ed.type(word);
      await shown(c, word.trim());
      return rest(c);
    }
    case "release":
      c.release.full = true;
      return;
    case "releaseWire":
      c.release.full = true;
      c.release.wire = 1;
      return;
    case "hide":
      await c.page.evaluate(`__rrHide(true)`);
      // (Time for a reload that a hidden tab takes: it starts at once.)
      return rest(c, 2500, 15_000);
    case "show":
      await c.page.evaluate(`__rrHide(false)`);
      await ready(c);
      return rest(c, 1500);
    case "releaseStyle":
      c.release.style++;
      return rest(c, 1500);
    case "zoom":
      key();
      await c.page.keyboard.press(s.dir == "in" ? "ControlOrMeta+Equal" : s.dir == "out" ? "ControlOrMeta+Minus" : "ControlOrMeta+Digit0");
      return rest(c);
    case "panel":
      key();
      await c.page.click(c.panel ? "#agent-close" : "#agent-fab");
      c.panel = !c.panel;
      await rest(c);
      c.lostCaret = true;
      return;
    case "reload":
      key();
      await c.page.reload();
      await ready(c);
      await rest(c);
      c.lostCaret = true;
      return;
    case "restart":
      // (A deploy with no new code: the server stops at once and starts again, as a Durable Object is cut off.)
      await c.server.restart();
      return rest(c, 2500, 15_000);
    case "offline":
      // (setOffline alone lets a page's own requests through again a moment later while its service worker stays
      // offline: every request fails, as offline.)
      await c.context.setOffline(true);
      await c.context.route("**", cut);
      for (const f of c.page.frames()) await f.evaluate(`(window.__sockets ?? []).forEach((s) => s.close())`).catch(() => {});
      return rest(c, 1500);
    case "online":
      await c.context.unroute("**", cut);
      await c.context.setOffline(false);
      return rest(c, 2000);
    case "idle":
      return rest(c, 2500, 6000);
    case "read":
      // (A turn of the wheel over the document every 3 s: the page tells the shell that the person reads.)
      for (const end = Date.now() + READ_STEP_MS; Date.now() < end; ) {
        key();
        await c.page.mouse.move(550, 450);
        await c.page.mouse.wheel(0, 120);
        await c.page.waitForTimeout(3000);
      }
      return rest(c);
    case "away":
      // (Nothing from the person past the away time, the tab shown.)
      for (const end = Date.now() + (AWAY_MS * SCALE + 5000); Date.now() < end; ) await rest(c, 2500, 6000);
      return;
  }
}

async function setup(browser: Browser, server: Server, decoder: Page): Promise<Ctx> {
  const dir = join(server.scratch, "docs", `rerender-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "index.html"), INDEX);
  writeFileSync(join(dir, "style.css"), STYLE(0));
  writeFileSync(join(dir, "widget.js"), WIDGET(0));
  const address = await server.open(dir);
  const context = await browser.newContext({ viewport: { width: 1100, height: 800 } });
  const raw: Raw[] = [];
  await record(context, raw);
  await context.addInitScript((scale: number) => {
    if (window.top != window) return;
    (window as any).__ergaTimescale = scale;
    (window as any).__ergaLivePoll = 1000;
  }, SCALE);
  await context.addInitScript(() => {
    const sockets: WebSocket[] = ((window as any).__sockets = []);
    const Native = window.WebSocket;
    window.WebSocket = class extends Native {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        sockets.push(this);
      }
    } as typeof WebSocket;
  });
  const c: Ctx = {
    server,
    browser,
    context,
    page: await context.newPage(),
    decoder,
    address,
    dir,
    id: await idOf(address),
    token: (await newToken(server.root, { label: "Re-render oracle" })).token,
    raw,
    keys: [],
    n: { agent: 0, disk: 0, style: 0, script: 0, release: 0, other: 0 },
    release: { full: false, wire: 0, style: 0 },
    panel: false,
    shots: option("--out") ?? join(ROOT, ".e2e", "rerender", String(Date.now())),
  };
  // A release, as the tab asks for it: Erga's files under new names (the same bytes behind them), until the tab loads again.
  const fake = new Map<string, string>();
  const renamed = (path: string, n: string) => {
    const to = path.replace(/-([a-z0-9]+)(\.[a-z0-9]+)$/i, `-${n}$2`);
    fake.set(to, path);
    return to;
  };
  await context.route(/\/api\/release$/, async (route) => {
    if (!c.release.full && !c.release.style) return route.continue();
    // (The server may be down: a restart.)
    const r = await route.fetch().catch(() => null);
    if (!r) return route.abort();
    const body = (await r.json()) as { files: Record<string, string>; version: string; wire: number };
    const files = { ...body.files };
    for (const [k, v] of Object.entries(files)) {
      if (c.release.full && k != "style.css") files[k] = renamed(v, "next1");
      if (k == "style.css" && c.release.style) files[k] = renamed(v, `style${c.release.style}`);
    }
    await route.fulfill({
      response: r,
      json: {
        ...body,
        version: `${body.version}-r${c.release.style}${c.release.full ? "f" : ""}`,
        files,
        wire: body.wire + c.release.wire,
      },
    });
  });
  await context.route(/\/_erga\/[^/]*-(next1|style\d+)\.[a-z]+$/, async (route) => {
    const u = new URL(route.request().url());
    const real = fake.get(u.pathname);
    if (!real) return route.fulfill({ status: 404, body: "" });
    u.pathname = real;
    return route.fulfill({ response: await route.fetch({ url: u.href }) });
  });
  // (The tab's own load takes the release it was told of: its code is the new code, and talks to the server.)
  // (A server that starts again answers its API 404 for a moment: restart404.)
  await context.route(/\/api\//, (route) => (c.gone ? route.fulfill({ status: 404, body: "" }) : route.fallback()));
  c.page.on("framenavigated", (f) => {
    if (f != c.page.mainFrame()) return;
    c.release.full = false;
    c.release.wire = 0;
  });
  // (The tab's request for its own document: when a reload began.)
  c.page.on("request", (q) => {
    if (q.isNavigationRequest() && q.frame() == c.page.mainFrame()) c.raw.push({ e: "nav", t: Date.now() });
  });
  await agentClosed(c.page);
  await openDoc(c);
  return c;
}

/** The history that runs now: one that takes too long is closed under it (`limited`). */
let open: Ctx | undefined;

async function history(browser: Browser, server: Server, decoder: Page, name: string, steps: Step[]) {
  const c = await setup(browser, server, decoder);
  open = c;
  const ran: Ran[] = [];
  const errors: string[] = [];
  /** What the tab did as the document opened, before the first step. */
  const boot = c.raw.map((x) => ({ ...x }));
  let fresh: string | null = null;
  try {
    if (args.includes("--shots")) {
      mkdirSync(c.shots, { recursive: true });
      await c.page.screenshot({ path: join(c.shots, `${name}-0-start.png`) });
    }
    // (The windows tile: each step's starts where the one before ended, so that nothing seen falls between.)
    let from = Date.now();
    for (const step of steps) {
      const before = await place(c.page);
      let b = { blank: 0, frames: 0 } as Awaited<ReturnType<typeof blanks>>;
      try {
        b = await blanks(c.page, c.decoder, () => act(c, step));
        // (A step that lasts paints at least one frame; none means the screencast saw nothing, not that nothing was blank.)
        if (!b.frames && Date.now() - from > 500) errors.push(`${step.k}: no frame painted: blank frames not judged`);
      } catch (e) {
        errors.push(`${step.k}: ${(e as Error).message.split("\n")[0]}`);
      }
      if (b.first) {
        mkdirSync(c.shots, { recursive: true });
        writeFileSync(join(c.shots, `${name}-${ran.length}-${step.k}-blank.jpg`), Buffer.from(b.first, "base64"));
      }
      if (args.includes("--shots")) {
        mkdirSync(c.shots, { recursive: true });
        await c.page.screenshot({ path: join(c.shots, `${name}-${ran.length + 1}-${step.k}.png`) }).catch(() => {});
      }
      let after = await place(c.page);
      // (A reload of the tab that began as the step ended, its document gone or just in: the step waits for it whole,
      // the tab's load, the page's and the page's swap, so that no part of it falls in the next step.)
      const nav = c.raw.filter((r) => r.e == "nav" && r.t >= from).pop();
      if ((before && !after) || (nav && Date.now() - nav.t < 3000)) {
        await ready(c).catch(() => {});
        await rest(c, 2500, 10_000);
        after = await place(c.page);
      }
      const to = Date.now();
      ran.push({
        step,
        from,
        to,
        seen: c.raw.filter((s) => s.t >= from && s.t < to),
        blank: b.blank,
        frames: b.frames,
        before,
        after,
        keys: [...c.keys],
      });
      from = to;
    }
    fresh = await asFresh(c).catch((e) => {
      errors.push(`as fresh: ${(e as Error).message.split("\n")[0]}`);
      return null;
    });
  } finally {
    await c.context.close().catch(() => {});
    await c.other
      ?.context()
      .close()
      .catch(() => {});
  }
  const broken = judge(ran, { awayMs: AWAY_MS * SCALE, lookMs: LOOK_MS * SCALE, readMs: READ_MS * SCALE });
  if (fresh)
    broken.push({ law: AS_FRESH.id, at: steps.length - 1, step: steps[steps.length - 1], kind: "not as fresh", detail: fresh, said: [] });
  // What the person typed or dictated, each piece in the file (the room writes it within a few seconds).
  if (!VIEW) {
    const pieces = steps.flatMap((s) =>
      s.k == "type" || s.k == "dictate" || s.k == "compose" ? [s.text.trim()] : s.k == "restart404" && s.text ? [s.text.trim()] : []
    );
    const file = join(c.dir, "index.html");
    const text = () => readFileSync(file, "utf8").replace(/<[^>]+>/g, "");
    await until(() => pieces.every((p) => text().includes(p)), 15_000, "the text in the file").catch(() => {});
    const lost = pieces.filter((p) => !text().includes(p));
    if (lost.length)
      broken.push({
        law: steps.some((s) => s.k == "release" || s.k == "releaseWire") ? RELEASE_WAITS.id : ONLY_FOR_A_REASON.id,
        at: steps.length - 1,
        step: steps[steps.length - 1],
        kind: "lost text",
        detail: `not in the file: ${JSON.stringify(lost)}`,
        said: [],
      });
  }
  return { name, steps, ran, broken, errors, boot };
}

function report(r: Awaited<ReturnType<typeof history>>) {
  const head = `${r.broken.length ? "BROKEN" : r.errors.length ? "FAILED" : "ok    "} ${r.name}: ${r.steps.map((s) => s.k).join(" ")}`;
  const lines = [head];
  for (const b of r.broken)
    lines.push(
      `   ${b.law}, step ${b.at + 1} (${b.step.k}): ${b.kind} — ${b.detail}${b.said.length ? ` [Erga said: ${b.said.join(", ")}]` : ""}`
    );
  for (const e of r.errors) lines.push(`   driver: ${e}`);
  return lines.join("\n");
}

/** A history may take this long; past it, its run is red and the next one starts (the browser closes at the end). */
const HISTORY_MS = 4 * 60_000;
/** A mutant's run in its copy may take this long: its build, its server, its history. */
const MUTANT_MS = 8 * 60_000;

type Result = Awaited<ReturnType<typeof history>>;
async function limited(name: string, steps: Step[], run: (steps: Step[]) => Promise<Result>): Promise<Result> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<Result>((done) => {
    timer = setTimeout(() => {
      // (Its tabs close: what it still awaits fails, and it stops.)
      const c = open;
      void c?.context.close().catch(() => {});
      void c?.other
        ?.context()
        .close()
        .catch(() => {});
      done({ name, steps, ran: [], broken: [], errors: [`the history took over ${HISTORY_MS / 60_000} minutes`], boot: [] });
    }, HISTORY_MS);
  });
  try {
    return await Promise.race([run(steps), late]);
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  if (spawnSync("bun", [join(ROOT, "client/build.ts")], { cwd: ROOT, stdio: ["ignore", "ignore", "inherit"] }).status != 0) process.exit(1);
  const server = await startServer({});
  const browser = await chromium.launch();
  const decoder = await (await browser.newContext()).newPage();
  const results: Awaited<ReturnType<typeof history>>[] = [];
  try {
    const fixed = option("--fixed");
    const names = fixed == "all" ? Object.keys(FIXED) : fixed ? fixed.split(",") : [];
    for (const n of names) {
      const r = await limited(n, VIEW ? FIXED[n].filter((s) => VIEW_STEPS.has(s.k)) : FIXED[n], (st) =>
        history(browser, server, decoder, n, st)
      );
      console.log(report(r));
      results.push(r);
    }
    const runs = Number(option("--random") ?? 0);
    const seed0 = Number(option("--seed") ?? Date.now() % 100000);
    for (let i = 0; i < runs; i++) {
      const seed = seed0 + i;
      const steps = randomHistory(seed, Number(option("--length") ?? 10));
      const r = await limited(`seed ${seed}`, steps, (st) => history(browser, server, decoder, `seed ${seed}`, st));
      console.log(report(r));
      results.push(r);
    }
  } finally {
    // (A browser that doesn't close is left to the process's exit.)
    await Promise.race([browser.close(), Bun.sleep(10_000)]);
    server.dispose();
  }
  const json = option("--json");
  if (json)
    writeFileSync(
      json,
      JSON.stringify(
        results.map(({ ran, ...r }) => ({ ...r, ran: ran.map((x) => ({ ...x, keys: undefined })) })),
        null,
        1
      )
    );
  return results;
}

/**
 * Plants a mutant in a copy of the repository (its files as they are here, its node_modules shared), runs its
 * history there, and removes the copy: whether the oracle saw what the mutant causes. This tree is never changed. A
 * run past MUTANT_MS is stopped, and counts as not caught.
 */
async function mutant(name: string): Promise<boolean> {
  const m = MUTANTS[name];
  if (!m) throw new Error(`no mutant ${name}: ${Object.keys(MUTANTS).join(", ")}`);
  const was = readFileSync(join(ROOT, m.file), "utf8");
  if (!was.includes(m.from)) throw new Error(`mutant ${name}: its line is not in ${m.file}`);
  const copy = mkdtempSync(join(tmpdir(), "erga-rerender-"));
  let child: ChildProcess | undefined;
  // (The run in the copy, and all under it: its server and Vite are process groups of their own, its browser too.)
  const kill = () => {
    if (!child?.pid) return;
    for (const pid of [child.pid, ...descendants(child.pid)])
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* gone already */
      }
  };
  const gone = () => {
    kill();
    rmSync(copy, { recursive: true, force: true });
  };
  const stop = () => {
    gone();
    process.exit(130);
  };
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(sig, stop);
  try {
    // (The files of this tree as they are, the uncommitted too; not those deleted here.)
    const files = String(spawnSync("git", ["ls-files", "-z", "-co", "--exclude-standard"], { cwd: ROOT }).stdout)
      .split("\0")
      .filter((f) => f && existsSync(join(ROOT, f)));
    const copied = spawnSync("rsync", ["-a", "--from0", "--files-from=-", `${ROOT}/`, `${copy}/`], { input: files.join("\0") });
    if (copied.status != 0) throw new Error(`mutant ${name}: the copy failed: ${copied.stderr}`);
    symlinkSync(join(ROOT, "node_modules"), join(copy, "node_modules"));
    writeFileSync(join(copy, m.file), was.replace(m.from, m.to));
    const json = join(copy, "rerender.json");
    const run = ["bun", "dev/rerender/run.ts", "--fixed", m.history, "--json", json, ...(VIEW || m.view ? ["--view"] : [])];
    const ran = spawn(run[0]!, run.slice(1), { cwd: copy, stdio: ["ignore", "inherit", "inherit"], detached: true });
    child = ran;
    const timer = setTimeout(kill, MUTANT_MS);
    const ended = await new Promise<string>((done) => ran.on("exit", (code, signal) => done(signal ?? String(code))));
    clearTimeout(timer);
    if (!existsSync(json)) {
      console.log(`mutant ${name}: NO RESULT (the run in the copy ended with ${ended})`);
      return false;
    }
    const results = JSON.parse(readFileSync(json, "utf8")) as { broken: { law: string; kind: string }[]; errors: string[] }[];
    const caught = results.some((r) => r.broken.some((b) => b.law == m.law && b.kind == m.catches));
    // (A history the driver couldn't finish, past its time or stuck, says nothing of the mutant: no verdict, not caught.)
    const unfinished = !caught && results.some((r) => r.errors.length);
    console.log(
      `mutant ${name}: ${caught ? "CAUGHT" : unfinished ? "NO VERDICT (the history did not finish)" : "SURVIVED"} (expects ${m.law}: ${m.catches})`
    );
    return caught;
  } finally {
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.off(sig, stop);
    gone();
  }
}

const m = option("--mutant");
if (m) {
  const names = m == "all" ? Object.keys(MUTANTS) : m.split(",");
  const caught: string[] = [];
  for (const n of names) if (await mutant(n)) caught.push(n);
  console.log(`\n${caught.length} of ${names.length} mutants caught`);
  process.exit(caught.length == names.length ? 0 : 1);
}
for (const l of LAWS) console.log(`${l.id}: ${l.statement}\n`);
const results = await main();
// (Red when the law breaks, and when the driver failed a step: a step it couldn't run judges nothing.)
process.exit(results.some((r) => r.broken.length || r.errors.length) ? 1 : 0);
