// A host name that the deployment does not know is a 404, also where anyone may come in (gate/core.ts, `pass`), and
// Erga's own Worker knows its host from the deploy's facts (server/identity/caller.ts, gateConfig): so Erga builds no
// address from a host name that a stranger chose.

import { expect, test } from "bun:test";
import { gateConfig } from "../../../server/identity/caller";
import { server as app } from "../../helpers/app";
import { forwarded, gate, oauth, port, req, responded, shellCookie } from "../../helpers/gate.ts";

test("anyone may come in: a host name that is not the deployment's is a 404, whatever the request is", async () => {
  const person = { "__Host-erga": await shellCookie(oauth) };
  for (const q of [
    req("https://other.example.org/documents", { dest: "document" }),
    req("https://other.example.org/", { cookie: person }),
    req("https://other.example.org/api/tools/x", { method: "POST" }),
    req("https://other.example.org/.well-known/oauth-protected-resource"),
    req("https://erga.example.com.example.org/"),
    req("https://x.erga.example.com/"),
  ]) {
    const a = responded(await gate(q, oauth, port));
    expect([a.status, a.body, a.cookies]).toEqual([404, "Not found", []]);
  }
  // Its own hosts are as before: the shell, a document's host, and a custom domain's site (as nobody).
  expect(forwarded(await gate(req("https://erga.example.com/documents"), oauth, port))).toEqual({ kind: "none" });
  expect(forwarded(await gate(req("https://abc12345-ada.pages.example.net/t/x/"), oauth, port))).toEqual({ kind: "none" });
  const withSite = { ...oauth, sites: ["www.example.org"] };
  expect(forwarded(await gate(req("https://www.example.org/", { cookie: person }), withSite, port))).toEqual({ kind: "none" });
});

test("Erga's own Worker, where anyone may come in: it answers at the deploy's app host, its documents' hosts and its custom domains, and at no other", async () => {
  const s = app({ domains: ["site.test"] });
  const ask = async (url: string, init: RequestInit = {}) => {
    const r = await s.fetch(url, { redirect: "manual", ...init });
    return [r.status, (await r.text()).slice(0, 9)];
  };
  // The deploy's facts name the app's host (worker/platform.ts, appOf).
  (s.platform.deploy as { app: string | null }).app = "localhost";
  expect((await gateConfig(s.platform, new URL("http://127.0.0.1/x"))).shell).toBe("localhost");
  for (const [url, init] of [
    ["http://127.0.0.1/auth/sign-in"],
    ["http://other.example.org/auth/sign-in"],
    ["http://other.example.org/oauth/token", { method: "POST" }],
    // (With no check, the answer names the stranger's host as the resource: http://other.example.org/mcp.)
    ["http://other.example.org/.well-known/oauth-protected-resource"],
  ] as [string, RequestInit?][])
    expect(await ask(url, init)).toEqual([404, "Not found"]);
  expect((await ask("/auth/sign-in"))[0]).toBe(302);
  expect((await ask("http://abc12345-ada.localhost/erga-clear"))[0]).toBe(200);
  // A custom domain reaches Erga (which has no site there yet: its own 404, with no text).
  expect(await ask("http://site.test/")).toEqual([404, ""]);
  // An unrecognized host is refused (404).
  expect(await ask("http://pages.test/erga-clear")).toEqual([404, "Not found"]);

  // A server that holds no deploy facts (this machine's, a test's) does not know its host: the request's own.
  (s.platform.deploy as { app: string | null }).app = null;
  expect((await gateConfig(s.platform, new URL("http://127.0.0.1/x"))).shell).toBe("127.0.0.1");
  expect((await ask("http://127.0.0.1/auth/sign-in"))[0]).toBe(302);
});
