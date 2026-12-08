// Parity (R16): the gate answers alike wherever it runs, and alike for the two ways to sign people in.
//
//   mounts    the Worker's mount (gate/mounts/web.ts) against the CloudFront functions and the Lambda
//             (gate/mounts/aws), on the two deployments that CloudFront has, with the agents' OAuth server on and off:
//             every host, path, method and credential, each kind of body, and the flows that take more than one request
//   sign-ins  members only, the gate's own sign-in (OIDC) against Cloudflare Access: the same journeys, side by side
//
// An answer is compared by its status, who Erga heard, the cookies it sets and ends, and where it sends the client.

import { type AgentMode, type Config, seal } from "../../../../gate/core.ts";
import { webPort } from "../../../../gate/port.ts";
import { agentTokens, appPage, type Check, frameDoc, type Outcome, signedIn, type Tokens, worldOf } from "./checks.ts";
import { JOURNEYS } from "./journeys.ts";
import { APP, CUSTOM, hopOf, MODES, routeOf } from "./situations.ts";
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
    agents == "oauth"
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
      label: agents == "oauth" ? "" : `no OAuth server (${agents}): `,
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
  ["the agents' addresses on a host that is not the shell", (d) => /^(custom|document|other) /.test(d.where)],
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

export const PARITY: Check[] = [
  { id: "mounts", kind: "parity", title: "The Worker and CloudFront answer every request alike", why: "R16", run: mountsCheck },
  { id: "sign-ins", kind: "parity", title: "The gate's own sign-in and Access end the same journeys alike", why: "R16, R12", run: signIns },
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
