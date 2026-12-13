// `bun erga live` (deploy/live/evidence.ts): what a failed check keeps, and that none of it holds a secret.

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Browser } from "playwright-core";
import { checked, evidenceOf, tracedContext } from "../../../../deploy/live/evidence.ts";
import { watchPage } from "../../../../deploy/live/helpers.ts";
import { fail, pass } from "../../../../deploy/live/session.ts";

// Each is in one place only that tells it a secret, but the cookie that the browser sends back: a rule that fails keeps its own.
const SECRETS = [
  "PASSWORD-1",
  "COOKIEVALUE123",
  "SETCOOKIEVALUE1",
  "LISTCOOKIEVALUE",
  "BEARERVALUE123",
  "TOKENVALUE12345",
  "CODEVALUE123",
  "STATEVALUE123",
  "SHARETOKEN1234",
];
const line = (...events: unknown[]) => `${events.map((e) => JSON.stringify(e)).join("\n")}\n`;
const header = (name: string, value: string) => ({ name, value });

/** A trace as Playwright writes it: a sign-in post, its callback, and three pages: page@a showed a token, page@c a share link. */
const TRACE: Record<string, string> = {
  "trace.network": line(
    {
      type: "resource-snapshot",
      snapshot: {
        pageref: "page@b",
        startedDateTime: "2026-12-13T19:00:00.000Z",
        request: {
          method: "POST",
          url: "https://issuer.example.com/login",
          headers: [header("Cookie", "erga=COOKIEVALUE123; theme=dark"), header("Authorization", "Bearer BEARERVALUE123")],
          cookies: [{ name: "erga", value: "COOKIEVALUE123" }],
          postData: {
            mimeType: "application/x-www-form-urlencoded",
            text: "who=bob&pass=PASSWORD-1",
            params: [header("who", "bob"), header("pass", "PASSWORD-1")],
            _file: "resources/body.dat",
          },
        },
        response: {
          status: 302,
          headers: [
            header("set-cookie", "erga=COOKIEVALUE123; Path=/; HttpOnly\nout=SETCOOKIEVALUE1; Max-Age=0"),
            header("x-erga-token", "TOKENVALUE12345"),
          ],
          redirectURL: "https://live.example.com/cb?code=CODEVALUE123&state=STATEVALUE123&next=/documents",
        },
      },
    },
    {
      type: "resource-snapshot",
      snapshot: {
        pageref: "page@b",
        startedDateTime: "2026-12-13T19:00:01.000Z",
        request: {
          method: "GET",
          url: "https://live.example.com/cb?code=CODEVALUE123&state=STATEVALUE123&next=/documents",
          headers: [],
          queryString: [header("code", "CODEVALUE123"), header("next", "/documents")],
        },
        response: { status: -1, headers: [], content: { _file: "resources/page.html" } },
      },
    }
  ),
  "trace.trace": line(
    { type: "before", callId: "call@1", method: "fill", params: { selector: "input[name=pass]", value: "PASSWORD-1" } },
    { type: "log", callId: "call@1", message: '  fill("PASSWORD-1")' },
    { type: "log", callId: "call@3", message: "goto https://live.example.com/doc?t=<masked>: Timeout" },
    {
      type: "after",
      callId: "call@2",
      result: { cookies: [{ name: "issuer_session", value: "LISTCOOKIEVALUE", domain: "issuer.example.com" }] },
    },
    {
      type: "frame-snapshot",
      snapshot: {
        pageId: "page@b",
        frameUrl: "https://live.example.com/cb?code=CODEVALUE123&state=STATEVALUE123",
        html: ["INPUT", { __playwright_value_: "PASSWORD-1", type: "password" }],
      },
    },
    { type: "frame-snapshot", snapshot: { pageId: "page@a", html: ["P", {}, "Your token: TOKENVALUE12345"] } },
    { type: "frame-snapshot", snapshot: { pageId: "page@c", html: ["INPUT", { value: "https://live.example.com/s/#SHARETOKEN1234" }] } },
    { type: "screencast-frame", pageId: "page@a", file: "screencast/page@a-1.jpeg" },
    { type: "screencast-frame", pageId: "page@c", file: "screencast/page@c-1.jpeg" },
    { type: "screencast-frame", pageId: "page@b", file: "screencast/page@b-1.jpeg" }
  ),
  "resources/body.dat": "who=bob&pass=PASSWORD-1",
  "resources/page.html": `<a href="https://live.example.com/s/#SHARETOKEN1234">link</a> <script>var c = "COOKIEVALUE123"</script>`,
  "resources/dot.png": "bytes ?t=PIXELS&",
  "screencast/page@a-1.jpeg": "pixels of a token",
  "screencast/page@b-1.jpeg": "pixels of dots",
  "screencast/page@c-1.jpeg": "pixels of a share link",
};

/** A later trace of the round: a page shows the token of TRACE, with no header to tell that it is one. */
const LATER: Record<string, string> = {
  "trace.trace": line(
    { type: "frame-snapshot", snapshot: { pageId: "page@d", html: ["P", {}, "Your token: TOKENVALUE12345"] } },
    { type: "screencast-frame", pageId: "page@d", file: "screencast/page@d-1.jpeg" }
  ),
  "screencast/page@d-1.jpeg": "pixels of a token",
};

const sh = (cmd: string[], cwd: string) => expect(Bun.spawnSync(cmd, { cwd }).exitCode).toBe(0);

/** A page at a callback, with a frame, that has asked for a script and has no answer. */
function stalledPage() {
  const listeners = new Map<string, (arg: unknown) => void>();
  const page = {
    url: () => "https://live.example.com/cb?code=CODEVALUE123",
    frames: () => [{}, { url: () => "https://pages.example.com/bob/doc/index.html?t=TOKENVALUE12345" }],
    mainFrame: () => null,
    on: (ev: string, fn: (arg: unknown) => void) => void listeners.set(ev, fn),
  };
  watchPage(page as unknown as Parameters<typeof watchPage>[0]);
  listeners.get("request")!({ url: () => "https://live.example.com/app.js", isNavigationRequest: () => false });
  return page;
}

/** A browser whose profiles write `asked.trace` where its trace is asked for, and counts what it was asked. */
function fakeBrowser() {
  const asked = { traces: 0, chunks: 0, restarts: 0, closed: 0, trace: TRACE };
  const raw: string[] = [];
  const write = (kind: "traces" | "chunks") => async (o?: { path?: string }) => {
    if (!o?.path) return;
    asked[kind]++;
    raw.push(o.path);
    const dir = mkdtempSync(join(tmpdir(), "erga-evidence-raw-"));
    for (const [f, text] of Object.entries(asked.trace)) {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      writeFileSync(join(dir, f), text);
    }
    sh(["zip", "-q", "-r", o.path, "."], dir);
    rmSync(dir, { recursive: true });
  };
  const newContext = async () => ({
    tracing: { start: async () => {}, stop: write("traces"), stopChunk: write("chunks"), startChunk: async () => void asked.restarts++ },
    pages: () => [stalledPage()],
    close: async () => void asked.closed++,
  });
  return { browser: { newContext } as unknown as Browser, asked, raw };
}

/** Every file of a folder, a kept trace's own files too, as one text. */
function allOf(folder: string): string {
  for (const z of readdirSync(folder).filter((f) => f.endsWith(".zip"))) sh(["unzip", "-q", "-o", z, "-d", `${z}.files`], folder);
  const files = readdirSync(folder, { recursive: true, withFileTypes: true }).filter((f) => f.isFile() && !f.name.endsWith(".zip"));
  return files.map((f) => `${join(f.parentPath, f.name)}\n${readFileSync(join(f.parentPath, f.name), "utf8")}`).join("\n");
}

test("a failed live check keeps its whole line, a trace and a HAR with no secret in them; a passed one keeps nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "erga-evidence-"));
  const ev = evidenceOf(dir, "2026-12-13T19:00", "live.example.com", ["PASSWORD-1"]);
  const { browser, asked, raw } = fakeBrowser();

  const passed = await checked(ev, "firefox-cold-link", "A cold link", async () => {
    const ctx = await tracedContext(browser, {});
    await ctx.close();
    // The profile stays open for the verdict: its trace can't be kept after it.
    expect(asked.closed).toBe(0);
    return pass("fine");
  });
  expect(passed).toEqual({ ok: true, note: "fine" });
  expect(asked).toMatchObject({ traces: 0, chunks: 0, restarts: 0, closed: 1 });
  expect(existsSync(ev.folder)).toBe(false);

  const long = `the sign-in ended at /auth/sign-in ${"frame ".repeat(80)}| the last frame`;
  const failed = await checked(ev, "firefox-cold-link", "A cold link", async () => {
    await (await tracedContext(browser, {})).close();
    throw new Error(`${long}\nCall log:\n  - fill("PASSWORD-1") at https://live.example.com/cb?code=SHORT1`);
  });
  expect(failed.ok).toBe(false);
  expect(failed.note).toEndWith(
    `; kept in ${join(dir, "2026-12-13T1900Z-live.example.com")}: firefox-cold-link.txt, firefox-cold-link.zip, firefox-cold-link.har`
  );
  expect(failed.note).not.toContain("the last frame");
  expect(asked).toMatchObject({ traces: 1, chunks: 0, restarts: 0, closed: 2 });
  // Its whole line, and under it each open page: its frames, and every request with no answer.
  expect(readFileSync(join(ev.folder, "firefox-cold-link.txt"), "utf8").replace(/for \d+ ms/, "for N ms")).toBe(
    `A cold link\n${long}\nCall log:\n  - fill("<redacted>") at https://live.example.com/cb?code=<masked>\n\n` +
      "firefox-cold-link.zip, firefox-cold-link.har: a profile of this check\n" +
      "page https://live.example.com/cb?code=<masked>\n  frame https://pages.example.com/bob/doc/index.html?t=<masked>\n" +
      "  no answer for N ms: https://live.example.com/app.js\n"
  );

  const kept = allOf(ev.folder);
  for (const s of SECRETS) expect(kept).not.toContain(s);
  // What tells a stall stays: a cookie's name and attributes, the scheme, the fields' names, the address, the open request.
  const har = JSON.parse(readFileSync(join(ev.folder, "firefox-cold-link.har"), "utf8")).log;
  expect(har.pages.map((p: { id: string }) => p.id)).toEqual(["page@b"]);
  const [post, callback] = har.entries;
  expect(post.request.headers).toEqual([
    header("Cookie", "erga=<redacted>; theme=<redacted>"),
    header("Authorization", "Bearer <redacted>"),
  ]);
  expect(post.request.cookies).toEqual([{ name: "erga", value: "<redacted>" }]);
  expect(post.request.postData).toEqual({
    mimeType: "application/x-www-form-urlencoded",
    text: "<redacted>",
    params: [header("who", "<redacted>"), header("pass", "<redacted>")],
  });
  expect(post.response.headers).toEqual([
    header("set-cookie", "erga=<redacted>; Path=/; HttpOnly\nout=<redacted>; Max-Age=0"),
    header("x-erga-token", "<redacted>"),
  ]);
  expect(callback.request.url).toBe("https://live.example.com/cb?code=<masked>&state=<masked>&next=/documents");
  expect(callback.request.queryString).toEqual([header("code", "<redacted>"), header("next", "/documents")]);
  expect(callback.response.status).toBe(-1);
  // The trace is Playwright's still, less the form's body and the screenshots of the pages that showed a token or a link.
  const inZip = readdirSync(join(ev.folder, "firefox-cold-link.zip.files"), { recursive: true }).sort();
  expect(inZip).toEqual([
    "resources",
    "resources/dot.png",
    "resources/page.html",
    "screencast",
    "screencast/page@b-1.jpeg",
    "trace.network",
    "trace.trace",
  ]);
  expect(kept).toContain(
    `{"type":"before","callId":"call@1","method":"fill","params":{"selector":"input[name=pass]","value":"<redacted>"}}`
  );
  expect(kept).toContain(`<a href="https://live.example.com/s/#<masked>">link</a>`);
  expect(kept).toContain("bytes ?t=PIXELS&");
  expect(kept).toContain("goto https://live.example.com/doc?t=<masked>: Timeout");

  // A profile of the check that a failed check runs in: its trace so far is kept, and it records on. What an earlier
  // trace of the round held is a secret in a later one, and a page that shows it keeps no screenshot.
  asked.trace = LATER;
  const outer = await checked(ev, "firefox-checks", "The browser's checks", async () => {
    await tracedContext(browser, {});
    for (const [name, whose] of [
      ["firefox-frames", "a profile of more checks"],
      ["firefox-two-tabs", "a profile of more checks, since its last kept trace"],
    ]) {
      const inner = await checked(ev, name, "A check in it", async () => fail("no frame"));
      expect(inner.note).toEndWith(`${name}.txt, ${name}.zip, ${name}.har`);
      expect(readFileSync(join(ev.folder, `${name}.txt`), "utf8")).toContain(`${name}.zip, ${name}.har: ${whose}\n`);
    }
    expect(asked).toMatchObject({ traces: 1, chunks: 2, restarts: 2, closed: 2 });
    return pass();
  });
  expect(allOf(ev.folder)).not.toContain("TOKENVALUE12345");
  expect(readdirSync(join(ev.folder, "firefox-two-tabs.zip.files"), { recursive: true }).sort()).toEqual(["screencast", "trace.trace"]);
  expect(outer.ok).toBe(true);
  expect(asked.closed).toBe(3);
  // The raw traces went to the system's temp folder only, and none stays there.
  expect(raw.map((p) => p.startsWith(tmpdir()) && !existsSync(dirname(p)))).toEqual([true, true, true]);
  rmSync(dir, { recursive: true });
});

test("a round removes the evidence folders older than 7 days, and nothing else of .erga/live", () => {
  const dir = mkdtempSync(join(tmpdir(), "erga-evidence-"));
  const at = (ms: number) => `${new Date(Date.now() + ms).toISOString().slice(0, 16).replace(":", "")}Z-live.example.com`;
  const [old, young] = [at(-7 * 86_400_000 - 120_000), at(-7 * 86_400_000 + 120_000)];
  for (const d of [old, young, "2020-01-01-notes"]) mkdirSync(join(dir, d));
  writeFileSync(join(dir, "live.example.com.json"), "{}");
  const ev = evidenceOf(dir, "2026-12-13T19:00", "live.example.com", []);
  expect(readdirSync(dir).sort()).toEqual(["2020-01-01-notes", young, "live.example.com.json"].sort());
  expect(ev.folder).toBe(join(dir, "2026-12-13T1900Z-live.example.com"));
  rmSync(dir, { recursive: true });
});
