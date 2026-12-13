// The rule: no account's username can be the first part of a path that Erga answers, nor a name the code gives an
// author. shared/reserved-names.ts has the list; here the router and the code say what must be on it:
//
//   ROUTES    the first part of every row of the route lists (route-lists.ts), of every HttpApi endpoint, of the paths
//             the router matches by a constant, and of every path written in the router's own file, the gate's and
//             the dev server's. Equal, both ways: a new route adds its first part, a route that goes takes it off.
//   AUTHORS   every login or author's id that the code writes as a literal ({ login: "setup" }, user: "disk"), the
//             names "@" calls the agent by, and the server's own actor.
//
// A failure names the word, and where to write it.

import { expect, mock, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { grantLabelFor } from "../../bridge/core/auth.ts";
import { auditOf, DOMAIN_LLM_PATH, HTTP_APIS } from "../../contracts/http/index.ts";
import { HOME_ADDRESS } from "../../document/model/names.ts";
import { RESERVED } from "../../server/directory/model.ts";
import { DOMAIN_ERGA } from "../../server/identity/domain-pass.ts";
import { LIVE_FILES } from "../../server/sites/render.ts";
import { ASSET_PREFIX, SHARED_PREFIX } from "../../shared/assets.ts";
import { SYSTEM } from "../../shared/attribution.ts";
import { CLEAR_PATH, WORKER_PATH } from "../../shared/offline.ts";
import { ADDRESSES, AUTHORS, ERGAS, RESERVED_NAMES, reservedAs, ROUTES, WELL_KNOWN } from "../../shared/reserved-names.ts";
import { ROOT, routeLists } from "./route-lists.ts";

// worker/dev.ts reaches the Worker's platform, which only Vite loads (import.meta.glob): no test can import it.
mock.module("../../worker/platform", () => ({ isDev: () => false, platform: () => null, signInOfEnv: () => null }));

const LISTS = await routeLists();

const read = (file: string) => readFileSync(ROOT + file, "utf8");
const under = (dir: string) =>
  (readdirSync(ROOT + dir, { recursive: true }) as string[]).filter((f) => f.endsWith(".ts")).map((f) => `${dir}/${f}`);
const first = (path: string) => path.split("/")[1];

/** The files that match a path outside the lists: the router, the gate in front of it, and the dev server's own routes. */
const ROUTERS = ["server/app.ts", "worker/dev.ts", "worker/deploy-routes.ts", "dev/vite-plugin.ts", ...under("gate")];

/** Each first part the router answers, and one place that says so. */
function answered(): Map<string, string> {
  const at = new Map<string, string>();
  const add = (path: string, from: string) => {
    if (first(path) && !at.has(first(path))) at.set(first(path), from);
  };
  for (const [file, rows] of Object.entries(LISTS)) for (const row of rows) add(row.path, `${file}: ${row.method} ${row.path}`);
  for (const { api, prefix } of HTTP_APIS) for (const a of auditOf(api, prefix)) add(a.path, `contracts/http/: ${a.method} ${a.path}`);
  for (const [name, path] of Object.entries({
    WORKER_PATH,
    CLEAR_PATH,
    ASSET_PREFIX,
    SHARED_PREFIX,
    LIVE_FILES,
    HOME_ADDRESS,
    DOMAIN_ERGA,
    DOMAIN_LLM_PATH,
  }))
    add(path, name);
  // A path written in a router's file: "/logo.png", `/oauth/token`.
  for (const file of ROUTERS) for (const m of read(file).matchAll(/["`](\/[A-Za-z0-9_.-]+)/g)) add(m[1], `${file}: "${m[1]}"`);
  return at;
}

test("the first part of every path Erga answers is reserved, and ROUTES holds nothing else", () => {
  const at = answered();
  expect(at.size).toBeGreaterThan(25);
  // The known ones are found: a list's row, an HttpApi's endpoint, a constant, a path in the router's file and the gate's.
  for (const known of ["documents", "d", "erga-sw.js", "logo.png", "_edge"]) expect([...at.keys()]).toContain(known);
  const missing = [...at].filter(([part]) => !(ROUTES as readonly string[]).includes(part));
  expect(missing.map(([part, from]) => `"${part}" (${from}): add it to ROUTES in shared/reserved-names.ts`)).toEqual([]);
  expect(ROUTES.filter((part) => !at.has(part)).map((part) => `"${part}" is no route's first part now: take it off ROUTES`)).toEqual([]);
});

test("every name the code gives an author or an actor is reserved", () => {
  const names = new Map<string, string>([[SYSTEM, "shared/attribution.ts: SYSTEM"]]);
  const files = ["server", "agents", "bridge", "document", "worker", "shared", "client", "page-runtime", "gate"].flatMap(under);
  for (const file of files)
    for (const m of read(file).matchAll(/\b(?:login|user): "([a-z0-9][a-z0-9-]*)"/g)) names.set(m[1], `${file}: ${m[0]}`);
  // The names "@" calls the agent by, as the comments' rule reads them.
  const tags = /@\(\?:([a-z|]+)\)/.exec(read("server/operations/comments.ts"))?.[1].split("|") ?? [];
  expect(tags).toEqual(["agent", "erga"]);
  for (const tag of tags) names.set(tag, "server/operations/comments.ts: asksAgent");
  // The label the bridge's edits are under ("a shared agent (Erga Bridge · host)") when its person gives none.
  names.set(grantLabelFor("").split(" · ")[0], "bridge/core/auth.ts: grantLabelFor");
  for (const known of ["agent", "erga", "disk", "setup", "Erga Bridge", SYSTEM]) expect([...names.keys()]).toContain(known);
  const free = [...names].filter(([name]) => !reservedAs(name));
  expect(free.map(([name, from]) => `"${name}" (${from}): add it to AUTHORS in shared/reserved-names.ts`)).toEqual([]);
});

test("every word that no document's slug may be is reserved as a username too, and no word is on two lists", () => {
  // (The slugs' list names the routes that it keeps: server/directory/model.ts.)
  expect([...RESERVED].filter((word) => !RESERVED_NAMES.includes(word))).toEqual([]);
  const all = [...ROUTES, ...ADDRESSES, ...WELL_KNOWN, ...ERGAS, ...AUTHORS];
  expect(all.filter((word, i) => all.indexOf(word) != i)).toEqual([]);
});
