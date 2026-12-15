// The shared parts (templates/shared/, at /erga/<path>): how the build lists them, how the server gives them out
// (text as written and checked on each visit; any other file from its exact build; a large one from the blob store),
// and how agents read them as the document /erga/shared with the tools they have for any document.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { templates } from "../../../client/build";
import { aboutOf, indexJson, sharedParts } from "../../../client/build-shared";
import { sharedBuildOf, type AssetManifest } from "../../../shared/assets";
import { FETCHED } from "../../../shared/fetched";
import { sha256Hex } from "../../../shared/bytes";
import { analyzeHtml } from "../../../shared/manuscript";
import { TEMPLATE_IDS } from "../../../shared/page-editor";
import guide from "../../../templates/AGENTS.md" with { type: "text" };
import { bring } from "../../../server/pages/fetched.ts";
import { buildsAt } from "../../../server/pages/shared.ts";
import { TEMPLATES } from "../../../server/pages/templates.ts";
import { MANIFEST, mcp, person, server, signedOut } from "../../helpers/app";
import { MemoryBlobs } from "../../helpers/memory-store";

/** The world's fetch for a test: each address asked, answered by `answer`. */
async function withFetch<T>(
  answer: (url: string, init?: RequestInit) => Response | Promise<Response>,
  run: (asked: string[]) => Promise<T>
): Promise<T> {
  const real = globalThis.fetch,
    asked: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input == "string" ? input : input instanceof URL ? input.href : input.url;
    asked.push(url);
    return answer(url, init);
  }) as typeof fetch;
  try {
    return await run(asked);
  } finally {
    globalThis.fetch = real;
  }
}

test("a pinned typeface is no part of the build: its address goes on to its exact build, which the server fetches one time from its pinned address; no other address makes it fetch", async () => {
  const { manifest, assets } = await shared();
  const s = server({ manifest, assets });
  for (const [path, font] of Object.entries(FETCHED)) {
    expect(manifest.shared?.[path]).toBeUndefined();
    const to = await s.fetch(`/erga/${path}`, { headers: signedOut() });
    expect([to.status, to.headers.get("location")]).toEqual([302, font.at]);
  }
  const { at, sha256, from } = FETCHED["typst/fonts/NotoSerifSC-Regular.otf"];
  await withFetch(
    () => new Response(FONT),
    async (asked) => {
      // A sha-256 that the list does not name, or a listed one under another name: a 404, and nothing is fetched.
      const other = await sha256Hex(FONT);
      for (const path of [`/_erga/shared/${other}/NotoSerifSC-Regular.otf`, `/_erga/shared/${sha256}/x.otf`])
        expect((await s.fetch(path, { headers: signedOut() })).status).toBe(404);
      expect(asked).toEqual([]);
      // The store lacks the typeface: the server asks its pinned address. What came is not the file: a 404 that
      // nothing keeps, and the store stays without it.
      const before = await s.fetch(at, { headers: signedOut() });
      expect([before.status, before.headers.get("cache-control")]).toEqual([404, "no-store"]);
      expect(asked).toEqual([from]);
      expect(s.blobs.data.has(sha256)).toBe(false);
      // (The store has it. Here: other bytes under its name, straight into the test's store.) It comes from there.
      s.blobs.data.set(sha256, FONT);
      const got = await s.fetch(at, { headers: signedOut() });
      expect([got.status, got.headers.get("content-type"), got.headers.get("cache-control")]).toEqual([
        200,
        "font/otf",
        "public, max-age=31536000, immutable",
      ]);
      expect(new Uint8Array(await got.arrayBuffer())).toEqual(FONT);
      expect(asked).toEqual([from]);
    }
  );
  // A typeface of the list whose bytes do come (one of the test's own, on the list for this test): the ask that
  // brings it in has it, in that same answer, and the next comes from the store. An ask for a part of it that it
  // has not is no reason to fetch it again.
  const mine = await sha256Hex(ENGINE);
  const own = {
    size: ENGINE.length,
    type: "font/otf",
    about: "",
    sha256: mine,
    at: `/_erga/shared/${mine}/Mine.otf`,
    from: "https://fonts.example/Mine.otf",
  };
  FETCHED["typst/fonts/Mine.otf"] = own;
  try {
    await withFetch(
      () => new Response(ENGINE),
      async (asked) => {
        for (let i = 0; i < 2; i++) {
          const got = await s.fetch(own.at, { headers: signedOut() });
          expect([got.status, got.headers.get("content-type")]).toEqual([200, "font/otf"]);
          expect(new Uint8Array(await got.arrayBuffer())).toEqual(ENGINE);
        }
        expect((await s.fetch(own.at, { headers: { ...signedOut(), Range: "bytes=99999-" } })).status).toBe(404);
        expect(asked).toEqual([own.from]);
      }
    );
  } finally {
    delete FETCHED["typst/fonts/Mine.otf"];
  }
});

test("a pinned typeface comes into the store by one fetch at a time, exactly its bytes; after a failure it is not tried again for five minutes", async () => {
  const blobs = new MemoryBlobs();
  const said: string[] = [],
    log = console.log;
  console.log = (line: string) => void said.push(line);
  let time = 0;
  const now = () => time;
  const part = async (bytes: Uint8Array, name: string) => ({
    sha256: await sha256Hex(bytes),
    size: bytes.length,
    from: `https://fonts.example/${name}`,
  });
  try {
    // Two ask at once: one fetch, both have it; the store has the bytes, and nobody fetches again.
    const good = await part(ENGINE, "Good.otf");
    let go!: () => void;
    const held = new Promise<void>((done) => (go = done));
    await withFetch(
      async () => (await held, new Response(ENGINE)),
      async (asked) => {
        const both = [bring(good, blobs, now), bring(good, blobs, now)];
        go();
        expect(await Promise.all(both)).toEqual([true, true]);
        expect(asked).toEqual([good.from]);
        expect(await blobs.bytes(good.sha256)).toEqual(ENGINE);
      }
    );
    expect(said).toEqual([`erga: the typeface Good.otf (${ENGINE.length} bytes): kept in the blob store`]);
    // Wrong bytes, too many, too few, an answer that is no file, no answer in the fetch's time (it has a limit): not
    // kept, each with its reason in the log.
    const late = (_: string, init?: RequestInit): Response => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      throw new DOMException("no answer in time", "TimeoutError");
    };
    const cases: [string, (url: string, init?: RequestInit) => Response, string][] = [
      ["Late.otf", late, "no answer in time"],
      ["Other.otf", () => new Response(ENGINE.map((b) => b ^ 1)), "the bytes are not those that the list names"],
      ["Long.otf", () => new Response(new Uint8Array(ENGINE.length + 1)), `what came is not ${ENGINE.length} bytes`],
      ["Short.otf", () => new Response(ENGINE.subarray(1)), `what came is not ${ENGINE.length} bytes`],
      ["Gone.otf", () => new Response("no", { status: 503 }), "its address answered 503"],
    ];
    for (const [name, answer, why] of cases) {
      // (Each its own file: other bytes, so another sha-256.)
      const bad = await part(new TextEncoder().encode(name), name);
      const want = /Gone|Late/.test(name) ? bad : { ...bad, size: ENGINE.length };
      await withFetch(answer, async (asked) => {
        expect(await bring(want, blobs, now)).toBe(false);
        // Not again within five minutes; then one more try.
        time += 299_000;
        expect(await bring(want, blobs, now)).toBe(false);
        expect(asked).toEqual([want.from]);
        time += 1_000;
        expect(await bring(want, blobs, now)).toBe(false);
        expect(asked).toEqual([want.from, want.from]);
      });
      expect(await blobs.head(want.sha256)).toBeNull();
      expect(said.at(-1)).toBe(`erga: the typeface ${name} (${want.size} bytes): not fetched (${why}): the next try is in five minutes`);
    }
  } finally {
    console.log = log;
  }
});

const CSS = "/* The minimal Erga look. */\n:root { --ink: #111; }\n";
const JS = "// Small controls in Erga's look.\n// More.\nexport const keyRow = () => null;\n";
const FONT = new Uint8Array([119, 79, 70, 50, 0, 1, 2, 3]);
const ENGINE = new Uint8Array(4096).map((_, i) => i % 251);

/** A build's list with four shared files and a library, and the static files that hold them (the engine is in neither: it is large). */
async function shared() {
  const [css, js, font, engine] = await Promise.all([CSS, JS, FONT, ENGINE].map((b) => sha256Hex(b)));
  const manifest: AssetManifest = {
    ...MANIFEST,
    shared: {
      "controls.js": { size: JS.length, type: "text/javascript; charset=utf-8", about: "Small controls in Erga's look.", sha256: js },
      "erga.css": { size: CSS.length, type: "text/css; charset=utf-8", about: "The minimal Erga look.", sha256: css },
      "fonts/inter.woff2": { size: FONT.length, type: "font/woff2", about: "", sha256: font, at: `/_erga/shared/${font}/inter.woff2` },
      "steps.js": { size: 1000, type: "text/javascript; charset=utf-8", about: "A presentation's steps.", library: "steps.js" },
      "typst/compiler.wasm": {
        size: ENGINE.length,
        type: "application/wasm",
        about: "",
        sha256: engine,
        at: `/_erga/shared/${engine}/compiler.wasm`,
      },
    },
  };
  const assets = { "/erga/erga.css": CSS, "/erga/controls.js": JS, [`/_erga/shared/${font}/inter.woff2`]: FONT };
  return { manifest, assets, css, font, engine };
}

test("the build lists each shared file: text as written with what its first comment says, any other file by its sha-256", async () => {
  expect(aboutOf("/* The look.\n * More. */\nbody{}")).toBe("The look.");
  expect(aboutOf("/**\n * A module.\n */\nexport {}")).toBe("A module.");
  expect(aboutOf("// One line.\n// Two.\nlet a;")).toBe("One line.");
  expect(aboutOf("<!-- A page. -->\n<p></p>")).toBe("A page.");
  expect(aboutOf('{"a":1}')).toBe("");
  const dir = mkdtempSync(join(tmpdir(), "erga-shared-"));
  try {
    mkdirSync(join(dir, "fonts"));
    writeFileSync(join(dir, "erga.css"), CSS);
    writeFileSync(join(dir, "fonts/inter.woff2"), FONT);
    const { parts, text, builds } = sharedParts(dir);
    const font = await sha256Hex(FONT);
    expect(parts["erga.css"]).toEqual({
      size: CSS.length,
      type: "text/css; charset=utf-8",
      about: "The minimal Erga look.",
      sha256: await sha256Hex(CSS),
    });
    expect(parts["fonts/inter.woff2"]).toEqual({
      size: 8,
      type: "font/woff2",
      about: "",
      sha256: font,
      at: `/_erga/shared/${font}/inter.woff2`,
    });
    expect([...text.keys()]).toEqual(["erga.css"]);
    expect([...builds.keys()]).toEqual([`shared/${font}/inter.woff2`]);
    expect(sharedBuildOf(parts["fonts/inter.woff2"].at!)).toBe(font);
    expect(sharedBuildOf("/_erga/main-aaaa1111.js")).toBeNull();
    const index = JSON.parse(indexJson(parts));
    expect(index.parts.map((p: { address: string }) => p.address)).toEqual(["/erga/erga.css", "/erga/fonts/inter.woff2"]);
    expect(index.parts[0].about).toBe("The minimal Erga look.");
    // The build makes these two addresses itself: a file there is refused.
    writeFileSync(join(dir, "index.json"), "{}");
    expect(() => sharedParts(dir)).toThrow(/index\.json/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the text-editor guide examples expose the promised editable text", () => {
  const htmlExamples = [
    ...[...guide.matchAll(/(?:Good|Bad):\s*`(<section>[\s\S]*?<\/section>)`/g)].map(([, html]) => html),
    ...[
      ...guide.matchAll(
        /`(<script type="application\/json" data-copy>[\s\S]*?<\/script>)`\n\s*`(<button data-copy-key=[\s\S]*?<\/button>)`/g
      ),
    ].map(([, script, button]) => `${script}\n${button}`),
  ];
  const examples = htmlExamples.map((html) =>
    analyzeHtml(html).units.map((u) =>
      u.runs
        .filter((r) => r.editable)
        .map((r) => r.text)
        .join("")
    )
  );
  // The third example has no prose. Its script supplies the button label from JSON.
  expect(examples).toEqual([["Birds", "At dawn"], ["At dawn 12"], []]);
});

test("the New menu's templates are the folders of templates/ that say what they are, in their order; shared is none", () => {
  expect(templates().map((t) => [t.id, t.files])).toEqual([
    ["page", "doc"],
    ["slides", "slides"],
    ["canvas-slides", "canvas-slides"],
    ["canvas", "canvas"],
    ["design-board", "design-board"],
    ["animation", "animation"],
    ["scene", "scene"],
    ["project", "project"],
    ["spreadsheet", "spreadsheet"],
    ["typst", "typst"],
  ]);
  expect(TEMPLATES).toEqual(templates());
  expect(TEMPLATES.map((t) => t.id).sort()).toEqual([...TEMPLATE_IDS].sort());
});

test("/erga/<path>: text as written and checked on each visit; any other file sent to its exact build; a path that names none is never kept", async () => {
  const { manifest, assets, css, font } = await shared();
  const s = server({ manifest, assets });
  const get = (path: string, headers: Record<string, string> = {}) => s.fetch(path, { headers: { ...signedOut(), ...headers } });
  const sheet = await get("/erga/erga.css");
  expect([sheet.status, await sheet.text()]).toEqual([200, CSS]);
  expect(sheet.headers.get("content-type")).toBe("text/css; charset=utf-8");
  expect(sheet.headers.get("cache-control")).toBe("no-cache");
  expect(sheet.headers.get("etag")).toBe(`"${css}"`);
  expect(sheet.headers.get("access-control-allow-origin")).toBe("*");
  const again = await get("/erga/erga.css", { "If-None-Match": `"${css}"` });
  expect([again.status, await again.text()]).toEqual([304, ""]);
  // A typeface: on to its exact build, which is kept for a year.
  const sent = await get("/erga/fonts/inter.woff2");
  expect([sent.status, sent.headers.get("location"), sent.headers.get("cache-control")]).toEqual([
    302,
    `/_erga/shared/${font}/inter.woff2`,
    "no-cache",
  ]);
  const exact = await get(sent.headers.get("location")!);
  expect(new Uint8Array(await exact.arrayBuffer())).toEqual(FONT);
  expect(exact.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  // A library keeps its address and its one line (and returns 304 on matching ETag); a person who opens the agents' address gets the list.
  const room = await get("/erga/room.js");
  expect(await room.text()).toBe('import "/_erga/frame-bbbb2222.js";\n');
  const room304 = await get("/erga/room.js", { "If-None-Match": room.headers.get("etag")! });
  expect([room304.status, await room304.text()]).toEqual([304, ""]);
  const textLib = await get("/erga/text.js");
  expect(await textLib.text()).toBe("window.ergaEditor?.register({ text: true });\n");
  const text304 = await get("/erga/text.js", { "If-None-Match": textLib.headers.get("etag")! });
  expect([text304.status, await text304.text()]).toEqual([304, ""]);
  expect((await get("/erga/text/editor.js")).status).toBe(404);
  expect((await get("/erga/shared")).headers.get("location")).toBe("/erga/index.json");
  const none = await get("/erga/nothing.css");
  expect([none.status, none.headers.get("cache-control")]).toEqual([404, "no-store"]);
  // From a document's own origin, an exact build is at the app's origin (one address for every document), but not
  // behind a gate in front, which refuses a request with no cookie.
  const at = (app: string | null, mode: string, host: string) =>
    buildsAt({ deploy: { app }, signIn: { mode } } as never, new URL(`https://${host}/erga/fonts/inter.woff2`));
  expect(at("erga.example.com", "oauth", "aaaaaaaa-ada.example-pages.com")).toBe("https://erga.example.com");
  expect([
    at("erga.example.com", "oauth", "erga.example.com"),
    at("erga.example.com", "gate", "aaaaaaaa-ada.example-pages.com"),
    at(null, "oauth", "localhost"),
  ]).toEqual(["", "", ""]);
  // A document's own origin gives them out too: a page links /erga/<path> with no host.
  const page = await s.fetch("http://aaaaaaaa-ada.localhost/erga/erga.css");
  expect([page.status, await page.text()]).toEqual([200, CSS]);
  // And a custom domain, whose published pages link them the same way: of Erga's, that is all it gives out.
  const site = server({ manifest, assets, domains: ["site.test"] });
  const there = await site.fetch("https://site.test/erga/erga.css");
  expect([there.status, await there.text()]).toEqual([200, CSS]);
  expect((await site.fetch("https://site.test/documents")).status).toBe(404);
});

test("a shared part too large for the static files comes from the blob store, whole or a range of it; no other blob does", async () => {
  const { manifest, assets, engine } = await shared();
  const s = server({ manifest, assets });
  const at = `/_erga/shared/${engine}/compiler.wasm`;
  // (The deploy has not put it in the store yet.)
  const before = await s.fetch(at, { headers: signedOut() });
  expect([before.status, before.headers.get("cache-control")]).toEqual([404, "no-store"]);
  await s.blobs.put(engine, ENGINE, ENGINE.length);
  const whole = await s.fetch(at, { headers: signedOut() });
  expect(whole.status).toBe(200);
  expect(whole.headers.get("content-type")).toBe("application/wasm");
  expect(whole.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  expect(whole.headers.get("access-control-allow-origin")).toBe("*");
  expect(new Uint8Array(await whole.arrayBuffer())).toEqual(ENGINE);
  const range = await s.fetch(at, { headers: { ...signedOut(), Range: "bytes=0-9" } });
  expect([range.status, range.headers.get("content-range")]).toEqual([206, `bytes 0-9/${ENGINE.length}`]);
  expect(new Uint8Array(await range.arrayBuffer())).toEqual(ENGINE.subarray(0, 10));
  // A person's file is in the same store, under its sha-256: no address here gives it out.
  const secret = new TextEncoder().encode("<script>alert(1)</script>");
  const hash = await sha256Hex(secret);
  await s.blobs.put(hash, secret, secret.length);
  for (const name of ["compiler.wasm", "x.html"])
    expect((await s.fetch(`/_erga/shared/${hash}/${name}`, { headers: signedOut() })).status).toBe(404);
  // Nor the engine under another name (its type is the list's).
  expect((await s.fetch(`/_erga/shared/${engine}/x.html`, { headers: signedOut() })).status).toBe(404);
});

test("agents read the shared parts as the document /erga/shared: ls, read and grep; cp copies one into a document; nothing changes them", async () => {
  const { manifest, assets, font, engine } = await shared();
  const s = server({ manifest, assets });
  await s.blobs.put(engine, ENGINE, ENGINE.length);
  const p = await person(s);
  const ls = await p.tool("ls", { document: "/erga/shared" });
  expect(ls.result.canEdit).toBe(false);
  expect(ls.result.entries.map((e: { path: string; kind: string; size: number }) => [e.path, e.kind, e.size])).toEqual([
    ["controls.js", "text", JS.length],
    ["erga.css", "text", CSS.length],
    ["fonts/inter.woff2", "file", 8],
    ["steps.js", "library", 1000],
    ["typst/compiler.wasm", "file", ENGINE.length],
  ]);
  expect(ls.result.entries[1]).toMatchObject({ address: "/erga/erga.css", about: "The minimal Erga look." });
  expect(ls.result.note).toContain("copy it into the document");
  expect(
    (await p.tool("ls", { document: `${p.origin}/erga/shared`, path: "fonts" })).result.entries.map((e: { path: string }) => e.path)
  ).toEqual(["fonts/inter.woff2"]);
  const text = (r: { result?: { text?: string }[] | unknown }) => (r.result as { text: string }[])[0].text;
  expect(text(await p.tool("read", { document: "/erga/shared", path: "erga.css" }))).toBe(CSS);
  expect(text(await p.tool("read", { document: "/erga/shared", path: "*.js" }))).toBe(`[controls.js]\n${JS}`);
  expect(text(await p.tool("read", { document: "/erga/shared", path: "fonts/inter.woff2" }))).toContain(
    "Link it at /erga/fonts/inter.woff2"
  );
  expect(text(await p.tool("read", { document: "/erga/shared", path: "steps.js" }))).toContain('src="/erga/steps.js"');
  expect(text(await p.tool("grep", { document: "/erga/shared", pattern: "keyRow|--ink" }))).toBe(
    "controls.js:3:export const keyRow = () => null;\nerga.css:2::root { --ink: #111; }"
  );
  expect((await p.tool("read", { document: "/erga/shared", path: "nope.css" })).status).toBe(404);
  // Nobody changes them: every other tool says so, and how to copy one.
  for (const [name, args] of [
    ["edit", { path: "erga.css", edits: [{ oldText: "#111", newText: "#222" }] }],
    ["rm", { path: "erga.css" }],
    ["versions", {}],
  ] as const) {
    const r = await p.tool(name, { document: "/erga/shared", ...args });
    expect([name, r.status, /nobody can change/.test(r.error ?? "")]).toEqual([name, 403, true]);
  }
  // cp: text as text, a typeface as a blob, the large engine by its ref (it is in the store already), into the caller's document.
  const id = await p.make();
  const copied = await p.tool("cp", { document: "/erga/shared", from: "erga.css", to: "look/", to_document: id });
  expect(copied.result.written).toEqual(["look/erga.css"]);
  expect(await (await p.get(`/d/${id}/doc/look/erga.css`)).text()).toBe(CSS);
  const had = new Set(s.blobs.data.keys());
  const rest = await p.tool("cp", { document: "/erga/shared", from: ".", to: "erga/", to_document: id });
  expect(rest.result.written.sort()).toEqual(["erga/controls.js", "erga/erga.css", "erga/fonts/inter.woff2", "erga/typst/compiler.wasm"]);
  expect(new Uint8Array(await (await p.get(`/d/${id}/doc/erga/fonts/inter.woff2`)).arrayBuffer())).toEqual(FONT);
  expect(new Uint8Array(await (await p.get(`/d/${id}/doc/erga/typst/compiler.wasm`)).arrayBuffer())).toEqual(ENGINE);
  // A new blob: the typeface. The engine's was there. (Not by their number: a version of the document that is cut
  // meanwhile keeps its text files in the store too. Was a failure of the gate on a busy machine: 4 blobs, not 3.)
  expect([had.has(font), s.blobs.data.has(font), had.has(engine)]).toEqual([false, true, true]);
  // Not into a document that the caller may only read, and not with no document named.
  const other = await person(s);
  expect(
    (await other.tool("cp", { document: "/erga/shared", from: "erga.css", to: "erga.css", to_document: id })).status
  ).toBeGreaterThanOrEqual(403);
  expect((await p.tool("cp", { document: "/erga/shared", from: "erga.css", to: "erga.css" })).status).toBe(400);
  // An outside agent learns of them from the manual, and reads them with its token.
  const token = await p.token();
  const hello = (await mcp(s, token, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {} },
  })) as {
    body?: { result?: { instructions?: string } };
  };
  expect(JSON.stringify(hello)).toContain("/erga/shared");
});
