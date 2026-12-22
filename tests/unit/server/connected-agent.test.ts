// The connected agent's access (the setting embedded_agent; server/identity/grants.ts): the admin's choice of it is the
// approval, one Connect gives it a person's documents, and only a revoke ends it. On a moved clock, through the whole
// gate and app, both where the agent comes in by AWS's private listener and where Erga signs people in itself.

import { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { ALB_HEADER, parseAlbSetting } from "../../../gate/alb.ts";
import { PRIVATE, seal } from "../../../gate/core.ts";
import { webPort } from "../../../gate/port.ts";
import { APP_HOST, CONNECTED, CONNECTED_URI, makeHttpsApp, PRIVATE_HOST } from "../../../dev/oracles/https-app.ts";
import { edgeKey } from "../../../server/identity/caller.ts";
import { gated } from "../../../server/identity/index.ts";

const ROOT = { login: "root", admin: true };
const OTHER_URI = "https://connector.example.org/oauth/callback";
const LISTENER = "private-nginx-listener-secret-key-at-least-32-chars";
const SIGNER = "arn:aws:elasticloadbalancing:us-west-2:123456789012:loadbalancer/app/erga-ext-alb/0123456789abcdef";
const START = Date.parse("2026-12-19T17:00:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** The clock, `ms` after the start. */
const at = (ms: number) => void setSystemTime(new Date(START + ms));
afterEach(() => void setSystemTime());

interface Tokens {
  access_token: string;
  refresh_token: string;
}

/** A server where a sign-in lasts a day, with ada (an admin) and her document. */
async function world(mount: "alb" | "web", o: { locked?: Record<string, unknown>; defaults?: Record<string, unknown> } = {}) {
  at(0);
  const alb = mount == "alb";
  const h = makeHttpsApp({
    signInMode: "gate",
    agents: alb ? "off" : "oauth",
    defaults: { ...CONNECTED, sign_in_days: 1, ...o.defaults },
    ...(o.locked ? { locked: o.locked } : {}),
    oauth: { redirects: [OTHER_URI], privateHost: alb ? PRIVATE_HOST : null },
    privateAgent: alb ? { host: PRIVATE_HOST, key: LISTENER } : null,
  });
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  if (alb) {
    const pem = `-----BEGIN PUBLIC KEY-----\n${Buffer.from(await crypto.subtle.exportKey("spki", pair.publicKey)).toString("base64")}\n-----END PUBLIC KEY-----\n`;
    const setting = { alb: { signer: SIGNER, issuer: "https://idp.example.com", client: "c", hours: 24 } };
    const ask = (async () => new Response(pem)) as unknown as typeof fetch;
    h.platform.signIn = {
      mode: "gate",
      at: "alb",
      alb: parseAlbSetting(JSON.stringify(setting))!,
      ask,
      devLogin: null,
      encryptionKey: null,
    };
  }
  const ada = await h.seedUser("ada", { role: "admin" });
  await h.seedDoc("ada", "docada001", "Team offsite");

  /** What ada's browser proves herself with, now. */
  const browser = async (): Promise<Record<string, string>> => {
    const now = Math.floor(Date.now() / 1000);
    if (!alb) {
      const who = { p: ada.provider, sub: ada.sub, email: "ada@example.com", name: "Ada", i: Date.now() };
      return { cookie: `__Host-erga=${await seal(webPort, await edgeKey(h.platform.secret), "s", who, now + 3600)}` };
    }
    const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64");
    const head = { alg: "ES256", kid: "k-1", signer: SIGNER, iss: "https://idp.example.com", client: "c", exp: now + 120 };
    const text = `${part(head)}.${part({ sub: ada.sub, email: "ada@example.com", email_verified: "true", name: "Ada" })}`;
    const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(text));
    return { [ALB_HEADER]: `${text}.${Buffer.from(sig).toString("base64")}` };
  };
  const page = async (path: string) =>
    gated(
      h.platform,
      new Request(`https://${APP_HOST}${path}`, {
        headers: { ...(await browser()), "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" },
      }),
      h.callApp
    );
  /** The agent's own requests: at the private listener, or at the app's host. */
  const agent = (path: string, body: string, headers: Record<string, string>, app = h.callApp) =>
    gated(
      h.platform,
      new Request(`https://${alb ? PRIVATE_HOST : APP_HOST}${path}`, {
        method: "POST",
        headers: { ...(alb ? { [PRIVATE]: LISTENER } : {}), ...headers },
        body,
      }),
      app
    );
  // The agent registers itself, with its one redirect.
  let client = "";
  const register = async (redirect: string) => {
    const body = JSON.stringify({ client_name: "Quartermaster", redirect_uris: [redirect] });
    const r = await agent("/oauth/register", body, { "content-type": "application/json" });
    expect(r.status).toBe(201);
    client = ((await r.json()) as { client_id: string }).client_id;
  };
  const token = async (form: Record<string, string>, app?: typeof h.callApp) => {
    const type = { "content-type": "application/x-www-form-urlencoded" };
    const r = await agent("/oauth/token", new URLSearchParams({ client_id: client, ...form }).toString(), type, app);
    return { status: r.status, body: (await r.json()) as Tokens & { error?: string } };
  };
  let n = 0;
  const authorize = async (redirect: string) => {
    const verifier = `v${++n}`.padEnd(56, "x");
    const answer = await page(
      `/oauth/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: client || "Quartermaster.abc123",
        redirect_uri: redirect,
        code_challenge: await webPort.sha256(verifier),
        code_challenge_method: "S256",
        scope: "admin",
        state: `s${n}`,
      })}`
    );
    const to = answer.headers.get("location");
    return { answer, verifier, code: to?.startsWith(redirect) ? new URL(to).searchParams.get("code") : null };
  };
  /** Ada's one Connect: the agent's tokens, with no page of Erga's between. */
  const connect = async (redirect = CONNECTED_URI): Promise<Tokens> => {
    await register(redirect);
    const { answer, code, verifier } = await authorize(redirect);
    expect(answer.status).toBe(302);
    const got = await token({ grant_type: "authorization_code", code: code!, redirect_uri: redirect, code_verifier: verifier });
    expect(got.status).toBe(200);
    return got.body;
  };
  const refresh = (t: Tokens, app?: typeof h.callApp) => token({ grant_type: "refresh_token", refresh_token: t.refresh_token }, app);
  const call = async (t: Tokens, name: string, args: unknown) => {
    const headers = { "content-type": "application/json", authorization: `Bearer ${t.access_token}` };
    const r = await agent(
      "/mcp",
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      headers
    );
    return { status: r.status, text: await r.text() };
  };
  /** The agent takes a new token, and writes to ada's document with it. */
  const edits = async (t: Tokens, words: string) => {
    const next = await refresh(t);
    if (next.status != 200) return `${next.status} ${next.body.error}`;
    const done = await call(next.body, "write", { document: "docada001", path: `${words}.txt`, content: words });
    expect(done.status).toBe(200);
    const read = await call(next.body, "read", { op: "read", document: "docada001", path: `${words}.txt` });
    return read.text.includes(words) && !read.text.includes('"isError":true') ? "edited" : `${done.text} ${read.text}`;
  };
  const set = (key: string, value: unknown) => Effect.runPromise(h.dir.config.set(ROOT, key, value));
  return { h, page, authorize, connect, refresh, call, edits, set };
}

for (const mount of ["alb", "web"] as const)
  describe(`the connected agent, ${mount == "alb" ? "at AWS's private listener" : "where Erga signs people in"}`, () => {
    test("one Connect lasts past the sign-in's day, a sign-out and months away, with documents only", async () => {
      const w = await world(mount);
      const tokens = await w.connect();
      expect(await w.edits(tokens, "first")).toBe("edited");
      at(DAY + HOUR);
      expect(await w.edits(tokens, "nextday")).toBe("edited");
      await w.h.dir.users.endSessions("ada");
      at(200 * DAY);
      expect(await w.edits(tokens, "months")).toBe("edited");
      // Ada is an admin, and the agent asked for that: it has her documents only, also when she tries to give it more.
      const { grants, total } = await w.h.grants.list("ada", 10);
      expect({ total, scope: grants[0]!.scope, noEnd: grants[0]!.noEnd }).toEqual({ total: 1, scope: "documents", noEnd: true });
      const maker = { login: "ada", provider: "sso", subject: "sub-ada" };
      await expect(Effect.runPromise(w.h.grants.setScope(maker, grants[0]!.id, "admin"))).rejects.toThrow("never admin power");
      const fresh = (await w.refresh(tokens)).body;
      const who = JSON.parse(JSON.parse((await w.call(fresh, "whoami", {})).text).result.content[0].text);
      expect(who).toMatchObject({ adminPower: false, token: { scope: "documents", expires: null } });
    });

    test("it ends at once when ada revokes it, or an admin removes her, also under single sign-on", async () => {
      const w = await world(mount);
      const first = await w.connect();
      const { grants } = await w.h.grants.list("ada", 10);
      await w.h.grants.revoke("ada", grants[0]!.id);
      expect((await w.call(first, "whoami", {})).status).toBe(401);
      expect(await w.edits(first, "revoked")).toBe("400 invalid_grant");
      const second = await w.connect();
      expect(await w.edits(second, "again")).toBe("edited");
      await Effect.runPromise(w.h.dir.users.setRole(ROOT, "ada", "user"));
      expect(await w.edits(second, "asuser")).toBe("edited");
      await Effect.runPromise(w.h.dir.users.unlist(ROOT, "ada"));
      expect((await w.call(second, "whoami", {})).status).toBe(401);
      expect(await w.edits(second, "removed")).toBe("400 invalid_grant");
    });

    test("each change of the agent, its address or Erga's ID there ends it for good, and the next Connect follows it", async () => {
      const w = await world(mount);
      for (const [key, other] of [
        ["embedded_agent", "builtin"],
        ["agent_service_url", "https://elsewhere.example.org"],
        ["agent_service_connector", "team-erga"],
      ] as const) {
        const tokens = await w.connect();
        const was = await w.h.dir.config.get(key);
        // The same value again is no change.
        await w.set(key, was);
        expect(await w.edits(tokens, `${key}-same`)).toBe("edited");
        await w.set(key, other);
        expect((await w.call(tokens, "whoami", {})).status).toBe(401);
        expect((await w.h.grants.list("ada", 10)).total).toBe(0);
        // The redirect from before gets no code now: refused, as any address that nobody allowed.
        expect((await w.authorize(CONNECTED_URI)).answer.status).toBe(400);
        await w.set(key, was);
        expect(await w.edits(tokens, `${key}-back`)).toBe("400 invalid_grant");
      }
      await w.set("agent_service_connector", "team-erga");
      const uri = CONNECTED_URI.replace("/erga/", "/team-erga/");
      expect(await w.edits(await w.connect(uri), "newid")).toBe("edited");
    });

    test("a connect again takes the place of the access before, once the agent uses it", async () => {
      const w = await world(mount);
      const first = await w.connect();
      expect(await w.edits(first, "first")).toBe("edited");
      at(HOUR);
      const { code } = await w.authorize(CONNECTED_URI);
      expect(code).toBeTruthy();
      // A Connect that the agent never finished ends nothing.
      expect(await w.edits(first, "still")).toBe("edited");
      at(2 * HOUR);
      const second = await w.connect();
      expect(await w.edits(second, "second")).toBe("edited");
      expect(await w.edits(first, "old")).toBe("400 invalid_grant");
      expect((await w.h.grants.list("ada", 10)).total).toBe(1);
    });

    test("while Erga gives no answer a refresh says so, and the same token works after", async () => {
      const w = await world(mount);
      const tokens = await w.connect();
      const down = await w.refresh(tokens, async () => new Response("", { status: 503 }));
      expect(down).toEqual({ status: 503, body: { error: "temporarily_unavailable" } } as unknown as typeof down);
      // Its database gives no answer: the same, never "your access ended".
      const { good } = w.h.grants;
      w.h.grants.good = () => Promise.reject(new Error("D1_ERROR"));
      expect((await w.refresh(tokens)).body.error).toBe("temporarily_unavailable");
      w.h.grants.good = good;
      expect(await w.edits(tokens, "after")).toBe("edited");
    });
  });

test("the deploy's lock chooses the agent as an admin's setting does; a deploy with another ends its access", async () => {
  const locked = { ...CONNECTED, agent_service_connector: "team-erga" };
  const w = await world("alb", { locked, defaults: { embedded_agent: "builtin", agent_service_url: "" } });
  const uri = CONNECTED_URI.replace("/erga/", "/team-erga/");
  const tokens = await w.connect(uri);
  expect(await w.edits(tokens, "locked")).toBe("edited");
  await expect(w.set("embedded_agent", "builtin")).rejects.toThrow(/SERVER_CONFIG/);
  (w.h.dir.config as unknown as { locked: Record<string, unknown> }).locked = { ...locked, agent_service_connector: "erga" };
  expect(await w.edits(tokens, "other")).toBe("400 invalid_grant");
  expect((await w.h.grants.list("ada", 10)).total).toBe(0);
});

test("a server that used Quartermaster before still does, with the ID that its connect address named", () => {
  const folder = new URL("../../../server/migrations/", import.meta.url).pathname;
  const files = readdirSync(folder)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const at = files.indexOf("0022_connected_agent.sql");
  const settings = (stored: Record<string, string>) => {
    const db = new Database(":memory:");
    for (const f of files.slice(0, at)) db.exec(readFileSync(folder + f, "utf8"));
    for (const [key, value] of Object.entries(stored))
      db.query("INSERT INTO server_config (key, value, updated, updated_by) VALUES (?1, ?2, 1, 'ada')").run(key, JSON.stringify(value));
    db.exec(readFileSync(folder + files[at], "utf8"));
    const rows = db.query("SELECT key, value FROM server_config ORDER BY key").all() as { key: string; value: string }[];
    return Object.fromEntries(rows.map((r) => [r.key, JSON.parse(r.value)]));
  };
  const url = "https://agents.example.com";
  expect(
    settings({
      embedded_agent: "service",
      agent_service_kind: "quartermaster",
      agent_service_url: url,
      agent_service_connect: `${url}/keychain/team-erga/`,
    })
  ).toEqual({ embedded_agent: "quartermaster", agent_service_url: url, agent_service_connector: "team-erga" });
  expect(settings({ embedded_agent: "builtin", agent_service_connect: `${url}/connect` })).toEqual({ embedded_agent: "builtin" });
});
