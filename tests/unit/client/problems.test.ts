// A page's problem in words (client/shell/problems.ts), from what the page's problem watch reports
// (page-runtime/inline/page-problems.ts): an error thrown in Erga's own code is not the page's problem.

import { expect, test } from "bun:test";
import { describeProblem, ergaFileMissed, isOwnError } from "../../../client/shell/problems";
import { mountProblemHold } from "../../../client/shell/problem-hold";
import { normalizePageProblem, releaseFile } from "../../../shared/browser/page-problems";
import type { Raise } from "../../../shared/browser/alerts";

// The editor's own scripts are beside the module (in the app, both in /_erga/): one of its chunks.
const OWN = new URL("../../../client/shell/frame-1a2b3c.js", import.meta.url).href;
const ORIGIN = "https://abcd2345-ada.erga-pages.dev",
  BASE = "/t/token/";

test("an error in Erga's own code is not the page's problem: no message, no fix button", () => {
  // An error thrown in the editor's own script (its file is the editor's), as the desync threw.
  const desync = {
    kind: "script" as const,
    message: "Uncaught Applying change set to a document with the wrong length",
    file: OWN,
    line: 5,
    stack: `RangeError: Applying change set to a document with the wrong length\n    at B.apply (${OWN}:5:4109)`,
  };
  expect(isOwnError(desync)).toBe(true);
  expect(describeProblem(desync, BASE, ORIGIN)).toBeNull();
  // And a rejection with no file, whose stack starts in the editor's code.
  const rejection = {
    kind: "script" as const,
    message: "Unhandled promise rejection: an editor bug",
    file: "",
    line: 0,
    stack: `Error: an editor bug\n    at x (${OWN}:7:1)`,
  };
  expect(isOwnError(rejection)).toBe(true);
  expect(describeProblem(rejection, BASE, ORIGIN)).toBeNull();
  // A page's own error still shows: with the page's file, or with no file and a stack that starts in the page.
  const page = `${ORIGIN}${BASE}index.html`;
  const own = {
    kind: "script" as const,
    message: "Uncaught Error: the page's own error",
    file: page,
    line: 3,
    stack: `Error: the page's own error\n    at ${page}:3:9`,
  };
  expect(isOwnError(own)).toBe(false);
  expect(describeProblem(own, BASE, ORIGIN)).toEqual({
    key: "script:Uncaught Error: the page's own error",
    title: "The page's script hit an error",
    detail: "Uncaught Error: the page's own error (index.html, line 3)",
    fix: "The page's script throws an error in the browser: “Uncaught Error: the page's own error” (index.html, line 3). Find the cause and fix it.",
  });
  // The page's code called by the editor's: the first file of the stack is the page's, so it is the page's problem.
  const called = { ...own, file: "", stack: `Error: the page's own error\n    at render (${page}:3:9)\n    at run (${OWN}:7:1)` };
  expect(isOwnError(called)).toBe(false);
  expect(describeProblem(called, BASE, ORIGIN)?.detail).toMatch(/the page's own error/);
});

test("the browser's ResizeObserver loop notice is not the page's problem", () => {
  for (const message of ["ResizeObserver loop completed with undelivered notifications.", "ResizeObserver loop limit exceeded"])
    expect(describeProblem({ kind: "script", message, file: `${ORIGIN}${BASE}index.html`, line: 0 }, BASE, ORIGIN)).toBeNull();
});

// Pete's (2026-12-10): a release rolled out while his tab was open, frame-<hash>.js and a chunk didn't load in the page,
// and two alerts said "The stylesheet “/_erga/frame-3a2njn1k.js” didn't load", with a button to have the agent fix it.
// And again (2026-12-11): "The script /_erga/chunk-76kp15ar.js didn't load", with "Fix with agent".
test("a file that didn't load: a link names a script by its file, and a file of Erga's release is never the page's problem", () => {
  const link = (url: string) => describeProblem({ kind: "resource", tag: "link", url }, BASE, ORIGIN)?.title ?? null;
  expect(link("js/app.js")).toBe("The script “js/app.js” didn't load");
  expect(link("app.mjs?v=2")).toBe("The script “app.mjs” didn't load");
  expect(link("missing.css")).toBe("The stylesheet “missing.css” didn't load");
  expect(link("favicon.svg")).toBe("The image “favicon.svg” didn't load");
  for (const url of ["/_erga/frame-3a2njn1k.js", "/_erga/chunk-76kp15ar.js", `${ORIGIN}/_erga/style-1a2b.css`, "/erga/room.js"]) {
    expect(releaseFile(url, ORIGIN, BASE)).toBe(new URL(url, ORIGIN + BASE).href);
    expect(link(url)).toBeNull();
    expect(normalizePageProblem({ kind: "resource", tag: "script", url }, BASE, `${ORIGIN}${BASE}`, "index.html", OWN)).toBeNull();
  }
  // Erga's other shared parts, and a file at /_erga/ on another site, are no release's: the page's to fix at once.
  for (const url of ["/erga/look.css", "https://cdn.example.com/_erga/x.js"]) expect(releaseFile(url, ORIGIN, BASE)).toBeNull();
  expect(link("/erga/look.css")).toBe("The stylesheet “/erga/look.css” didn't load");
  expect(link("https://cdn.example.com/_erga/x.js")).toBe("The script “https://cdn.example.com/_erga/x.js” didn't load");
});

test("a problem that the page says of a file it typesets has no words of the viewer's: the page says it itself", () => {
  const raw = { kind: "source" as const, message: "unknown variable: foo", file: `${ORIGIN}${BASE}paper/main.typ`, line: 3 };
  expect(describeProblem(raw, BASE, ORIGIN)).toBeNull();
});

test("normalizePageProblem resolves document-relative paths even from nested subpages", () => {
  const root = `${ORIGIN}${BASE}`;
  const raw = {
    kind: "script" as const,
    message: "Uncaught SyntaxError: Unexpected token 'const'",
    file: `${ORIGIN}${BASE}sub/auth.js`,
    line: 407,
  };
  expect(normalizePageProblem(raw, `${BASE}sub/`, root, "sub/page.html", OWN)).toEqual({
    kind: "script",
    path: "sub/auth.js",
    line: 407,
    message: "Uncaught SyntaxError: Unexpected token 'const'",
    page: "sub/page.html",
  });
  expect(normalizePageProblem({ kind: "script", message: "boom", file: OWN, line: 1 }, BASE, root, "index.html", OWN)).toBeNull();
});

test("mountProblemHold suppresses transient agent popups cleared within hold and shows persistent or human ones", async () => {
  const prevScale = (globalThis as { __ergaTimescale?: number }).__ergaTimescale;
  (globalThis as { __ergaTimescale?: number }).__ergaTimescale = 0.03; // 3000 ms -> 90 ms
  try {
    const shown: Raise[] = [];
    const hold = mountProblemHold((a) => shown.push(a));
    const mk = (key: string): Raise => ({ key, kind: "error", source: "page", title: "Err", detail: key });

    // Human edit (no externalEdit): shows immediately.
    hold.enqueue("human-err", ["index.html"], mk("human-err"));
    expect(shown.map((a) => a.key)).toEqual(["human-err"]);

    // Agent edit -> transient error -> clean fix within hold -> never shown.
    hold.externalEdit(["flicker.js"], ["flicker.js"]);
    hold.enqueue("flicker-err", ["flicker.js", "index.html"], mk("flicker-err"));
    expect(shown.map((a) => a.key)).toEqual(["human-err"]);
    hold.externalEdit(["flicker.js"], []);

    // Agent edit -> persistent error -> shows once hold expires.
    hold.externalEdit(["broken.js"], ["broken.js"]);
    hold.enqueue("broken-err", ["broken.js", "index.html"], mk("broken-err"));
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline && !shown.some((a) => a.key == "broken-err")) await new Promise((r) => setTimeout(r, 10));
    expect(shown.map((a) => a.key)).toEqual(["human-err", "broken-err"]);
  } finally {
    (globalThis as { __ergaTimescale?: number }).__ergaTimescale = prevScale;
  }
});

// oracle-layout's (2026-12-11): the page's folder, its own word, after the pages origin named another server
// ("0/": the same host on another port; ".evil.example/": another host), and every reader's tab asked it for Erga's file
// and loaded again when it came. A file of Erga's is on the pages origin, whatever the folder says.
test("a file of Erga's release is on the pages origin, whatever folder the page says it is in", () => {
  for (const base of [".evil.example/", "@evil.example/", "0/", "//evil.example/", "/\\evil.example/", "https://evil.example/", ""])
    for (const url of ["/_erga/x.js", "_erga/x.js", "../_erga/x.js", "//evil.example/_erga/x.js"]) {
      const at = releaseFile(url, ORIGIN, base);
      expect(at == null || new URL(at).origin == ORIGIN, `${base} ${url}: ${at}`).toBe(true);
    }
  expect(releaseFile("/_erga/x.js", ORIGIN, "0/")).toBe(`${ORIGIN}/_erga/x.js`);
  expect(releaseFile("https://evil.example/_erga/x.js", ORIGIN, "/")).toBeNull();
});

// The editor's side of it (main.ts's onProblem): live.ts hears of a file of Erga's on the pages origin only, whatever
// folder the page names, and only as the page's word (pageMissed: the tab asks for the file itself, and a present file
// never reloads it), never as a miss the tab saw.
test("the page's word that a file of Erga's didn't load: live.ts hears of the file on the pages origin, as the page's word", () => {
  const told: string[] = [];
  const g = globalThis as { window?: unknown };
  const was = g.window;
  g.window = {
    ergaLive: {
      pageMissed: (_: string, url: string) => told.push(`page ${url}`),
      missed: (_: string, url: string) => told.push(`missed ${url}`),
    },
  };
  try {
    for (const base of [".evil.example/", "@evil.example/", "0/", "//evil.example/", "/\\evil.example/", "https://evil.example/", ""])
      for (const url of ["/_erga/x.js", "_erga/x.js", "../_erga/x.js"])
        ergaFileMissed({ kind: "resource", tag: "script", url }, base, ORIGIN);
    expect(told.filter((t) => !t.startsWith(`page ${ORIGIN}/`))).toEqual([]);
    told.length = 0;
    expect(ergaFileMissed({ kind: "resource", tag: "script", url: "../../_erga/chunk-76kp15ar.js" }, BASE, ORIGIN)).toBe(true);
    expect(ergaFileMissed({ kind: "resource", tag: "img", url: "pic.png" }, BASE, ORIGIN)).toBe(false);
    expect(ergaFileMissed({ kind: "script", message: "x", file: `${ORIGIN}/_erga/x.js`, line: 1 }, BASE, ORIGIN)).toBe(false);
    expect(told).toEqual([`page ${ORIGIN}/_erga/chunk-76kp15ar.js`]);
  } finally {
    g.window = was;
  }
});

// Each caller gives releaseFile the pages origin alone, and the page's folder apart (oracle-layout's survivors,
// 2026-12-11): a file of Erga's at its full address is Erga's in any folder, also one that would name another server
// after the origin; and a name in the page's folder is in that folder, never at the origin's root.
test("a file of Erga's is resolved at the page's folder on the pages origin, never at the origin joined to the folder", () => {
  const erga = `${ORIGIN}/_erga/x.js`;
  for (const base of ["0/", ".evil.example/"]) {
    expect(releaseFile(erga, ORIGIN, base)).toBe(erga);
    expect(describeProblem({ kind: "resource", tag: "script", url: erga }, base, ORIGIN)).toBeNull();
    expect(normalizePageProblem({ kind: "resource", tag: "script", url: erga }, base, `${ORIGIN}${BASE}`, "index.html", OWN)).toBeNull();
  }
  expect(releaseFile("_erga/x.js", ORIGIN, "/t/")).toBeNull();
  expect(releaseFile("../_erga/x.js", ORIGIN, "/t/")).toBe(erga);
  const told: string[] = [];
  const g = globalThis as { window?: unknown };
  const was = g.window;
  g.window = { ergaLive: { pageMissed: (_: string, url: string) => told.push(url) } };
  try {
    expect(ergaFileMissed({ kind: "resource", tag: "script", url: erga }, "0/", ORIGIN)).toBe(true);
    expect(ergaFileMissed({ kind: "resource", tag: "script", url: "_erga/x.js" }, "/t/", ORIGIN)).toBe(false);
    expect(told).toEqual([erga]);
  } finally {
    g.window = was;
  }
});
