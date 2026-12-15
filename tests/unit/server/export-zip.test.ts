import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sharedParts as buildSharedParts } from "../../../client/build-shared.ts";
import {
  collectSharedParts,
  detectErgaApis,
  OFFLINE_STUB_JS,
  rewriteOfflineCss,
  rewriteOfflineHtml,
  rewriteOfflineJs,
  rewriteOfflineSvg,
} from "../../../server/documents/export-zip.ts";

const TEMPLATES = join(import.meta.dir, "../../../templates");
const SHARED_DIR = join(TEMPLATES, "shared");
const built = buildSharedParts(SHARED_DIR);
const KNOWN_SHARED = new Set([...Object.keys(built.parts), "steps.js", "text.js"]);
const readShared = async (p: string) => {
  const bytes = built.text.get(p);
  return bytes ? new TextDecoder().decode(bytes) : null;
};

describe("export-zip template discovery, edge rewriters, and offline stub", () => {
  test("discovers transitive /erga/ assets for plain doc (css + fonts only, no Typst)", async () => {
    const html = readFileSync(join(TEMPLATES, "doc/index.html"), "utf8");
    const deps = await collectSharedParts({ "index.html": html }, KNOWN_SHARED, readShared);
    expect(deps).toContain("erga.css");
    expect(deps).toContain("fonts/literata.woff2");
    expect(deps).toContain("fonts/literata-italic.woff2");
    expect(deps).toContain("fonts/instrument-sans.woff2");
    expect(deps).toContain("fonts/inter-latin-normal.woff2");
    expect(deps.some((d) => d.startsWith("typst/"))).toBe(false);
  });

  test("discovers transitive /erga/ assets for Typst (engine, wasm parts, fonts, typeset)", async () => {
    const html = readFileSync(join(TEMPLATES, "typst/index.html"), "utf8");
    const deps = await collectSharedParts({ "index.html": html }, KNOWN_SHARED, readShared);
    expect(deps).toContain("erga.css");
    expect(deps).toContain("typeset.js");
    expect(deps).toContain("typeset.css");
    expect(deps).toContain("typst/engine.js");
    expect(deps).toContain("typst/worker.js");
    expect(deps).toContain("typst/typst.js");
    expect(deps).toContain("typst/renderer.wasm");
    expect(deps).toContain("typst/compiler.wasm.gz.0");
    expect(deps).toContain("typst/compiler.wasm.gz.1");
    expect(deps).toContain("typst/compiler.wasm.gz.2");
    expect(deps).toContain("typst/fonts/LibertinusSerif-Regular.otf");
  });

  test("typeset.js doc comment does not pull typst/ and <style> url(https://...) does not strip /erga/ refs", async () => {
    const html = `<!doctype html><html><head><style>body{background:url(https://example.com/x.png),url(/erga/fonts/literata.woff2)}</style><script type="module" src="/erga/typeset.js"></script><script>const s = "</style>"; const u = "/erga/sheet.css";</script></head><body></body></html>`;
    const deps = await collectSharedParts({ "index.html": html }, KNOWN_SHARED, readShared);
    expect(deps).toContain("typeset.js");
    expect(deps).toContain("typeset.css");
    expect(deps).toContain("fonts/literata.woff2");
    expect(deps).toContain("sheet.css");
    expect(deps.some((d) => d.startsWith("typst/"))).toBe(false);
  });

  test("discovers transitive /erga/ assets for slides, canvas, board, spreadsheet, canvas-slides", async () => {
    for (const [tpl, expected] of [
      ["slides", ["erga.css", "steps.js", "deck/slides.js", "controls.js", "local.js"]],
      ["canvas", ["erga.css", "canvas/canvas.js", "stage.js", "local.js"]],
      ["design-board", ["erga.css", "board/board.js", "stage.js"]],
      ["spreadsheet", ["erga.css", "sheet.css", "sheet.js", "sheet/core.js", "sheet/formula.js", "sheet/api.js", "controls.js"]],
      [
        "canvas-slides",
        [
          "erga.css",
          "talk/talk.css",
          "steps.js",
          "talk/talk.js",
          "talk/flight.js",
          "talk/picture.js",
          "talk/edit.js",
          "talk/speaker.js",
          "stage.js",
        ],
      ],
    ] as const) {
      const html = readFileSync(join(TEMPLATES, tpl, "index.html"), "utf8");
      const deps = await collectSharedParts({ "index.html": html }, KNOWN_SHARED, readShared);
      for (const need of expected) expect(deps, `${tpl} missing ${need}`).toContain(need);
      expect(
        deps.some((d) => d.startsWith("typst/")),
        `${tpl} must not vendor typst`
      ).toBe(false);
    }
  });

  test("rewrites custom index, directory/canonical/non-ASCII/escaping links, srcset, inline style/script, and headless stub", async () => {
    const docFiles = new Set(["home.html", "blog/index.html", "blog/post.html", "notes/résumé.html"]);
    const html = `<!doctype html><html><head><style>@import "/erga/sheet.css";</style></head><body><a href="blog">Blog</a><a href="blog/#top">Blog top</a><a href="/ada/handbook/blog/post?x=1#s">Post</a><a href="/ada/handbook">Root</a><a href="notes/r%C3%A9sum%C3%A9">Resume</a><a href="../../outside">Escape</a><a href="/ada/other">Other doc</a><a href="https://example.com/about">Ext</a><a href="#here">Hash</a><img src="x.png" srcset="/erga/fonts/literata.woff2 1x"><script type="module">import { sheets } from "/erga/sheet.js";</script></body></html>`;
    const out = await rewriteOfflineHtml(html, {
      filePath: "home.html",
      docFiles,
      docAddress: "/ada/handbook",
      index: "home.html",
      knownShared: KNOWN_SHARED,
      stubPath: null,
      stubErga: false,
      stubLlm: false,
    });
    expect(out).toContain('@import "./erga/sheet.css"');
    expect(out).toContain('srcset="./erga/fonts/literata.woff2 1x"');
    expect(out).toContain('import { sheets } from "./erga/sheet.js"');
    expect(out).toContain('href="blog/index.html"');
    expect(out).toContain('href="blog/index.html#top"');
    expect(out).toContain('href="blog/post.html?x=1#s"');
    expect(out).toContain('href="home.html"');
    expect(out).toContain('href="notes/r%C3%A9sum%C3%A9.html"');
    expect(out).toContain('href="../../outside"');
    expect(out).toContain('href="/ada/other"');
    expect(out).toContain('href="https://example.com/about"');
    expect(out).toContain('href="#here"');

    // No-<head> page still gets stub injected right after doctype.
    const headless = await rewriteOfflineHtml(`<!doctype html><p>hi</p>`, {
      filePath: "index.html",
      docFiles: new Set(["index.html"]),
      docAddress: "/ada/x",
      knownShared: KNOWN_SHARED,
      stubPath: "./erga/offline.js",
      stubErga: true,
      stubLlm: false,
    });
    expect(headless).toStartWith('<!doctype html><script src="./erga/offline.js" data-erga-page="index.html" data-erga-api="1"></script>');
  });

  test("rewrites nested CSS, JS, and SVG (including xlink:href) by depth", () => {
    expect(rewriteOfflineCss(`body{src:url("/erga/fonts/literata.woff2")}`, "styles/site.css", KNOWN_SHARED)).toBe(
      `body{src:url("../erga/fonts/literata.woff2")}`
    );
    expect(rewriteOfflineJs(`import x from "/erga/stage.js";`, "app/main.js", KNOWN_SHARED)).toBe(`import x from "../erga/stage.js";`);
    expect(
      rewriteOfflineSvg(
        `<svg><style>@import "/erga/erga.css";</style><image href="/erga/fonts/literata.woff2" xlink:href="/erga/erga.css"/></svg>`,
        "img/card.svg",
        KNOWN_SHARED
      )
    ).toBe(
      `<svg><style>@import "../erga/erga.css";</style><image href="../erga/fonts/literata.woff2" xlink:href="../erga/erga.css"/></svg>`
    );
  });

  test("detects window.erga, window.ergaLLM, and ES modules while ignoring comments", () => {
    const canvasHtml = readFileSync(join(TEMPLATES, "canvas/index.html"), "utf8");
    const canvasApi = readFileSync(join(TEMPLATES, "canvas/api.js"), "utf8");
    expect(detectErgaApis({ "index.html": canvasHtml, "api.js": canvasApi })).toEqual({
      erga: false,
      llm: false,
      modules: true,
    });
    expect(
      detectErgaApis({
        "index.html": `<!-- <script type="module">window.ergaLLM.status()</script> --><p>plain</p>`,
        "note.js": `// window.erga.url("about")`,
      })
    ).toEqual({ erga: false, llm: false, modules: false });
  });

  test("OFFLINE_STUB_JS defines window.erga.url and window.ergaLLM cleanly", async () => {
    const win: Record<string, any> = {};
    const doc = {
      currentScript: { dataset: { ergaPage: "blog/post.html", ergaApi: "1", ergaLlm: "1" } },
    };
    new Function("window", "document", OFFLINE_STUB_JS)(win, doc);

    expect(win.erga.address).toBe("");
    expect(win.erga.page).toBe("blog/post.html");
    expect(win.erga.url("about")).toBe("about.html");
    expect(win.erga.url("about.html")).toBe("about.html");
    expect(win.erga.url("blog/")).toBe("blog/index.html");
    expect(win.erga.url(".")).toBe("index.html");
    expect(win.erga.url("..")).toBe("../index.html");
    expect(win.erga.url("../#top")).toBe("../index.html#top");
    expect(win.erga.url("about?x=1#s")).toBe("about.html?x=1#s");
    expect(win.erga.url("#here")).toBe("#here");
    expect(win.erga.url("https://example.com/about")).toBe("https://example.com/about");
    expect(win.erga.url("/other")).toBe("/other");

    expect(await win.ergaLLM.status()).toEqual({ on: false, model: null, signedIn: false });
    let caught: any = null;
    try {
      await win.ergaLLM.ask("hi");
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught.code).toBe("off");
    expect(() => win.ergaLLM.signIn()).not.toThrow();
  });
});
