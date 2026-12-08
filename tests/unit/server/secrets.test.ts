// The fixes from the audit of how secrets are stored and handled (each fix's reason is a comment next to it): each test
// stands for one way a secret could leak or be used where it shouldn't.

import { expect, test } from "bun:test";
import { seal } from "../../../gate/core.ts";
import { webPort } from "../../../gate/port.ts";
import { edgeKey } from "../../../server/identity/caller.ts";
import { freshLogin, runTool, server as app, type Server } from "../../helpers/app";

test("an agent's token and a sign-in's cookie work only on the server whose secret made them: the gate's key comes from it", async () => {
  const s = app();
  const login = freshLogin("key");
  const who = { p: "dev", sub: login, email: "", name: login };
  const end = Math.floor(Date.now() / 1000) + 3600;
  const whoami = async (headers: Record<string, string>) =>
    (
      await s.fetch("/api/tools/whoami", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: s.root, ...headers },
        body: "{}",
      })
    ).status;
  // A sign-in's cookie under this server's key signs its person in; under another server's key it is nobody's.
  const cookie = async (secret: string) =>
    `erga=${await seal(webPort, await edgeKey(secret), "s", { ...who, i: Date.now() }, end)}; erga_signed_out=1`;
  expect(await whoami({ Cookie: await cookie(s.platform.secret) })).toBe(200);
  expect(await whoami({ Cookie: await cookie("another-server's-secret") })).toBe(401);
  // The same for an agent's token; and the server's secret itself is not the key.
  const token = (secret: string, key?: string) =>
    edgeKey(secret).then((k) => seal(webPort, key ?? k, "a", { p: "dev", sub: login, g: "nosuchgrant" }, end));
  expect(await whoami({ Authorization: `Bearer ${await token("another-server's-secret")}` })).toBe(401);
  expect(await whoami({ Authorization: `Bearer ${await token("", s.platform.secret)}` })).toBe(401);
  // A token under this server's key reaches the app, which finds no grant for it: refused there.
  const refused = await s.fetch("/mcp", {
    method: "POST",
    headers: { Authorization: `Bearer ${await token(s.platform.secret)}` },
    body: "{}",
  });
  expect([refused.status, refused.headers.get("www-authenticate")]).toEqual([401, expect.stringContaining('error="invalid_token"')]);
});

test("a document's pages bootstrap pass and cookie token are checked whole (constant-time MAC) and cannot substitute for each other", async () => {
  const { pagesCookieToken, pagesToken, readPagesBoot, readPagesCookie } = await import("../../../server/documents");
  const boot = await pagesToken("pages-secret", "ada", "abcd1234", "https://erga.dev", "/ada/notes");
  const cookie = await pagesCookieToken("pages-secret", "ada", "abcd1234", "https://erga.dev", "/ada/notes");
  expect((await readPagesBoot("pages-secret", boot, "ada", "abcd1234"))?.shell).toBe("https://erga.dev");
  expect((await readPagesCookie("pages-secret", cookie, "ada", "abcd1234"))?.shell).toBe("https://erga.dev");
  // Distinct signed purposes: neither token opens as the other.
  expect(await readPagesCookie("pages-secret", boot, "ada", "abcd1234")).toBeNull();
  expect(await readPagesBoot("pages-secret", cookie, "ada", "abcd1234")).toBeNull();
  const flip = boot.slice(0, -1) + (boot.endsWith("A") ? "B" : "A");
  for (const bad of [flip, boot.slice(0, -1), `${boot}x`, boot.split(".")[0] + "."])
    expect(await readPagesBoot("pages-secret", bad, "ada", "abcd1234")).toBeNull();
  expect(await readPagesBoot("another-secret", boot, "ada", "abcd1234")).toBeNull();
});

test("a person removed from a document can't read it with the pass or cookie they kept; the others can, after a load", async () => {
  const s = app();
  await s.dir.config.set({ login: "tester", admin: true }, "parent_fetch_frames", false);
  const at = (await s.fetch("/new")).headers.get("location")!.replace(/[?&]edit=?$/, "");
  const id = ((await (await s.fetch(`${at}/api/doc`)).json()) as { docName: { id: string } }).docName.id;
  const share = async (login: string, role: string) => (await runTool(s, "share_document", { document: id, login, role })).status;
  /** Opens the viewer for `who`, bootstraps the frame once, and returns the frame URL + pass cookie. */
  const openFor = async (server: Server, who: string) => {
    const html = await (await server.fetch(`${at}?user=${who}`)).text();
    const meta = (name: string) => new RegExp(`<meta name="${name}" content="([^"]*)"`).exec(html)?.[1].replace(/&amp;/g, "&") ?? "";
    const files = meta("erga-pages");
    const pass = meta("erga-pass");
    expect(files && pass, `${who}'s viewer names clean files and bootstrap pass`).toBeTruthy();
    const first = await server.fetch(`${files}index.html?erga-pass=${encodeURIComponent(pass)}`, {
      headers: { "Sec-Fetch-Dest": "iframe" },
    });
    expect(first.status).toBe(200);
    const cookie = first.headers.getSetCookie()[0]?.split(";")[0] ?? "";
    expect(cookie).toStartWith("__Host-erga-pass=");
    return { url: `${files}index.html`, pass, cookie };
  };
  const sam = freshLogin("sam"),
    kim = freshLogin("kim");
  expect(await share(sam, "viewer")).toBe(200);
  expect(await share(kim, "viewer")).toBe(200);
  const sams = await openFor(s, sam),
    kims = await openFor(s, kim);
  expect((await s.fetch(sams.url, { headers: { Cookie: sams.cookie, "Sec-Fetch-Site": "same-origin" } })).status).toBe(200);
  // The owner removes Sam.
  expect(await share(sam, "none")).toBe(200);
  const kept = await s.fetch(sams.url, { headers: { Cookie: sams.cookie, "Sec-Fetch-Site": "same-origin" } });
  expect(kept.status).toBe(403);
  expect(await kept.text()).toBe("This link has expired: reload the page.");
  // Kim's cookie from before stops too; the next load gives a fresh pass/cookie, which opens the page.
  expect((await s.fetch(kims.url, { headers: { Cookie: kims.cookie, "Sec-Fetch-Site": "same-origin" } })).status).toBe(403);
  const again = await openFor(s, kim);
  expect(again.cookie).not.toBe(kims.cookie);
  expect((await s.fetch(again.url, { headers: { Cookie: again.cookie, "Sec-Fetch-Site": "same-origin" } })).status).toBe(200);
});
