// view_page and eval_in_page behind the gate (server/identity/mode.ts, mode "gate"): the whole app in memory
// and the render (worker/render.ts) in a real browser, the tests' Chromium. The browser has no proof for a gate.
// Here there is no network: nothing listens at the app's address or at the documents', so a request that went out
// would fail. Erga answers each in process, as the person who called the tool where the viewer's own page asks,
// and as nobody everywhere else.
import * as Effect from "effect/Effect";
import { afterAll, expect, test } from "bun:test";
import { MAX_ANSWER, rendering, viewersPrefetch } from "../../../worker/render";
import { pdfRenderer } from "../../../worker/render-pdf";
import { ASK, type Caller } from "../../../gate/core.ts";
import { sessionOf } from "../../../server/identity/index.ts";
import { FETCHED } from "../../../shared/fetched";
import { calling, MANIFEST, server as app, textOf } from "../../helpers/app";
import { chromium, stopBrowser } from "../../helpers/browser";
import { quietConsole } from "../../helpers/quiet";

const ORIGIN = "https://erga.example";
const ADA: Caller = {
  kind: "person",
  p: "corp-oidc",
  sub: "sub-ada",
  email: "ada@example.com",
  name: "Ada",
  i: Date.now(),
  e: Date.now() / 1000 + 3600,
};
const PAGE = `<!doctype html><html><head><title>Notes</title><link rel="stylesheet" href="style.css"></head><body><h1>Notes behind the gate</h1><p>One.</p></body></html>`;
const WHOAMI = `fetch("/api/tools/whoami", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }).then((r) => r.json())`;

// (Each render logs its time.)
quietConsole();
afterAll(stopBrowser);

/**
 * A server behind a gate, with Ada (an admin) and a document of hers. `tool` runs an operation as the gate sends her
 * request on; `asked` is each request the server's browser made, as the app got it in process. `allow`: null for a
 * browser that pauses only Erga's own addresses (Cloudflare's), else our own (worker/render.ts). `content`: the
 * documents' domain (under the app's own name: one site, and one process in the browser).
 */
async function front(allow: string[] | null = [], content = "localhost") {
  const asked: { at: string; who: string | null }[] = [];
  /** What the requests for each `at` said they are for, and from where (Sec-Fetch-Dest and Sec-Fetch-Site), sorted. */
  const said: Record<string, string[]> = {};
  /** The sockets that the app accepted (at the test's own address: the server in memory has none): who asked, and what came. */
  const sockets: { who: string | null; origin: string | null; got: unknown[] }[] = [];
  const s = app({
    render: (server) =>
      rendering(chromium, {
        platform: server.platform,
        allow,
        erga: async (request) => {
          const url = new URL(request.url);
          const who = (await sessionOf(server.platform, request))?.login ?? null;
          const at = `${request.method} ${url.host}${url.pathname}`;
          asked.push({ at, who });
          said[at] = [
            ...new Set([...(said[at] ?? []), `${request.headers.get("sec-fetch-dest")}, ${request.headers.get("sec-fetch-site")}`]),
          ].sort();
          // The test's own address for a body: its bytes back, with what an app's answer may carry for a gate and a cookie.
          if (url.pathname.endsWith("/test/body"))
            return Response.json(
              { who, bytes: [...new Uint8Array(await request.arrayBuffer())] },
              { headers: { [ASK]: "out", "Set-Cookie": "kept=1; Path=/" } }
            );
          if (url.pathname.endsWith("/test/big")) return new Response(new Uint8Array(MAX_ANSWER + 1));
          if (!url.pathname.endsWith("/test/socket") || request.headers.get("upgrade") != "websocket") return server.erga(request);
          // An echo: text comes back as it is, bytes come back in reverse.
          const got: unknown[] = [];
          const heard: Record<string, (e: { data?: unknown; code?: number; reason?: string }) => void> = {};
          const webSocket = {
            accept() {},
            addEventListener: (type: string, f: (e: object) => void) => void (heard[type] = f),
            send(data: string | Uint8Array) {
              got.push(typeof data == "string" ? data : [...data]);
              queueMicrotask(() =>
                heard.message({ data: typeof data == "string" ? `echo ${data}` : new Uint8Array([...data].reverse()).buffer })
              );
            },
            close: (code?: number, reason?: string) => queueMicrotask(() => heard.close({ code: code ?? 1005, reason: reason ?? "" })),
          };
          sockets.push({ who, origin: request.headers.get("origin"), got });
          return { status: 101, webSocket } as unknown as Response;
        },
      }),
  });
  const admin = { login: "tester", admin: true };
  await Effect.runPromise(s.dir.setSignIn(admin, "anyone"));
  await Effect.runPromise(s.dir.config.set(admin, "usernames", "email"));
  (s.platform as { signIn: unknown }).signIn = {
    mode: "gate",
    at: "inside",
    sso: {
      idp: { sso: { authorize: "https://idp.example.com/a", client: "c", scope: "openid" } },
      exchange: async () => null,
    },
    devLogin: null,
    encryptionKey: "local:secret",
  };
  s.platform.pagesDomain = () => content;
  // The editor's built files: empty ones (the tests' server has no build), so the viewer's page loads without an error.
  s.platform.assets = async (request) => {
    const path = new URL(request.url).pathname;
    if (path == "/manifest.json") return Response.json(MANIFEST);
    return new Response("", { headers: { "Content-Type": path.endsWith(".css") ? "text/css" : "text/javascript" } });
  };
  const ask = (path: string, init: RequestInit = {}) => s.erga(calling(ORIGIN + path, ADA, { redirect: "manual", ...init }));
  const tool = async (name: string, args: object) => {
    const r = await ask(`/api/tools/${name}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: ORIGIN },
      body: JSON.stringify(args),
    });
    const body = (await r.json()) as { ok?: boolean; result?: unknown; error?: string };
    return { ok: r.ok && body.ok !== false, text: body.error ?? textOf(body.result), result: body.result as { type: string }[] };
  };
  await ask("/auth/sso");
  await Effect.runPromise(s.dir.users.setRole(admin, "ada", "admin"));
  const at = (await ask("/new")).headers.get("location")!.replace(/[?&]edit=?$/, "");
  const id = ((await (await ask(`${at}/api/doc`)).json()) as { docName: { id: string } }).docName.id;
  expect((await tool("write", { document: id, files: { "index.html": PAGE, "style.css": "h1 { color: rgb(1, 2, 3) }" } })).ok).toBe(true);
  /** An expression's value in the document's page, or (`shell`) in the viewer's own window. */
  const evaluate = async (expression: string, shell = false) => {
    const r = await tool("eval_in_page", { document: id, expression, ...(shell ? { shell: true } : {}) });
    expect(r.ok, r.text).toBe(true);
    return JSON.parse(r.text.split("\n\n")[0]);
  };
  return { s, tool, evaluate, id, pages: `https://${id}-ada.${content}`, asked, said, sockets };
}

test("the render refuses only the viewer's own prefetch of the page: all three of its headers, each 1, from the viewer, not a navigation", () => {
  const all = { "X-Erga-Parent-Fetch": "1", "x-erga-page": "1", "x-erga-ver": "1" };
  const theirs = { theirs: true, goes: false };
  expect(viewersPrefetch(all, theirs)).toBe(true);
  // Fewer headers: another request of the viewer's (keepParentFetchPage sends no x-erga-ver), which goes on.
  for (const h of Object.keys(all)) {
    const { [h]: _, ...rest } = all as Record<string, string>;
    expect(viewersPrefetch(rest, theirs), `without ${h}`).toBe(false);
    for (const [k, v] of Object.entries(rest)) expect(viewersPrefetch({ [k]: v }, theirs), `only ${k}`).toBe(false);
    expect(viewersPrefetch({ ...all, [h]: "0" }, theirs), `${h}: 0`).toBe(false);
  }
  // A navigation with them, and the request of a page that isn't the viewer's (the document's own), go on.
  expect(viewersPrefetch(all, { theirs: true, goes: true })).toBe(false);
  expect(viewersPrefetch(all, { theirs: false, goes: false })).toBe(false);
});

/** The documents on another site than the app's, and on the app's own (a name under it). */
const SITES = ["localhost", "pages.erga.example"];

for (const [browser, allow, content] of [
  ["our own browser", [], SITES[0]],
  ["Cloudflare's browser", null, SITES[0]],
  ["our own browser, the documents on the app's site", [], SITES[1]],
] as const)
  test(`view_page with a gate in front, in ${browser}: the page shows in Erga's viewer, with its files, and nothing goes to the network`, async () => {
    const { tool, evaluate, pages, asked, said } = await front(allow && [...allow], content);
    const view = await tool("view_page", { document: pages.slice(8, 16), at_ms: 0 });
    expect(view.ok, view.text).toBe(true);
    expect(view.text).toContain("Shown as its user sees it, in Erga's viewer.");
    expect(view.text).toContain("No script errors.");
    expect(view.result.some((c) => c.type == "image")).toBe(true);
    // The viewer's page and the frame's files both went to the app origin as Ada (no pass or cookie jar on the pages origin).
    const id = pages.slice(8, 16);
    expect(asked).toContainEqual({ at: `GET erga.example/d/${id}`, who: "ada" });
    expect(asked).toContainEqual({ at: `GET erga.example/d/${id}/files/index.html`, who: "ada" });
    expect(asked).toContainEqual({ at: `GET erga.example/d/${id}/files/style.css`, who: "ada" });
    expect(asked.filter((a) => a.at.startsWith(`GET ${pages.slice(8)}/ada/`))).toEqual([]);
    // Each said what a browser says of it: the window's page, the frame's page, the frame's CSS, the viewer's own request.
    expect(await evaluate(`fetch("/d/${id}/api/doc").then((r) => r.status)`, true)).toBe(200);
    expect(said[`GET erga.example/d/${id}`]).toEqual(["document, none"]);
    expect(said[`GET erga.example/d/${id}/files/index.html`]).toEqual(["empty, same-origin"]);
    // The frame asks for its page once each time the viewer loads: the viewer's prefetch of it is for a browser's
    // service worker, which this browser has none of (worker/render.ts).
    const times = (at: string) => asked.filter((a) => a.at == at).length;
    expect(times(`GET erga.example/d/${id}/files/index.html`)).toBe(times(`GET erga.example/d/${id}`));
    expect(said[`GET erga.example/d/${id}/files/style.css`]).toEqual(["empty, same-origin"]);
    expect(said[`GET erga.example/d/${id}/api/doc`]).toEqual(["null, same-origin"]);
    // The page's own fetch with the viewer's prefetch headers is not the viewer's: it goes on (worker/render.ts, viewersPrefetch).
    const prefetchy = `{ "x-erga-parent-fetch": "1", "x-erga-page": "1", "x-erga-ver": "1" }`;
    expect(await evaluate(`fetch("style.css", { headers: ${prefetchy} }).then((r) => r.status, String)`)).toBe(200);
    // The page itself: on the document's own origin, a secure one, with the stylesheet's colour.
    expect(
      await evaluate(
        `({ h1: document.querySelector("h1").textContent, color: getComputedStyle(document.querySelector("h1")).color, at: location.origin, secure: isSecureContext, cookie: document.cookie })`
      )
    ).toEqual({ h1: "Notes behind the gate", color: "rgb(1, 2, 3)", at: pages, secure: true, cookie: "" });
  }, 30_000);

test("view_page and eval_in_page work directly through /d/<id>/files/* with zero frame pass or service worker", async () => {
  const { tool, evaluate, id, pages, asked } = await front([], SITES[0]);
  asked.length = 0;
  const view = await tool("view_page", { document: id, at_ms: 0 });
  expect(view.ok, view.text).toBe(true);
  expect(view.text).toContain("No script errors.");
  expect(asked).toContainEqual({ at: `GET erga.example/d/${id}/files/index.html`, who: "ada" });
  expect(asked).toContainEqual({ at: `GET erga.example/d/${id}/files/style.css`, who: "ada" });
  expect(
    await evaluate(
      `({ h1: document.querySelector("h1").textContent, color: getComputedStyle(document.querySelector("h1")).color, at: location.origin })`
    )
  ).toEqual({ h1: "Notes behind the gate", color: "rgb(1, 2, 3)", at: pages });
}, 30_000);

test("a pinned typeface over 8 MiB is the browser's own to fetch, in the render and in the server's PDF: the app is not asked for it here; another answer over 8 MiB fails", async () => {
  const { s, evaluate, id, asked } = await front();
  const [sc, tc] = ["SC", "TC"].map((name) => FETCHED[`typst/fonts/NotoSerif${name}-Regular.otf`].at);
  const got = (path: string, method = "GET") =>
    `fetch("${ORIGIN}${path}", { method: "${method}", mode: "no-cors" }).then((r) => r.type, (e) => e.name)`;
  asked.length = 0;
  // (Nothing listens at the app's address here: the one that goes to the network fails. The smaller typeface is answered.)
  expect(await evaluate(`Promise.all([${got(sc)}, ${got(tc)}, ${got("/test/big")}])`)).toEqual(["TypeError", "opaque", "TypeError"]);
  await evaluate(got(sc, "POST"));
  const ats = asked.map((a) => a.at);
  expect(ats).not.toContain(`GET erga.example${sc}`);
  // (Only a GET goes out: any other request to that address stays here.)
  expect(ats).toContain(`POST erga.example${sc}`);
  expect(ats).toContain(`GET erga.example${tc}`);
  expect(ats).toContain("GET erga.example/test/big");
  // The PDF's browser (worker/render-pdf.ts): the page's own hook says what it got, as the PDF's bytes.
  const hook = `<!doctype html><html><body><script>window.ergaPdf = async () => new TextEncoder().encode(await ${got(sc)})</script></body></html>`;
  const paths: string[] = [];
  const erga = (request: Request) => (paths.push(new URL(request.url).pathname), s.erga(request));
  const pdf = await pdfRenderer(chromium, { platform: s.platform, erga, allow: [] })({
    ...{ id, owner: "ada", address: "/ada/notes", path: "index.html", index: "index.html", origin: ORIGIN },
    files: { "index.html": hook },
  });
  expect(new TextDecoder().decode(pdf.bytes)).toBe("TypeError");
  expect(paths).not.toContain(sc);
}, 30_000);

for (const content of SITES)
  test(`who asks, the documents under ${content}: the viewer's own page is the person, on this document, with no admin power; the document's page is nobody`, async () => {
    const { s, evaluate, id, pages, asked } = await front([], content);
    // Ada is an admin. In the viewer's window her agent's code is her, by the server's browser, without that power.
    const me = await evaluate(WHOAMI, true);
    expect(me.result).toMatchObject({ login: "ada", adminPower: false });
    expect(me.result.via).toContain("view of the page");
    // And only on this document: her list and the admin pages send it to sign in, and it has no page of tokens.
    expect(
      await evaluate(
        `Promise.all(["/d/${id}/api/doc", "/documents", "/admin", "/tokens"].map((p) => fetch(p, { redirect: "manual" }).then((r) => [r.status, r.type])))`,
        true
      )
    ).toEqual([
      [200, "basic"],
      [0, "opaqueredirect"],
      [0, "opaqueredirect"],
      [404, "basic"],
    ]);
    // A body goes on with its bytes, a Blob's too. The answer brings the page no cookie, and nothing meant for a gate.
    expect(
      await evaluate(
        `fetch("/d/${id}/test/body", { method: "POST", body: new Blob([new Uint8Array([0, 255, 1]), "é"]) }).then(async (r) => ({ ...(await r.json()), ask: r.headers.get("${ASK}"), cookie: document.cookie }))`,
        true
      )
    ).toEqual({ who: "ada", bytes: [0, 255, 1, 195, 169], ask: null, cookie: "" });
    // The document's page is its authors' code: what it asks of the app is nobody's, and the app's answer is not for it to read.
    asked.length = 0;
    const tried = await evaluate(
      `Promise.all([
      fetch("${ORIGIN}/d/${id}/api/doc").then((r) => r.status, () => "refused"),
      fetch("${ORIGIN}/d/${id}/api/doc", { mode: "no-cors" }).then((r) => r.type, () => "refused"),
      fetch("/d/${id}/api/doc", { headers: { "x-erga-caller": "${Buffer.from(JSON.stringify(ADA)).toString("base64url")}", Authorization: "Bearer x" } }).then((r) => r.status),
    ])`
    );
    expect(tried).toEqual(["refused", "opaque", 403]);
    // (The viewer's own page asks for the same address, and that one is Ada's.)
    expect(await evaluate(`fetch("/d/${id}/api/doc").then((r) => r.status)`, true)).toBe(200);
    const doc = asked.filter((a) => a.at.endsWith("/api/doc"));
    expect(doc.filter((a) => a.who).map((a) => a.at)).toEqual([`GET erga.example/d/${id}/api/doc`]);
    expect(
      doc
        .filter((a) => !a.who)
        .map((a) => a.at)
        .sort()
    ).toEqual([`GET erga.example/d/${id}/api/doc`, `GET erga.example/d/${id}/api/doc`, `GET ${pages.slice(8)}/d/${id}/api/doc`].sort());
    // (The gate's own way in still requires proof.)
    expect((await s.fetch(`${ORIGIN}/d/${id}/api/doc`)).status).toBe(401);
  }, 30_000);

for (const content of SITES)
  test(`a page's socket to Erga, the documents under ${content}: answered in process too; the viewer's is the person's, the document's page's is nobody's`, async () => {
    const { evaluate, id, pages, sockets } = await front([], content);
    const talk = (address: string) => `new Promise((done) => {
    const ws = new WebSocket("${address}"), heard = [];
    ws.binaryType = "arraybuffer";
    ws.onopen = () => (ws.send("hi"), ws.send(new Uint8Array([1, 2, 3])));
    ws.onmessage = (e) => {
      heard.push(typeof e.data == "string" ? e.data : [...new Uint8Array(e.data)]);
      if (heard.length == 2) ws.close(1000, "done");
    };
    ws.onclose = (e) => done({ heard, code: e.code, reason: e.reason, state: ws.readyState });
  })`;
    const said = { heard: ["echo hi", [3, 2, 1]], code: 1000, reason: "done", state: 3 };
    // (An address of the document's own: the viewer's page is its person only there.)
    expect(await evaluate(talk(`wss://erga.example/d/${id}/test/socket`), true)).toEqual(said);
    expect(await evaluate(talk(`wss://erga.example/d/${id}/test/socket`))).toEqual(said);
    // The document's page calls the render itself, with no socket of the page's, and by the class's other name: nobody's too.
    const direct = `__ergaSocket(JSON.stringify({ op: "open", id: 99, url: "wss://erga.example/d/${id}/test/socket" }))`;
    const named = talk(`wss://erga.example/d/${id}/test/socket`).replace("new WebSocket(", "new WebSocket.prototype.constructor(");
    expect(await evaluate(`(${direct}, ${named})`)).toEqual(said);
    expect(sockets).toEqual([
      { who: "ada", origin: ORIGIN, got: ["hi", [1, 2, 3]] },
      { who: null, origin: pages, got: ["hi", [1, 2, 3]] },
      { who: null, origin: pages, got: [] },
      { who: null, origin: pages, got: ["hi", [1, 2, 3]] },
    ]);
    // The room's socket, which the server in memory does not accept: the page hears that it closed, as from a network.
    expect(
      await evaluate(
        `new Promise((done) => { const ws = new WebSocket("wss://erga.example/api/news"); ws.onclose = (e) => done(e.code); })`,
        true
      )
    ).toBe(1006);
  }, 30_000);
