// The fixes from the audit of how secrets are stored and handled (each fix's reason is a comment next to it): each test
// stands for one way a secret could leak or be used where it shouldn't.

import { expect, test } from "bun:test";
import { seal } from "../../../gate/core.ts";
import { webPort } from "../../../gate/port.ts";
import { edgeKey } from "../../../server/identity/caller.ts";
import { freshLogin, runTool, server as app } from "../../helpers/app";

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

test("a person removed from a document immediately loses access to /d/<id>/files/*; other viewers keep reading without interruption", async () => {
  const s = app();
  const at = (await s.fetch("/new")).headers.get("location")!.replace(/[?&]edit=?$/, "");
  const id = ((await (await s.fetch(`${at}/api/doc`)).json()) as { docName: { id: string } }).docName.id;
  const share = async (login: string, role: string) => (await runTool(s, "share_document", { document: id, login, role })).status;
  const fetchFile = (who: string, page: boolean) =>
    s.fetch(`/d/${id}/files/index.html?user=${who}`, {
      headers: { "X-Erga-Parent-Fetch": "1", ...(page ? { "X-Erga-Page": "1" } : {}) },
    });
  const sam = freshLogin("sam"),
    kim = freshLogin("kim");
  expect(await share(sam, "viewer")).toBe(200);
  expect(await share(kim, "viewer")).toBe(200);
  expect((await fetchFile(sam, true)).status).toBe(200);
  expect((await fetchFile(kim, true)).status).toBe(200);
  // The owner removes Sam: Sam is blocked immediately while Kim keeps reading with zero disruption.
  expect(await share(sam, "none")).toBe(200);
  expect((await fetchFile(sam, true)).status).toBe(403);
  expect((await fetchFile(sam, false)).status).toBe(403);
  expect((await fetchFile(kim, true)).status).toBe(200);
  expect((await fetchFile(kim, false)).status).toBe(200);
});
