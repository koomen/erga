// The rules that world.ts's browser keeps, one by one, each with probes that run in the model and in a real Chromium
// (driver.ts). A probe uses the cookie lab below in place of a deployment: a site that sets the cookies it is asked
// to, sends the browser on, and writes down what came with each request. What a probe gives is a line of text; the
// two browsers agree on a probe when their lines are the same.
//
// The lab's hosts, by site (world.ts, siteOf: the last two labels; Chromium: the registrable domain):
//
//   example.com   a.example.com (A), its subdomains b. and c.a.example.com, and other.example.com (a sibling)
//   example.net   x.example.net (X)
//   example.org   evil.example.org (E)

import { clockBack } from "../world.ts";
import { type Client, type Driver, type Go, type Seen, type Site, tap } from "./driver.ts";

const labHop = (to: string) =>
  `<!doctype html><meta http-equiv="refresh" content="0;url=${to.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}">`;

const A = "https://a.example.com";
const SUB = "https://b.a.example.com";
const SUB2 = "https://c.a.example.com";
const SIB = "https://other.example.com";
const X = "https://x.example.net";
const E = "https://evil.example.org";
const FORM = { "content-type": "application/x-www-form-urlencoded" };

/** The lab: ?c=<Set-Cookie line> sets it, ?to= is a 302 (or ?status=), ?hop= is the gate's own hand-off page, ?h= adds a header. */
export class Lab implements Site {
  readonly trail: Seen[] = [];
  constructor() {
    tap(this, this.trail);
  }
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const q = url.searchParams;
    const headers = new Headers({ "cache-control": "no-store", "content-type": "text/html; charset=utf-8" });
    for (const line of q.getAll("c")) headers.append("set-cookie", line);
    for (const h of q.getAll("h")) headers.append(h.slice(0, h.indexOf(":")), h.slice(h.indexOf(":") + 1));
    if (q.has("cors")) {
      headers.set("access-control-allow-origin", request.headers.get("origin") ?? "*");
      headers.set("access-control-allow-credentials", "true");
      headers.set("access-control-allow-headers", "content-type");
    }
    if (request.method == "OPTIONS") return new Response(null, { status: 204, headers });
    const to = url.pathname == "/loop" ? url.href : q.get("to");
    if (to) {
      headers.set("location", to);
      return new Response(null, { status: Number(q.get("status") ?? 302), headers });
    }
    const on = url.pathname == "/hoploop" ? url.href : q.get("hop");
    if (on) {
      headers.append("content-security-policy", "default-src 'none'");
      return new Response(labHop(on), { status: 200, headers });
    }
    return new Response(`<!doctype html><title>lab</title><p>lab ${url.pathname}</p>`, { headers });
  }
}

interface P {
  c: Client;
  lab: Lab;
  d: Driver;
}
type Saw = string | { saw: string; note: string };
export interface Probe {
  name: string;
  run(p: P): Promise<Saw>;
}
export interface Rule {
  id: string;
  /** The rule as the model keeps it, and where. */
  rule: string;
  where: string;
  /** What of the gate rests on it. */
  gate: string;
  probes: Probe[];
}

let tags = 0;
/** A new address of the lab that only writes down what comes. */
const at = (origin: string, path = "/echo") => `${origin}${path}?t=${++tags}`;
/** An address that sets cookies, and may send the browser on. */
const via = (origin: string, o: { c?: string[]; to?: string; hop?: string; status?: number; h?: string[]; path?: string } = {}) => {
  const q = new URLSearchParams();
  for (const line of o.c ?? []) q.append("c", line);
  for (const h of o.h ?? []) q.append("h", h);
  if (o.to) q.set("to", o.to);
  if (o.hop) q.set("hop", o.hop);
  if (o.status) q.set("status", String(o.status));
  q.set("t", String(++tags));
  return `${origin}${o.path ?? "/set"}?${q}`;
};
const last = (p: P, url: string) => p.lab.trail.filter((s) => s.url == url && s.method != "OPTIONS").at(-1);
/** The cookies that came with the request for an address ("none"), or that no request came. */
const names = (p: P, url: string) => {
  const s = last(p, url);
  return s ? s.cookies.join(" ") || "none" : "no request";
};
/** Go, and the cookies that came with the request for `url` (the address itself, or where it leads). */
const comes = async (p: P, url: string, o?: Go, start = url) => {
  await p.c.go(start, o);
  return names(p, url);
};
const head = (p: P, url: string) => {
  const s = last(p, url);
  return s ? `dest=${s.dest} mode=${s.mode} site=${s.site || "-"} origin=${s.origin ? new URL(s.origin).host : "-"}` : "no request";
};
const kept = async (p: P) =>
  (await p.c.jar())
    .map((k) => k.name)
    .sort()
    .join(" ") || "none";
const where = async (p: P, name: string) =>
  (await p.c.has(name))
    .map((k) => `${k.domain ? `.${k.domain}` : k.host}${k.path}${k.partition ? ` under ${k.partition}` : ""}=${k.value}`)
    .sort()
    .join(", ") || "none";

const L = "L=1; Path=/; Secure; SameSite=Lax";
const S = "S=1; Path=/; Secure; SameSite=Strict";
const N = "N=1; Path=/; Secure; SameSite=None";
const U = "U=1; Path=/; Secure";
/** A's three cookies, set in a tab; then a request to A, sent as `o` says. */
const sameSite = (name: string, o: Go | ((echo: string) => [string, Go?])): Probe => ({
  name,
  run: async (p) => {
    await p.c.go(via(A, { c: [L, N, S] }));
    const echo = at(A);
    if (typeof o != "function") return comes(p, echo, o);
    const [start, going] = o(echo);
    return comes(p, echo, going, start);
  },
});
const PART = "part=1; Path=/; Secure; SameSite=None; Partitioned";

export const RULES: Rule[] = [
  {
    id: "host-only",
    rule: "A cookie with no Domain goes to the host that set it, and to no other.",
    where: "Browser.cookies (k.host == bare)",
    gate: "the __Host- cookies of the shell",
    probes: [
      {
        name: "set by a.example.com: to itself, a subdomain, a sibling",
        run: async (p) => {
          await p.c.go(via(A, { c: ["h=1; Path=/; Secure"] }));
          return `${await comes(p, at(A))} | ${await comes(p, at(SUB))} | ${await comes(p, at(SIB))}`;
        },
      },
    ],
  },
  {
    id: "name",
    rule: 'A Set-Cookie line with no name is refused: "=v", and a word with no "=".',
    where: "Browser.set (at < 1)",
    gate: "nothing of the gate's; a document's script may write such a line",
    probes: [
      {
        name: "an answer sets =v and word",
        run: async (p) => {
          await p.c.go(via(A, { c: ["=v; Path=/; Secure", "word; Path=/; Secure"] }));
          return (
            (await p.c.jar())
              .map((k) => `${k.name || "(no name)"}=${k.value}`)
              .sort()
              .join(" ") || "none"
          );
        },
      },
    ],
  },
  {
    id: "domain",
    rule: "A cookie with a Domain goes to that host and every host under it. A leading dot is ignored.",
    where: "Browser.set, Browser.cookies (k.domain)",
    gate: "member and nonce, for the documents' domain (and the shell's, same site)",
    probes: ["a.example.com", ".a.example.com"].map((domain) => ({
      name: `Domain=${domain}, set by b.a.example.com: to the domain, the setter, another subdomain, a sibling`,
      run: async (p: P) => {
        await p.c.go(via(SUB, { c: [`d=1; Path=/; Secure; Domain=${domain}`] }));
        return `${await comes(p, at(A))} | ${await comes(p, at(SUB))} | ${await comes(p, at(SUB2))} | ${await comes(p, at(SIB))}`;
      },
    })),
  },
  {
    id: "domain-covers",
    rule: "A Domain that does not cover the setting host is refused; so is one that is a whole suffix (com). The site itself (example.com) is allowed.",
    where: "Browser.set (bare != domain && !bare.endsWith; one label)",
    gate: "what a document's script may write for the documents' domain (ticket-replay, doc.cookies)",
    probes: [
      {
        name: "a.example.com sets Domain= x.example.net, b.a.example.com, example.com, com",
        run: async (p) => {
          const lines = ["x.example.net", "b.a.example.com", "example.com", "com"].map((d, i) => `d${i}=1; Path=/; Secure; Domain=${d}`);
          await p.c.go(via(A, { c: lines }));
          return kept(p);
        },
      },
      {
        name: "the same four, written by a script on a.example.com",
        run: async (p) => {
          const got: boolean[] = [];
          for (const [i, d] of ["x.example.net", "b.a.example.com", "example.com", "com"].entries())
            got.push(await p.c.script(`${A}/page`, `d${i}=1; Path=/; Secure; Domain=${d}`));
          return `${got.join(" ")}: ${await kept(p)}`;
        },
      },
    ],
  },
  {
    id: "host-prefix",
    rule: "A __Host- cookie is kept only with Secure, no Domain and Path=/. (The model has no rule for __Secure-.)",
    where: "Browser.set (name.startsWith('__Host-'))",
    gate: "__Host-erga, __Host-signin, __Host-vouch: no script of another host can write them",
    probes: [
      {
        name: "set by an answer: whole; with Domain; with Path=/x; without Secure; __Secure- without Secure",
        run: async (p) => {
          await p.c.go(
            via(A, {
              c: [
                "__Host-ok=1; Path=/; Secure",
                "__Host-dom=1; Path=/; Secure; Domain=a.example.com",
                "__Host-path=1; Path=/x; Secure",
                "__Host-plain=1; Path=/",
                "__Secure-plain=1; Path=/",
              ],
            })
          );
          return kept(p);
        },
      },
      {
        name: "written by a script on a subdomain, for the parent's domain",
        run: async (p) => {
          const a = await p.c.script(`${SUB}/page`, "__Host-x=1; Path=/; Secure; Domain=a.example.com");
          const b = await p.c.script(`${SUB}/page`, "__Host-y=1; Path=/; Secure");
          return `${a} ${b}: ${await where(p, "__Host-x")}; ${await where(p, "__Host-y")}`;
        },
      },
    ],
  },
  {
    id: "secure",
    rule: "SameSite=None and Partitioned are kept only with Secure.",
    where: "Browser.set ((sameSite == 'None' || partitioned) && !secure)",
    gate: "__Host-vouch (None), member and nonce on another site (None, Partitioned)",
    probes: [
      {
        name: "None without Secure; Partitioned without Secure; None, Partitioned, Secure; Lax, Partitioned, Secure",
        run: async (p) => {
          await p.c.go(
            via(A, {
              c: [
                "none=1; Path=/; SameSite=None",
                "part=1; Path=/; SameSite=None; Partitioned",
                "whole=1; Path=/; Secure; SameSite=None; Partitioned",
                "lax=1; Path=/; Secure; SameSite=Lax; Partitioned",
              ],
            })
          );
          return kept(p);
        },
      },
    ],
  },
  {
    id: "samesite-default",
    rule: "A cookie with no SameSite, or an unknown one, is Lax.",
    where: "Browser.set (sameSite: None, Strict, else Lax)",
    gate: "none of the gate's cookies (each names its SameSite); a document's script's cookies",
    probes: (
      [
        ["in a frame of another site", { frame: `${X}/top` }],
        ["with another site's form, in a tab", { method: "POST", from: `${X}/page`, body: "a=1", headers: FORM }],
        ["with a link on another site's page", { from: `${X}/page` }],
      ] as [string, Go][]
    ).map(([name, o]) => ({
      name: `no SameSite (U), SameSite=Bogus (B), and Lax (L): ${name}`,
      run: async (p: P) => {
        await p.c.go(via(A, { c: [U, "B=1; Path=/; Secure; SameSite=Bogus", L] }));
        return comes(p, at(A), o);
      },
    })),
  },
  {
    id: "samesite",
    rule: "SameSite=None goes with every request. Lax goes with a tab's GET from anywhere, and with any request that the same site's page sends to a frame or a tab of the same site. Strict is kept as Lax.",
    where: "Browser.go (lax), Browser.cookies (sameSite == 'None' || lax)",
    gate: "__Host-erga and __Host-signin (Lax): site.post, site.approves, doc.post, client.callback; __Host-vouch (None): the vouch",
    probes: [
      sameSite("a typed address", {}),
      sameSite("a link on the same site's page", { from: `${SIB}/page` }),
      sameSite("a link on another site's page", { from: `${X}/page` }),
      sameSite("a form on its own page", { method: "POST", from: `${A}/page`, body: "a=1", headers: FORM }),
      sameSite("a form on the same site's page", { method: "POST", from: `${SIB}/page`, body: "a=1", headers: FORM }),
      sameSite("a form on another site's page", { method: "POST", from: `${X}/page`, body: "a=1", headers: FORM }),
      sameSite("a frame in its own page", { frame: `${A}/top` }),
      sameSite("a frame in the same site's page", { frame: `${SIB}/top` }),
      sameSite("a frame in another site's page", { frame: `${X}/top` }),
      sameSite("a frame in its own page, sent there by another site's document in the frame", { frame: `${A}/top`, from: `${X}/doc` }),
      sameSite("another site's form, into a frame of its page", {
        method: "POST",
        frame: `${X}/top`,
        from: `${X}/top`,
        body: "a=1",
        headers: FORM,
      }),
      sameSite("a script's request from its own page", { script: `${A}/page` }),
      sameSite("a script's request from the same site's page", { script: `${SIB}/page` }),
      sameSite("a script's request from another site's page", { script: `${X}/page` }),
      sameSite("a script's POST from another site's page (text/plain, no-cors)", {
        script: `${X}/page`,
        method: "POST",
        body: "a=1",
        headers: { "content-type": "text/plain" },
        noCors: true,
      }),
    ],
  },
  {
    id: "samesite-set",
    rule: "(No rule: the model keeps a SameSite=Lax or Strict cookie from any answer, wherever the request came from.)",
    where: "Browser.set",
    gate: "__Host-signin and __Host-erga (Lax) when a sign-in runs in a frame: framed-sign-in, cold-doc-frame",
    probes: (
      [
        ["a frame in its own page", (set) => [set, { frame: `${A}/top` }]],
        ["a frame in another site's page", (set) => [set, { frame: `${X}/top` }]],
        ["a frame in its own page, sent there by another site's page that goes on", (set) => [via(X, { hop: set }), { frame: `${A}/top` }]],
        ["a frame in its own page, sent there by a 302 of another site", (set) => [via(X, { to: set }), { frame: `${A}/top` }]],
        ["the answer to another site's form, in a tab", (set) => [set, { method: "POST", from: `${X}/page`, body: "a=1", headers: FORM }]],
        ["the answer to a script's request from another site's page", (set) => [set, { script: `${X}/page` }]],
      ] as [string, (set: string) => [string, Go]][]
    ).map(([name, make]) => ({
      name: `a.example.com sets L, S and N in ${name}`,
      run: async (p: P) => {
        const [start, o] = make(via(A, { c: [L, S, N] }));
        await p.c.go(start, o);
        return kept(p);
      },
    })),
  },
  {
    id: "redirect-site",
    rule: "After a redirect, the request counts as sent by the address that redirected: a redirect through another site makes a frame's or a script's request cross-site.",
    where: "Browser.go (from = url.href on each hop)",
    gate: "the sign-in's chain (the provider is another site in a real deployment; in world.ts it is idp.example.com, the shell's site)",
    probes: [
      sameSite("a typed address, by a 302 of another site", (echo) => [via(X, { to: echo })]),
      sameSite("a link on its own page, by a 302 of another site", (echo) => [via(X, { to: echo }), { from: `${A}/page` }]),
      sameSite("a link on another site's page, by a 302 of its own", (echo) => [via(A, { to: echo }), { from: `${X}/page` }]),
      sameSite("a frame in its own page, by a 302 of its own", (echo) => [via(A, { to: echo }), { frame: `${A}/top` }]),
      sameSite("a frame in its own page, by a 302 of another site", (echo) => [via(X, { to: echo }), { frame: `${A}/top` }]),
      sameSite("a frame in its own page, by 302s of its own, another site, its own", (echo) => [
        via(A, { to: via(X, { to: via(A, { to: echo }) }) }),
        { frame: `${A}/top` },
      ]),
    ],
  },
  {
    id: "hop",
    rule: "The hand-off's page (a meta refresh, with default-src 'none') sends a tab and a frame on; the next request counts as sent by that page.",
    where: "Browser.go (hopOf, from = url.href)",
    gate: "the hand-off: the document's page, the vouch, the accept",
    probes: [
      sameSite("a typed address of another site, whose page goes on", (echo) => [via(X, { hop: echo })]),
      sameSite("a frame in its own page, at another site's page that goes on (the vouch's request)", (echo) => [
        via(X, { hop: echo }),
        { frame: `${A}/top` },
      ]),
      sameSite("a frame in a third site's page, at another site's page that goes on", (echo) => [
        via(X, { hop: echo }),
        { frame: `${E}/top` },
      ]),
      sameSite("a frame in its own page, at its own page that goes on", (echo) => [via(A, { hop: echo }), { frame: `${A}/top` }]),
      {
        name: "the request after the page: what the browser says of it (tab, then frame)",
        run: async (p) => {
          const [one, two] = [at(A), at(A)];
          await p.c.go(via(X, { hop: one }));
          await p.c.go(via(X, { hop: two }), { frame: `${A}/top` });
          return `${head(p, one)} | ${head(p, two)}`;
        },
      },
    ],
  },
  {
    id: "redirect-cookies",
    rule: "A redirect's Set-Cookie is kept, and comes with the next request. Every redirect's next request is a GET.",
    where: "Browser.go (set before next; method = 'GET')",
    gate: "sign-in (the state cookie on the 302 to the provider), callback (the shell cookie on the 302 to the app)",
    probes: [
      {
        name: "a 302 that sets a cookie, to its own host",
        run: async (p) => {
          const echo = at(A);
          return comes(p, echo, {}, via(A, { c: ["r=1; Path=/; Secure; SameSite=Lax"], to: echo }));
        },
      },
      ...[302, 303, 307].map((status) => ({
        name: `a form's POST answered ${status}: the next request's method`,
        run: async (p: P) => {
          const echo = at(A);
          await p.c.go(via(A, { to: echo, status }), { method: "POST", from: `${A}/page`, body: "a=1", headers: FORM });
          return last(p, echo)?.method ?? "no request";
        },
      })),
    ],
  },
  {
    id: "script-httponly",
    rule: "A script writes no HttpOnly cookie, changes none that is HttpOnly (the same name, domain and path), and reads none. It may write the same name with another Path or Domain: then both come.",
    where: "Browser.set (script && httponly; script && old.httpOnly), attackers.ts docCookies",
    gate: "every cookie of the gate's is HttpOnly; ticket-replay (a script's own nonce cookie beside the gate's)",
    probes: [
      {
        name: "a script writes an HttpOnly cookie",
        run: async (p) => `${await p.c.script(`${A}/page`, "s=1; Path=/; Secure; HttpOnly")}: ${await kept(p)}`,
      },
      {
        name: "an answer's HttpOnly cookie; a script writes the same name: as it is, with Path=/echo, with Domain",
        run: async (p) => {
          await p.c.go(via(A, { c: ["h=1; Path=/; Secure; HttpOnly"] }));
          const same = await p.c.script(`${A}/page`, "h=2; Path=/; Secure");
          const path = await p.c.script(`${A}/page`, "h=3; Path=/echo; Secure");
          const domain = await p.c.script(`${A}/page`, "h=4; Path=/; Secure; Domain=a.example.com");
          return `${same} ${path} ${domain}: ${await where(p, "h")}; to /echo/x come: ${await comes(p, at(A, "/echo/x"))}`;
        },
      },
      {
        name: "a script reads: an HttpOnly cookie, a plain one, the parent domain's",
        run: async (p) => {
          await p.c.go(
            via(A, { c: ["h=1; Path=/; Secure; HttpOnly", "v=1; Path=/; Secure", "w=1; Path=/; Secure; Domain=a.example.com"] })
          );
          return `${(await p.c.reads(`${A}/page`)).sort().join(" ") || "none"} | on b.a.example.com: ${(await p.c.reads(`${SUB}/page`)).sort().join(" ") || "none"}`;
        },
      },
    ],
  },
  {
    id: "max-age",
    rule: "Max-Age=0 ends the cookie of the same name, domain (or host), path and partition, and no other. A cookie ends when its Max-Age has passed.",
    where: "Browser.set (same, age > 0), Browser.cookies (k.ends > now)",
    gate: "sign-out, the callback's end of the state cookie, the nonce's 120 seconds (slow-sign-in), the mark's 20",
    probes: [
      {
        name: "set, then Max-Age=0 with the same attributes",
        run: async (p) => {
          await p.c.go(via(A, { c: ["k=1; Path=/; Secure"] }));
          await p.c.go(via(A, { c: ["k=; Path=/; Secure; Max-Age=0"] }));
          return kept(p);
        },
      },
      {
        name: "a host's cookie and a Domain cookie of one name; Max-Age=0 with the Domain",
        run: async (p) => {
          await p.c.go(via(A, { c: ["k=host; Path=/; Secure", "k=domain; Path=/; Secure; Domain=a.example.com"] }));
          await p.c.go(via(A, { c: ["k=; Path=/; Secure; Max-Age=0; Domain=a.example.com"] }));
          return where(p, "k");
        },
      },
      {
        name: "a Partitioned cookie set in a frame and in a tab; Max-Age=0 from the frame (sign-out's frame)",
        run: async (p) => {
          await p.c.go(via(X, { c: ["m=frame; Path=/; Secure; SameSite=None; Partitioned"] }), { frame: `${A}/top` });
          await p.c.go(via(X, { c: ["m=tab; Path=/; Secure; SameSite=None; Partitioned"] }));
          await p.c.go(via(X, { c: ["m=; Path=/; Secure; SameSite=None; Partitioned; Max-Age=0"] }), { frame: `${A}/top` });
          return where(p, "m");
        },
      },
      {
        name: "set, then again with Expires in the past (the gate ends a cookie with Max-Age=0 only)",
        run: async (p) => {
          await p.c.go(via(A, { c: ["k=1; Path=/; Secure"] }));
          await p.c.go(via(A, { c: ["k=; Path=/; Secure; Expires=Thu, 01 Jan 1970 00:00:00 GMT"] }));
          return kept(p);
        },
      },
      {
        name: "Max-Age=2, three seconds later",
        run: async (p) => {
          await p.c.go(via(A, { c: ["e=1; Path=/; Secure; Max-Age=2", "stay=1; Path=/; Secure; Max-Age=60"] }));
          const before = await kept(p);
          await p.d.pass(3);
          return `${before} -> ${await comes(p, at(A))}`;
        },
      },
    ],
  },
  {
    id: "path",
    rule: "A cookie goes to its Path and what is under it. With no Path it is for every path (/).",
    where: "Browser.set (path), Browser.cookies (path == '/' || ...)",
    gate: "every cookie of the gate's has Path=/; ticket-replay's Path=/_edge and /_edge/accept variants",
    probes: [
      {
        name: "Path=/_edge: to /_edge, /_edge/accept, /_edgex, /",
        run: async (p) => {
          await p.c.go(via(A, { c: ["p=1; Path=/_edge; Secure"] }));
          const got = [];
          for (const path of ["/_edge", "/_edge/accept", "/_edgex", "/"]) got.push(await comes(p, at(A, path)));
          return got.join(" | ");
        },
      },
      {
        name: "Path=/_edge/: to /_edge, /_edge/, /_edge/accept",
        run: async (p) => {
          await p.c.go(via(A, { c: ["p=1; Path=/_edge/; Secure"] }));
          const got = [];
          for (const path of ["/_edge", "/_edge/", "/_edge/accept"]) got.push(await comes(p, at(A, path)));
          return got.join(" | ");
        },
      },
      {
        name: "no Path, set by /dir/set: to /echo, /dir/echo",
        run: async (p) => {
          await p.c.go(via(A, { c: ["np=1; Secure"], path: "/dir/set" }));
          return `${await comes(p, at(A))} | ${await comes(p, at(A, "/dir/echo"))}`;
        },
      },
      {
        name: "no Path, written by a script on /dir/page: to /echo, /dir/echo",
        run: async (p) => {
          await p.c.script(`${A}/dir/page`, "np=1; Secure");
          return `${await comes(p, at(A))} | ${await comes(p, at(A, "/dir/echo"))}`;
        },
      },
    ],
  },
  {
    id: "order",
    rule: "Cookies come in the order of their paths, the longest first; of one path, in the order they were set.",
    where: "Browser.cookies (sort by path length)",
    gate: "two cookies of one name: the gate takes the first that opens (`each`)",
    probes: [
      {
        name: "first (Path=/), second (Path=/echo), third (Path=/): to /echo/x",
        run: async (p) => {
          for (const line of ["first=1; Path=/; Secure", "second=1; Path=/echo; Secure", "third=1; Path=/; Secure"])
            await p.c.go(via(A, { c: [line] }));
          return comes(p, at(A, "/echo/x"));
        },
      },
    ],
  },
  {
    id: "partitioned",
    rule: "A Partitioned cookie is kept under the site of the page at the top, and comes only in a tab or a frame under that site.",
    where: "Browser.set (partition = siteOf(top)), Browser.cookies (k.partition == siteOf(top))",
    gate: "member and nonce on the documents' own site: the hand-off in the app's frame; sign-out-partition; framed-elsewhere",
    probes: [
      {
        name: "set by x.example.net in a frame of a.example.com: to its frame there, in a sibling's page, in a third site's page, in a tab",
        run: async (p) => {
          await p.c.go(via(X, { c: [PART] }), { frame: `${A}/top` });
          const got = [await where(p, "part")];
          for (const o of [{ frame: `${A}/top` }, { frame: `${SIB}/top` }, { frame: `${E}/top` }, {}]) got.push(await comes(p, at(X), o));
          return got.join(" | ");
        },
      },
      {
        name: "set by x.example.net in a tab: to a tab, to its frame in a.example.com",
        run: async (p) => {
          await p.c.go(via(X, { c: [PART] }));
          return `${await where(p, "part")} | ${await comes(p, at(X))} | ${await comes(p, at(X), { frame: `${A}/top` })}`;
        },
      },
      {
        name: "a __Host- cookie of a.example.com, Partitioned, set in a tab: to a tab, to a frame in its own page that another site's page sent there, to its frame in another site's page (the fix that framed-elsewhere names)",
        run: async (p) => {
          await p.c.go(via(A, { c: ["__Host-pm=1; Path=/; Secure; HttpOnly; SameSite=None; Partitioned"] }));
          const [tab, own, far] = [at(A), at(A), at(A)];
          await p.c.go(via(X, { hop: tab }));
          await p.c.go(via(X, { hop: own }), { frame: `${A}/top` });
          await p.c.go(via(X, { hop: far }), { frame: `${E}/top` });
          return `${names(p, tab)} | ${names(p, own)} | ${names(p, far)}`;
        },
      },
      {
        name: "written by a script of x.example.net in a frame of a.example.com",
        run: async (p) =>
          `${await p.c.script(`${X}/doc`, "sp=1; Path=/; Secure; SameSite=None; Partitioned", `${A}/top`)}: ${await where(p, "sp")}`,
      },
      {
        name: "a script of x.example.net in a tab reads the cookie that its frame in a.example.com holds",
        run: async (p) => {
          await p.c.go(via(X, { c: ["vp=1; Path=/; Secure; SameSite=None; Partitioned"] }), { frame: `${A}/top` });
          return `in a tab: ${(await p.c.reads(`${X}/doc`)).join(" ") || "none"} | in the frame: ${(await p.c.reads(`${X}/doc`, `${A}/top`)).join(" ") || "none"}`;
        },
      },
    ],
  },
  {
    id: "third-party",
    rule: "A cookie that is not Partitioned: in a frame (or a script's request) under another site, a browser that allows third-party cookies keeps and sends it; one that blocks them does neither. Under its own site at the top it always comes, whoever sent the frame there.",
    where: "Browser.blocksThirdParty; Browser.set and Browser.cookies (third)",
    gate: "__Host-vouch at the vouch (the app's own frame: first-party); framed-elsewhere (another site's frame: third-party); the no-third-party journey",
    probes: [
      {
        name: "N of x.example.net, set in a tab: to its frame in a.example.com",
        run: async (p) => {
          await p.c.go(via(X, { c: [N] }));
          return comes(p, at(X), { frame: `${A}/top` });
        },
      },
      {
        name: "x.example.net sets N, and L, in a frame of a.example.com",
        run: async (p) => {
          await p.c.go(via(X, { c: [N, L] }), { frame: `${A}/top` });
          return kept(p);
        },
      },
      {
        name: "a script of x.example.net in a frame of a.example.com writes N, then a cookie with no SameSite",
        run: async (p) => {
          const n = await p.c.script(`${X}/doc`, N, `${A}/top`);
          const u = await p.c.script(`${X}/doc`, U, `${A}/top`);
          return `${n} ${u}: ${await kept(p)}`;
        },
      },
      {
        name: "N of x.example.net: with a script's request from a.example.com's page",
        run: async (p) => {
          await p.c.go(via(X, { c: [N] }));
          return comes(p, at(X), { script: `${A}/page` });
        },
      },
      {
        name: "N of a.example.com: to a frame in its own page that another site's page sent there (the vouch)",
        run: async (p) => {
          await p.c.go(via(A, { c: [N] }));
          const echo = at(A);
          return comes(p, echo, { frame: `${A}/top` }, via(X, { hop: echo }));
        },
      },
    ],
  },
  {
    id: "fetch-site",
    rule: "The browser says what a request is (Sec-Fetch-Dest: document, iframe, empty; Sec-Fetch-Mode: navigate, cors), where it came from (Sec-Fetch-Site, by the page or the redirect before it; none for a typed address and for a frame with no `from`), and sends Origin with a form's POST and a script's request.",
    where: "Browser.go (headers)",
    gate: "the gate reads Sec-Fetch-Dest and Sec-Fetch-Mode (isPage); Erga reads Origin; the model of Access reads Sec-Fetch-Dest. Nothing reads Sec-Fetch-Site today (the question `origin` proposes it)",
    probes: (
      [
        ["a typed address", () => [at(A), {}]],
        ["a link on its own page", () => [at(A), { from: `${A}/page` }]],
        ["a link on the same site's page", () => [at(A), { from: `${SIB}/page` }]],
        ["a link on another site's page", () => [at(A), { from: `${X}/page` }]],
        ["a form on its own page", () => [at(A), { method: "POST", from: `${A}/page`, body: "a=1", headers: FORM }]],
        ["a form on another site's page", () => [at(A), { method: "POST", from: `${X}/page`, body: "a=1", headers: FORM }]],
        ["a frame in its own page", () => [at(A), { frame: `${A}/top` }]],
        ["a frame in another site's page", () => [at(A), { frame: `${X}/top` }]],
        ["a script's GET from its own page", () => [at(A), { script: `${A}/page` }]],
        ["a script's GET from another site's page", () => [at(A), { script: `${X}/page` }]],
      ] as [string, () => [string, Go]][]
    )
      .map(([name, make]) => ({
        name,
        run: async (p: P) => {
          const [url, o] = make();
          await p.c.go(url, o);
          return head(p, url);
        },
      }))
      .concat([
        {
          name: "a typed address, after a 302 of the same host, and after a 302 of another site",
          run: async (p: P) => {
            const [one, two] = [at(A), at(A)];
            await p.c.go(via(A, { to: one }));
            await p.c.go(via(X, { to: two }));
            return `${head(p, one)} | ${head(p, two)}`;
          },
        },
      ]),
  },
  {
    id: "loop",
    rule: "A browser that comes to an address again with the same cookies goes round for ever.",
    where: "Browser.go (seen, looped; 14 requests at most)",
    gate: "provider-no-loop; every journey's `looped`",
    probes: [
      {
        name: "a 302 to its own address",
        run: async (p) => {
          const v = await p.c.go(`${A}/loop?t=${++tags}`);
          return { saw: v.looped ? "goes round" : `ends ${v.status}`, note: `${v.steps.length} requests${v.error ? `; ${v.error}` : ""}` };
        },
      },
      {
        name: "a page that goes on to its own address (a meta refresh)",
        run: async (p) => {
          const v = await p.c.go(`${A}/hoploop?t=${++tags}`);
          return { saw: v.looped ? "goes round" : `ends ${v.status}`, note: `${v.steps.length} requests${v.error ? `; ${v.error}` : ""}` };
        },
      },
    ],
  },
  {
    id: "framing",
    rule: "(No rule: the model shows every answer in any page's frame, and goes on from it. X-Frame-Options and frame-ancestors are not in it.)",
    where: "Browser.go (frame)",
    gate: "framed-elsewhere and its fix (frame-ancestors on the gate's pages); pages:unframed",
    probes: (
      [
        ["no header", []],
        ["X-Frame-Options: DENY", ["x-frame-options:DENY"]],
        ["frame-ancestors 'none'", ["content-security-policy:frame-ancestors 'none'"]],
        ["frame-ancestors https://a.example.com", ["content-security-policy:frame-ancestors https://a.example.com"]],
        ["frame-ancestors https://evil.example.org", ["content-security-policy:frame-ancestors https://evil.example.org"]],
      ] as [string, string[]][]
    ).flatMap(([name, h]) => [
      {
        name: `a page with ${name}, in a frame of another site: shown?`,
        run: async (p: P) => {
          const v = await p.c.go(via(A, { h }), { frame: `${E}/top` });
          return v.status == 200 && (v.shown === undefined || v.shown.includes("lab")) ? "shown" : "not shown";
        },
      },
      {
        name: `the hand-off's page with ${name}, in a frame of another site: does the frame go on, and is its cookie kept?`,
        run: async (p: P) => {
          const echo = at(A);
          await p.c.go(via(A, { hop: echo, h, c: ["fc=1; Path=/; Secure; SameSite=None"] }), { frame: `${E}/top` });
          return `${last(p, echo) ? "goes on" : "stays"}; ${await kept(p)}`;
        },
      },
    ]),
  },
  {
    id: "preflight",
    rule: "A script's request to another origin is sent as it is, whatever its content type. (No preflight in the model.) It follows a redirect, and not a hand-off's page.",
    where: "Browser.go (script)",
    gate: "doc.post, doc.post.gate-alone (the question `origin`)",
    probes: [
      ...(
        [
          ["application/json", {}, false],
          ["application/json, to a server that allows it (CORS)", { cors: "1" }, false],
          ["text/plain", {}, false],
          ["text/plain, no-cors", {}, true],
        ] as [string, Record<string, string>, boolean][]
      ).map(([name, q, noCors]) => ({
        name: `a script on x.example.net POSTs ${name} to a.example.com: the requests that come`,
        run: async (p: P) => {
          await p.c.go(via(A, { c: [N] }));
          const url = `${at(A)}${q.cors ? "&cors=1" : ""}`;
          await p.c.go(url, { script: `${X}/page`, method: "POST", body: "{}", headers: { "content-type": name.split(",")[0] }, noCors });
          return (
            p.lab.trail
              .filter((s) => s.url == url)
              .map((s) => `${s.method}(${s.cookies.join(" ") || "none"})`)
              .join(" ") || "none"
          );
        },
      })),
      {
        name: "a script's GET that is answered with a 302, and with the hand-off's page",
        run: async (p) => {
          const [one, two] = [at(A), at(A)];
          await p.c.go(via(A, { to: one }), { script: `${A}/page` });
          await p.c.go(via(A, { hop: two }), { script: `${A}/page` });
          return `${last(p, one) ? "follows" : "stays"} | ${last(p, two) ? "follows" : "stays"}`;
        },
      },
    ],
  },
];

export interface Probed {
  rule: string;
  probe: string;
  blocked: boolean;
  model: string;
  real: string;
  note: string;
  agree: boolean;
}
const sawOf = (s: Saw) => (typeof s == "string" ? { saw: s, note: "" } : s);

/** Every probe, in the model and in the real browser, each with a new browser and a new lab. */
export async function probeAll(model: Driver, real: Driver, only?: string): Promise<Probed[]> {
  const out: Probed[] = [];
  for (const rule of RULES)
    for (const probe of rule.probes) {
      if (only && !`${rule.id} ${probe.name}`.includes(only)) continue;
      const got: { saw: string; note: string }[] = [];
      for (const d of [model, real]) {
        const lab = new Lab();
        clockBack();
        try {
          got.push(sawOf(await probe.run({ c: await d.open(lab), lab, d })));
        } catch (e) {
          got.push({ saw: `failed: ${String(e).split("\n")[0]}`, note: "" });
        }
        await d.closeAll();
      }
      out.push({
        rule: rule.id,
        probe: probe.name,
        blocked: real.blocked,
        model: got[0].saw,
        real: got[1].saw,
        note: got[1].note,
        agree: got[0].saw == got[1].saw,
      });
    }
  return out;
}
