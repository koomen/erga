// Parity (R16): the gate answers alike wherever it runs, and alike for the two ways to sign people in.
//
//   mounts    the Worker's mount (gate/mounts/web.ts) against the CloudFront functions and the Lambda
//             (gate/mounts/aws), on the two deployments that CloudFront has, with the agents' OAuth server on and off:
//             every host, path, method and credential, each kind of body, and the flows that take more than one request
//   sign-ins  members only, the gate's own sign-in (OIDC) against Cloudflare Access: the same journeys, side by side
//
// An answer is compared by its status, who Erga heard, the cookies it sets and ends, and where it sends the client.

import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPagesFunction, FUNCTION_MAX, refused } from "../../../../gate/build.ts";
import { type AgentMode, type Config, seal } from "../../../../gate/core.ts";
import { webPort } from "../../../../gate/port.ts";
import { toWeb } from "../../../../server/http.ts";
import { serveClear, serveParentFetchLoader, serveParentFetchWorker } from "../../../../server/pages/index.ts";
import { PAGES_VARY } from "../../../../shared/offline.ts";
import { agentTokens, appPage, type Check, codeForm, frameDoc, type Outcome, outcomeOf, signedIn, type Tokens, worldOf } from "./checks.ts";
import { PRIVATE_EDGE_KEY } from "./cloudfront.ts";
import { JOURNEYS } from "./journeys.ts";
import { APP, CHALLENGE, CUSTOM, hopOf, MODES, routeOf, WHOLE } from "./situations.ts";
import { ROUTES, type Setup } from "./vocabulary.ts";
import { Browser, trailOf, type World } from "./world.ts";

const PATHS = Object.values(ROUTES).flat();
const METHODS = ["GET", "HEAD", "POST", "OPTIONS", "DELETE"];
const CREDS = ["none", "person", "agent", "bad token"] as const;
const PAGE = { accept: "text/html", "sec-fetch-dest": "document", "sec-fetch-mode": "navigate", "sec-fetch-site": "none" };

interface Side {
  w: World;
  b: Browser;
  tokens: Tokens | null;
}
async function side(m: Setup, mount: "worker" | "cloudfront", agents: AgentMode, extra: Partial<Config> = {}): Promise<Side> {
  // The CloudFront gate names no health path (the machine asks itself): the Worker's has none here either.
  const w = await worldOf(m, { mount, agents, config: { health: undefined, ...extra } });
  const b = await signedIn(w);
  await frameDoc(b);
  const tokens =
    agents != "off"
      ? await agentTokens(b)
      : {
          client: "pasted",
          code: "",
          access: await seal(webPort, w.c.key, "a", { p: "sso", sub: "sub-ada", g: "g7" }, Math.floor(Date.now() / 1000) + 3600),
          refresh: "",
        };
  return { w, b, tokens };
}

/** An answer, in the words that are compared. */
async function said(s: Side, request: Request): Promise<string> {
  let answer: Response;
  try {
    answer = await s.w.fetch(request);
  } catch (e) {
    return `the mount throws (${String(e).split(":")[0]})`;
  }
  const text = await answer.text();
  const sets = answer.headers
    .getSetCookie()
    .map((l) => l.split("=")[0] + (/Max-Age=0\b/.test(l) ? "-" : "+"))
    .sort();
  const next = answer.headers.get("location") ?? hopOf(text);
  const to = next ? ` to ${new URL(next, request.url).host.split(".")[0]}${new URL(next, request.url).pathname}` : "";
  const who = answer.headers.get("x-erga-stub");
  return `${answer.status}${who ? ` (${who})` : ""}${to}${sets.length ? ` ${sets.join(",")}` : ""}`;
}

function* probes(s: Side): Generator<[string, Request]> {
  const { w, b, tokens } = s;
  const hosts: [string, string][] = [
    ["shell", w.c.shell],
    ["document", new URL(w.doc()).host],
    ["custom", CUSTOM],
    ["other", "other.example.org"],
  ];
  for (const [hostName, host] of hosts)
    for (const path of PATHS)
      for (const method of METHODS)
        for (const cred of CREDS)
          for (const page of method == "GET" ? [false, true] : [false]) {
            if (cred == "agent" && !tokens) continue;
            const url = new URL(`https://${host}${path}`);
            const headers: Record<string, string> = page ? { ...PAGE } : {};
            if (cred == "person") {
              const cookie = b.cookies(url, host, true);
              if (cookie) headers.cookie = cookie;
            }
            if (cred == "agent") headers.authorization = `Bearer ${tokens!.access}`;
            if (cred == "bad token") headers.authorization = "Bearer not-a-token";
            const body = method == "POST" ? "" : undefined;
            if (body != null) headers["content-type"] = "application/x-www-form-urlencoded";
            yield [
              `${hostName} ${routeOf(path)} | ${method}${page ? " page" : ""} ${path}, ${cred}`,
              new Request(url, { method, headers, body }),
            ];
          }
}

/** Each kind of body for the two addresses that take one. */
function* bodies(s: Side): Generator<[string, Request]> {
  const { w, tokens } = s;
  const client = { redirect_uris: [APP], client_name: "Claude Code (erga)" };
  const refresh = tokens
    ? `grant_type=refresh_token&refresh_token=${tokens.refresh}&client_id=${tokens.client}`
    : "grant_type=refresh_token";
  const form = "application/x-www-form-urlencoded";
  const kinds: [string, string, string, Record<string, string>][] = [
    ["register: JSON on one line", "/oauth/register", JSON.stringify(client), { "content-type": "application/json" }],
    [
      "register: hosted connector callback",
      "/oauth/register",
      JSON.stringify({ redirect_uris: ["https://claude.ai/api/mcp/auth_callback"], client_name: "Claude" }),
      { "content-type": "application/json" },
    ],
    ["register: JSON on several lines", "/oauth/register", JSON.stringify(client, null, 2), { "content-type": "application/json" }],
    ["register: JSON as text/plain", "/oauth/register", JSON.stringify(client), { "content-type": "text/plain" }],
    ["register: JSON with no content type", "/oauth/register", JSON.stringify(client), {}],
    [
      "register: JSON over 8 KB",
      "/oauth/register",
      JSON.stringify({ ...client, more: "x".repeat(9000) }),
      { "content-type": "application/json" },
    ],
    [
      "register: no body, and the client's own x-erga-form",
      "/oauth/register",
      "",
      { "content-type": "application/json", "x-erga-form": JSON.stringify(client) },
    ],
    ["token: a form", "/oauth/token", refresh, { "content-type": form }],
    ["token: a form as text/plain", "/oauth/token", refresh, { "content-type": "text/plain" }],
    ["token: a form over 8 KB", "/oauth/token", `${refresh}&more=${"x".repeat(9000)}`, { "content-type": form }],
    ["token: a form with a line break", "/oauth/token", `${refresh}\n`, { "content-type": form }],
    ["token: no body, and the client's own x-erga-form", "/oauth/token", "", { "content-type": form, "x-erga-form": refresh }],
    ["token: an empty body", "/oauth/token", "", { "content-type": form }],
  ];
  for (const [name, path, body, headers] of kinds)
    yield [`body | ${name}`, new Request(`${w.origin()}${path}`, { method: "POST", headers, body })];
}

/** The flows that take more than one request, as a trail. */
async function flows(m: Setup, mount: "worker" | "cloudfront"): Promise<[string, string][]> {
  const out: [string, string][] = [];
  const fresh = async (idp: World["idp"] = "code") => {
    const w = await worldOf(m, { mount, config: { health: undefined } });
    w.idp = idp;
    return w;
  };
  const sets = (v: { steps: { set: string[] }[] }) => v.steps.map((s) => s.set.join(",")).join(" | ");
  let w = await fresh();
  let b = new Browser(w);
  const first = await b.go(appPage(w));
  out.push(["flow | a sign-in", `${trailOf(first)}; cookies: ${sets(first)}`]);
  const second = await b.go(appPage(w));
  out.push(["flow | the next page of a signed-in person", `${trailOf(second)}; cookies: ${sets(second) || "none"}`]);
  const doc = await frameDoc(b);
  out.push(["flow | a document in the app", `${trailOf(doc)}; cookies: ${sets(doc)}`]);
  w = await fresh("badcode");
  b = new Browser(w);
  const failed = await b.go(appPage(w));
  out.push([
    "flow | a sign-in whose code the provider refuses",
    `${trailOf(failed)}; cookies: ${sets(failed)}; "${failed.body.slice(0, 40)}"`,
  ]);
  w = await fresh("error");
  b = new Browser(w);
  const no = await b.go(appPage(w), { max: 6 });
  out.push(["flow | a sign-in that the provider says no to", `${trailOf(no)}; cookies: ${sets(no)}`]);
  return out;
}

export interface Difference {
  /** The kind of request: a host and a route, a body's kind, or a flow. */
  where: string;
  worker: string;
  cloudfront: string;
  count: number;
  example: string;
}
export interface MountParity {
  requests: number;
  same: number;
  differences: Difference[];
}

/** The two mounts over every probe, for each deployment that CloudFront has. */
export async function mounts(): Promise<MountParity> {
  const out: MountParity = { requests: 0, same: 0, differences: [] };
  const groups = new Map<string, Difference>();
  const note = (where: string, name: string, a: string, c: string) => {
    out.requests++;
    if (a == c) return void out.same++;
    const key = `${where} # ${a} # ${c}`;
    const g = groups.get(key) ?? { where, worker: a, cloudfront: c, count: 0, example: name };
    g.count++;
    groups.set(key, g);
  };
  for (const m of MODES.filter((x) => !x.open && x.idp == "oidc")) {
    const variants: { agents: AgentMode; extra?: Partial<Config>; label: string }[] = (
      m.site == "cross" ? ["oauth", "bridge", "off"] : ["oauth", "off"]
    ).map((agents) => ({
      agents: agents as AgentMode,
      label: agents == "oauth" ? "" : agents == "bridge" ? "bridge mode: " : "no OAuth server (off): ",
    }));
    if (m.site == "cross")
      variants.push({
        agents: "off",
        extra: {
          privateHost: "mcp.erga.example.com",
          redirects: ["https://service.example.org/callback"],
          trustedRedirects: ["https://service.example.org/callback"],
        },
        label: "no OAuth server (off+private): ",
      });
    for (const { agents, extra, label } of variants) {
      const [a, c] = [await side(m, "worker", agents, extra), await side(m, "cloudfront", agents, extra)];
      const [pa, pc] = [
        [...probes(a), ...bodies(a)],
        [...probes(c), ...bodies(c)],
      ];
      for (let i = 0; i < pa.length; i++) {
        const [kind, what] = pa[i][0].split(" | ");
        note(`${label}${kind == "body" ? what : kind}`, `${m.site}-site, ${what}`, await said(a, pa[i][1]), await said(c, pc[i][1]));
      }
      if (agents != "oauth") continue;
      const [fa, fc] = [await flows(m, "worker"), await flows(m, "cloudfront")];
      for (let i = 0; i < fa.length; i++) note(fa[i][0].split(" | ")[1], `${m.site}-site`, fa[i][1], fc[i][1]);
    }
  }
  out.differences = [...groups.values()].sort((x, y) => y.count - x.count);
  return out;
}

/** The differences of a kind: by a word that the bug list names. */
export const CLASSES: [string, (d: Difference) => boolean][] = [
  ["the Lambda throws", (d) => /throws/.test(d.cloudfront)],
  ["a body's kind", (d) => /^(register|token): /.test(d.where)],
  ["a failed sign-in's answer", (d) => /refuses/.test(d.where)],
  ["no OAuth server", (d) => d.where.startsWith("no OAuth server")],
  ["the agents' addresses on a host that is not the shell", (d) => /^(?:bridge mode: )?(custom|document|other) /.test(d.where)],
  ["an unknown /.well-known/oauth- path", (d) => /oauth-x/.test(d.example)],
  ["the rest", () => true],
];
export const classOf = (d: Difference) => CLASSES.find(([, fits]) => fits(d))![0];

async function mountsCheck(): Promise<Outcome> {
  const p = await mounts();
  const by = new Map<string, Difference[]>();
  for (const d of p.differences) by.set(classOf(d), [...(by.get(classOf(d)) ?? []), d]);
  const cut = (text: string) => (text.length > 90 ? `...${text.slice(-80)}` : text);
  const lines = [...by].map(([name, list]) => {
    const d = list[0];
    const kinds = name == "a body's kind" ? ` (${[...new Set(list.map((x) => x.where))].join("; ")})` : "";
    return `${name}: ${list.reduce((n, x) => n + x.count, 0)} requests${kinds}. ${d.example}: the Worker ${cut(d.worker)}, CloudFront ${cut(d.cloudfront)}`;
  });
  const failed = p.requests - p.same;
  return {
    ok: !failed,
    tried: p.requests,
    failed,
    failures: [...by.keys()],
    saw: failed ? lines.join("\n") : `the two mounts answered alike (${p.requests} requests)`,
  };
}

/** Members only: each journey under the gate's own sign-in and under Access, for each place the documents are. */
async function signIns(): Promise<Outcome> {
  const cases: string[] = [];
  let tried = 0;
  for (const j of JOURNEYS) {
    const r = await j.run();
    for (const site of ["same", "cross"]) {
      const [oidc, access] = [`sso-oidc-${site}`, `sso-access-${site}`].map((name) => r.failures.includes(name));
      // A journey that only one of the two has is no difference.
      if (!/provider|two-tabs|agent-token|private-off-agent|next-own/.test(j.id)) tried++;
      else continue;
      if (oidc != access)
        cases.push(
          `${j.id}, documents ${site}-site: ${oidc ? "fails" : "ends well"} with the gate's sign-in, ${access ? "fails" : "ends well"} behind Access`
        );
    }
  }
  return {
    ok: !cases.length,
    tried,
    failed: cases.length,
    failures: cases.map((c) => c.split(":")[0]),
    saw: cases.join("\n") || `the same journeys end alike (${tried})`,
  };
}

const TRUSTED_CB = "https://agent.example.com/v1/connectors/oauth/erga/callback";
const PRIV_HOST = "mcp.erga.example.com";

/** F3: query-string parity between Worker, CloudFront, and URLSearchParams (duplicate encoded keys refused, same raw key first-value-wins). */
async function queryParity(): Promise<Outcome> {
  const m: Setup = { open: false, idp: "oidc", site: "cross" };
  const [a, c] = [await side(m, "worker", "oauth"), await side(m, "cloudfront", "oauth")];
  const cookie = a.b.cookies(new URL(a.w.origin()), a.w.c.shell, true);
  const cCookie = c.b.cookies(new URL(c.w.origin()), c.w.c.shell, true);
  const base = `response_type=code&redirect_uri=${encodeURIComponent(APP)}&code_challenge=${CHALLENGE}&code_challenge_method=S256&state=s1`;
  const cases: [string, string][] = [];
  const check = async (name: string, pathWithQuery: string, wantStatus: number | null, o: { method?: string; auth?: boolean } = {}) => {
    const method = o.method ?? "GET";
    const mk = (ck: string) =>
      new Request(`${a.w.origin()}${pathWithQuery}`, {
        method,
        headers: {
          ...PAGE,
          ...(o.auth !== false ? { cookie: ck } : {}),
          ...(method == "POST"
            ? { "content-type": "application/x-www-form-urlencoded", origin: a.w.origin(), "sec-fetch-site": "same-origin" }
            : {}),
        },
        ...(method == "POST" ? { body: "approve=1" } : {}),
      });
    const [wa, cf] = [await said(a, mk(cookie)), await said(c, mk(cCookie))];
    const wrong =
      wa != cf
        ? `Worker ${wa}, CloudFront ${cf}`
        : wantStatus != null && !wa.startsWith(`${wantStatus}`)
          ? `expected ${wantStatus}, got ${wa}`
          : "";
    cases.push([name, wrong]);
  };

  // Duplicate keys under two raw encodings: refused 400 regardless of key order on both mounts.
  await check("authorize client_id + client%5Fid", `/oauth/authorize?${base}&client_id=Good.123456&client%5Fid=Evil.654321`, 400);
  await check("authorize client%5Fid + client_id", `/oauth/authorize?${base}&client%5Fid=Evil.654321&client_id=Good.123456`, 400);
  await check(
    "authorize POST redirect_uri + redirect%5Furi",
    `/oauth/authorize?${base}&client_id=Good.123456&redirect%5Furi=https://evil.example.org/cb`,
    400,
    { method: "POST" }
  );
  await check(
    "authorize code_challenge + code%5Fchallenge",
    `/oauth/authorize?${base}&client_id=Good.123456&code%5Fchallenge=${CHALLENGE}`,
    400
  );
  await check("sign-in next + nex%74", `/_edge/sign-in?next=/documents&nex%74=//evil.example.org/`, 400, { auth: false });
  await check("callback state + stat%65", `/_edge/callback?code=good&state=s1&stat%65=s2`, 400, { auth: false });
  await check("signed-out end + en%64", `/auth/signed-out?end=1&en%64=2`, 400, { auth: false });
  await check("agents metadata dup query", `/.well-known/oauth-authorization-server?a=1&%61=2`, 400, { auth: false });
  await check("documents plus vs %20 key", `/documents?a+b=1&a%20b=2`, 400);
  await check("documents hex case %5fid vs %5Fid", `/documents?client%5fid=1&client%5Fid=2`, 400);

  // Repeated identical raw key: first value wins identically on Worker, CloudFront, and URLSearchParams.
  await check("authorize repeated same raw client_id", `/oauth/authorize?${base}&client_id=Good.123456&client_id=Other.999999`, 200);
  await check(
    "authorize repeated same raw redirect_uri (good first)",
    `/oauth/authorize?${base}&client_id=Good.123456&redirect_uri=https://evil.example.org/cb`,
    200
  );
  await check(
    "authorize malformed first client_id=%ZZ + valid second",
    `/oauth/authorize?${base}&client_id=%ZZ&client_id=Good.123456`,
    400
  );
  await check("prototype property keys", `/documents?toString=1&constructor=2&__proto__=3`, 200);

  return outcomeOf(cases, "query-string rules matched across Worker and CloudFront");
}

/** F8(d): Worker and CloudFront parity for privateHost + trustedRedirects, plus end-to-end PrivateLink code exchange. */
async function privateTrustedParity(): Promise<Outcome> {
  const m: Setup = { open: false, idp: "oidc", site: "cross" };
  const cases: [string, string][] = [];
  const privCfg = { health: undefined, privateHost: PRIV_HOST, redirects: [TRUSTED_CB], trustedRedirects: [TRUSTED_CB] };

  for (const agents of ["off", "bridge", "oauth"] as const) {
    const [wWork, wCf] = [
      await worldOf(m, { mount: "worker", agents, config: privCfg }),
      await worldOf(m, { mount: "cloudfront", agents, config: privCfg }),
    ];
    const [bWork, bCf] = [await signedIn(wWork), await signedIn(wCf)];
    const [sWork, sCf]: [Side, Side] = [
      { w: wWork, b: bWork, tokens: null },
      { w: wCf, b: bCf, tokens: null },
    ];
    const [ckWork, ckCf] = [
      bWork.cookies(new URL(wWork.origin()), wWork.c.shell, true),
      bCf.cookies(new URL(wCf.origin()), wCf.c.shell, true),
    ];
    const trustedQ = new URLSearchParams({ ...WHOLE, redirect_uri: TRUSTED_CB }).toString();
    const evilQ = new URLSearchParams({ ...WHOLE, redirect_uri: "https://evil.example.org/cb" }).toString();

    const compare = async (
      name: string,
      path: string,
      o: { method?: string; headers?: Record<string, string>; body?: string; auth?: boolean } = {}
    ) => {
      const mk = (ck: string) =>
        new Request(`${wWork.origin()}${path}`, {
          method: o.method ?? "GET",
          headers: { ...(o.headers ?? {}), ...(o.auth !== false ? { cookie: ck } : {}) },
          ...(o.body != null ? { body: o.body } : {}),
        });
      const [rw, rc] = [await said(sWork, mk(ckWork)), await said(sCf, mk(ckCf))];
      cases.push([`${agents}: ${name}`, rw == rc ? "" : `Worker ${rw}, CloudFront ${rc}`]);
    };

    // Silent top-level GET /oauth/authorize to deploy-trusted redirect -> 302 with code + iss=privateHost.
    await compare("silent trusted GET /oauth/authorize", `/oauth/authorize?${trustedQ}`, { headers: PAGE });
    // Framed GET /oauth/authorize to deploy-trusted redirect -> 200 (never silent-redirects inside a frame).
    await compare("framed trusted GET /oauth/authorize", `/oauth/authorize?${trustedQ}`, {
      headers: { ...PAGE, "sec-fetch-dest": "iframe" },
    });
    // POST approve & deny on /oauth/authorize -> 302 with iss=privateHost.
    const postHdr = { "content-type": "application/x-www-form-urlencoded", origin: wWork.origin(), "sec-fetch-site": "same-origin" };
    await compare("POST /oauth/authorize approve", `/oauth/authorize?${trustedQ}`, { method: "POST", headers: postHdr, body: "approve=1" });
    await compare("POST /oauth/authorize deny", `/oauth/authorize?${trustedQ}`, { method: "POST", headers: postHdr, body: "deny=1" });
    await compare("disallowed redirect on /oauth/authorize", `/oauth/authorize?${evilQ}`, { headers: PAGE });
    await compare("unauth tab /oauth/authorize", `/oauth/authorize?${trustedQ}`, { headers: PAGE, auth: false });
    await compare("unauth frame /oauth/authorize", `/oauth/authorize?${trustedQ}`, {
      headers: { ...PAGE, "sec-fetch-dest": "iframe" },
      auth: false,
    });
    // Shell OAuth endpoints match (404 in off, served in bridge and oauth).
    await compare("shell metadata", "/.well-known/oauth-authorization-server", { auth: false });
    await compare("shell register", "/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: [TRUSTED_CB], client_name: "PrivateAgent" }),
      auth: false,
    });

    // End-to-end: EC2-minted silent code has iss=https://mcp... and exchanges on the privateHost mount under PRIVATE_EDGE_KEY.
    const wPriv = await worldOf(m, { mount: "worker", agents, config: { ...privCfg, key: PRIVATE_EDGE_KEY } });
    const cfSilent = await wCf.fetch(new Request(`${wCf.origin()}/oauth/authorize?${trustedQ}`, { headers: { ...PAGE, cookie: ckCf } }));
    const loc = cfSilent.headers.get("location");
    const locUrl = loc ? new URL(loc) : null;
    const code = locUrl?.searchParams.get("code") ?? "";
    const iss = locUrl?.searchParams.get("iss") ?? "";
    cases.push([
      `${agents}: CloudFront silent redirect carries code & privateHost iss`,
      cfSilent.status == 302 && code.startsWith("c.") && iss == `https://${PRIV_HOST}`
        ? ""
        : `status=${cfSilent.status} iss=${iss} code=${code.slice(0, 8)}`,
    ]);

    const tokRes = await wPriv.fetch(
      new Request(`https://${PRIV_HOST}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: codeForm(WHOLE.client_id, code, { redirect_uri: TRUSTED_CB }),
      })
    );
    const tokJson = tokRes.status == 200 ? ((await tokRes.json()) as { access_token?: string; refresh_token?: string }) : null;
    const mcpRes = tokJson?.access_token
      ? await wPriv.fetch(
          new Request(`https://${PRIV_HOST}/mcp`, {
            method: "POST",
            headers: { authorization: `Bearer ${tokJson.access_token}` },
            body: "{}",
          })
        )
      : null;
    cases.push([
      `${agents}: CloudFront code exchanges on privateHost and opens /mcp`,
      tokRes.status == 200 && mcpRes?.status == 200 && mcpRes.headers.get("x-erga-stub") == "agent"
        ? ""
        : `token=${tokRes.status} mcp=${mcpRes?.status} stub=${mcpRes?.headers.get("x-erga-stub")}`,
    ]);
    // Key split: privateHost rejects codes signed under CloudFront's KVS key, and CloudFront rejects cookies signed under PRIVATE_EDGE_KEY.
    const wrongKeyTok = await wWork.fetch(
      new Request(`https://${PRIV_HOST}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: codeForm(WHOLE.client_id, code, { redirect_uri: TRUSTED_CB }),
      })
    );
    const bPriv = await signedIn(wPriv);
    const ckPriv = bPriv.cookies(new URL(wPriv.origin()), wPriv.c.shell, true);
    const cfRefusesPrivKey = await wCf.fetch(new Request(`${wCf.origin()}/api/x`, { headers: { cookie: ckPriv } }));
    cases.push([
      `${agents}: CloudFront and privateHost signing keys are isolated`,
      wrongKeyTok.status == 400 && cfRefusesPrivKey.status == 401 ? "" : `wrongKeyTok=${wrongKeyTok.status} cf=${cfRefusesPrivKey.status}`,
    ]);

    for (const blocked of ["/", "/documents", "/oauth/authorize", "/_edge/sign-in", "/auth/signed-out"]) {
      const r = await wWork.fetch(new Request(`https://${PRIV_HOST}${blocked}`, { headers: PAGE }));
      cases.push([`${agents}: privateHost blocks ${blocked}`, r.status == 404 ? "" : `got ${r.status}`]);
    }
  }
  return outcomeOf(cases, "privateHost & trustedRedirects matched across Worker and CloudFront");
}

/** F8(d): Parity between Worker pages-origin handlers and the built AWS GatePages CloudFront Function. */
async function pagesParity(): Promise<Outcome> {
  const shell = "erga.example.com";
  const appOrigin = `https://${shell}`;
  const deployed = await buildPagesFunction({ shell, https: true }, false, () => {});
  const cases: [string, string][] = [];
  const bytes = new TextEncoder().encode(deployed).length;
  cases.push([
    "GatePages fits 10 KB and passes cloudfront-js-2.0 check",
    bytes <= FUNCTION_MAX && !refused(deployed).length ? "" : `${bytes} B, refused=${refused(deployed).join(",")}`,
  ]);

  const dir = mkdtempSync(join(realpathSync(tmpdir()), "pages-parity-"));
  try {
    const file = join(dir, "pages.mjs");
    writeFileSync(file, await buildPagesFunction({ shell, https: true }, true));
    const cfHandler = (await import(file)).handler as (e: {
      request: { method: string; uri: string; headers: Record<string, { value: string }> };
    }) => { statusCode: number; headers: Record<string, { value: string }>; cookies?: unknown; body?: { data: string } };

    // Worker equivalent of server/app.ts's pages-origin routing (zero cookies, strict SW & nav checks).
    const workerPages = async (uri: string, method: string, headers: Record<string, string>): Promise<Response> => {
      if (uri == "/erga-sw.js" && (method == "GET" || method == "HEAD")) {
        const res = toWeb(await serveParentFetchWorker());
        return method == "HEAD" ? new Response(null, { status: res.status, headers: res.headers }) : res;
      }
      if (headers["service-worker"]?.trim().toLowerCase() == "script")
        return new Response("Forbidden", { status: 403, headers: { "cache-control": "no-store", vary: "Service-Worker" } });
      if (uri == "/erga-clear" && method == "GET") return toWeb(serveClear(appOrigin, null));
      const dest = headers["sec-fetch-dest"] ?? "";
      if (method == "GET" && (uri == "/erga-loader" || headers["sec-fetch-mode"] == "navigate" || /^(iframe|frame|document)$/.test(dest)))
        return toWeb(await serveParentFetchLoader(appOrigin, null));
      return new Response("Forbidden", { status: 403, headers: { "cache-control": "no-store", vary: PAGES_VARY } });
    };

    const probes: [string, string, string, Record<string, string>][] = [
      ["GET /erga-sw.js", "/erga-sw.js", "GET", { "service-worker": "script" }],
      ["HEAD /erga-sw.js", "/erga-sw.js", "HEAD", {}],
      ["rogue SW on doc path", "/ada/notes/sw.js", "GET", { "service-worker": "script", "sec-fetch-mode": "navigate" }],
      ["rogue SW on /erga-clear", "/erga-clear", "GET", { "service-worker": " Script " }],
      ["GET /erga-clear in iframe", "/erga-clear", "GET", { "sec-fetch-dest": "iframe" }],
      ["GET /erga-loader", "/erga-loader", "GET", {}],
      ["GET doc iframe nav", "/ada/notes/index.html", "GET", { "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" }],
      ["GET doc document nav", "/ada/notes/index.html", "GET", { "sec-fetch-dest": "document" }],
      ["GET direct subresource style", "/ada/notes/style.css", "GET", { "sec-fetch-dest": "style", "sec-fetch-mode": "no-cors" }],
      ["GET direct subresource fetch", "/ada/notes/secret.json", "GET", { "sec-fetch-dest": "empty" }],
      ["POST doc path", "/ada/notes/index.html", "POST", { "sec-fetch-mode": "navigate" }],
    ];

    for (const [name, uri, method, hdrs] of probes) {
      const cf = cfHandler({
        request: {
          method,
          uri,
          headers: Object.fromEntries(Object.entries(hdrs).map(([k, v]) => [k, { value: v }])),
        },
      });
      const wk = await workerPages(uri, method, hdrs);
      const wkBody = method == "HEAD" ? "" : await wk.text();
      const cfBody = cf.body?.data ?? "";
      const errs: string[] = [];
      if (wk.status != cf.statusCode) errs.push(`status worker=${wk.status} cf=${cf.statusCode}`);
      if (wk.headers.getSetCookie().length || cf.cookies) errs.push("unexpected cookie");
      if (wk.status == 200 && uri == "/erga-sw.js") {
        if (wk.headers.get("service-worker-allowed") != "/" || cf.headers["service-worker-allowed"]?.value != "/")
          errs.push("missing Service-Worker-Allowed: /");
        if (method == "HEAD" && (wkBody || cfBody)) errs.push("HEAD returned body");
      }
      if (wk.status == 200 && uri == "/erga-clear") {
        const wCsp = wk.headers.get("content-security-policy") ?? "";
        const cCsp = cf.headers["content-security-policy"]?.value ?? "";
        if (!wCsp.includes(`frame-ancestors ${appOrigin}`) || !cCsp.includes(`frame-ancestors ${appOrigin}`))
          errs.push(`CSP frame-ancestors mismatch worker="${wCsp}" cf="${cCsp}"`);
        if (wk.headers.get("referrer-policy") != "no-referrer" || cf.headers["referrer-policy"]?.value != "no-referrer")
          errs.push("missing referrer-policy: no-referrer");
        if (wkBody.includes(',"*"') || cfBody.includes(',"*"') || !wkBody.includes(appOrigin) || !cfBody.includes(appOrigin))
          errs.push("clear postMessage origin must name appOrigin, never *");
      }
      if (wk.status == 200 && uri != "/erga-sw.js" && uri != "/erga-clear") {
        for (const [label, body, csp] of [
          ["worker", wkBody, wk.headers.get("content-security-policy") ?? ""],
          ["cf", cfBody, cf.headers["content-security-policy"]?.value ?? ""],
        ] as const) {
          const script = /<script>([\s\S]+)<\/script>$/.exec(body)?.[1] ?? "";
          const hash = createHash("sha256").update(script).digest("base64");
          if (!csp.includes(`script-src 'sha256-${hash}'`) || !csp.includes(`frame-ancestors ${appOrigin}`))
            errs.push(`${label} loader CSP invalid`);
        }
      }
      cases.push([name, errs.join("; ")]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return outcomeOf(cases, "GatePages matched Worker pages-origin rules");
}

export const PARITY: Check[] = [
  { id: "mounts", kind: "parity", title: "The Worker and CloudFront answer every request alike", why: "R16", run: mountsCheck },
  { id: "sign-ins", kind: "parity", title: "The gate's own sign-in and Access end the same journeys alike", why: "R16, R12", run: signIns },
  {
    id: "query",
    kind: "parity",
    title: "The Worker and CloudFront parse query strings alike and refuse duplicate encoded keys",
    why: "R16, R11",
    run: queryParity,
  },
  {
    id: "private-trusted",
    kind: "parity",
    title: "The Worker and CloudFront match on privateHost and deploy-trusted redirects",
    why: "R16, R11",
    run: privateTrustedParity,
  },
  {
    id: "pages",
    kind: "parity",
    title: "GatePages on CloudFront matches the Worker's cookie-free pages-origin rules",
    why: "R16, R9, R10",
    run: pagesParity,
  },
];

if (import.meta.main) {
  const p = await mounts();
  console.log(`${p.requests} requests, ${p.same} alike, ${p.differences.length} kinds of difference`);
  const only = process.argv[2];
  for (const d of p.differences.filter((x) => !only || classOf(x) == only).slice(0, Number(process.env.TOP ?? 80)))
    console.log(
      `${String(d.count).padStart(5)}  [${classOf(d)}] ${d.where}\n        worker: ${d.worker}\n        cloudfront: ${d.cloudfront}\n        e.g. ${d.example}`
    );
}
