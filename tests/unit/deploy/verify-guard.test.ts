// The verify suite's rule (deploy/verify/safe.ts), where it is asked before a call: each call of Cloudflare's API
// (dedicated.ts, guarded) and each Worker that wrangler deploys. No account is asked.

import { expect, test } from "bun:test";
import { Cloudflare } from "../../../deploy/hosts/cloudflare/deployer/cloudflare-api";
import { DeployError } from "../../../deploy/deployer/http";
import { localOf } from "../../../deploy/verify/config";
import { cloudflareHeld, guarded, LATER } from "../../../deploy/verify/dedicated";
import { passes } from "../../../deploy/verify/run";
import { apiProblem, type Scope, workerProblem } from "../../../deploy/verify/safe";

const CF = { account: "a".repeat(32), shell: "verify-shell.example", content: "verify-pages.example" };

const ACC = `/accounts/${CF.account}`;
const [ZONE, OTHER_ZONE] = ["1".repeat(32), "2".repeat(32)];
const [DB, OTHER_DB] = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
const scope = (more: Partial<Scope> = {}): Scope => ({
  account: CF.account,
  team: "",
  shell: CF.shell,
  content: CF.content,
  zones: { [ZONE]: CF.shell },
  databases: { [DB]: "erga-verify-2", [OTHER_DB]: "erga" },
  access: { app1: "erga-verify-4", app2: "Intranet" },
  records: { rec: `*.c7.${CF.content}`, far: "example.com" },
  domains: {
    own: { hostname: `site.s7.${CF.shell}`, service: "erga-verify-deploys" },
    away: { hostname: "example.com", service: "erga-verify-deploys" },
    theirs: { hostname: `s1.${CF.shell}`, service: "erga" },
  },
  ...more,
});

test("each call of Cloudflare's API names only the suite's own, or it is not sent", () => {
  const ok = (method: string, path: string, body: unknown = {}, s = scope()) => expect(apiProblem(method, path, body, s)).toBeNull();
  const no = (method: string, path: string, body: unknown = {}, s = scope()) => {
    const why = apiProblem(method, path, body, s);
    expect(why).toContain("Nothing was sent");
    return why!;
  };
  // The lists of the account's names are read; none of them is changed.
  for (const path of [
    "/accounts",
    "/zones",
    "/user/tokens/verify",
    ACC,
    `${ACC}/tokens/verify`,
    `${ACC}/workers/scripts`,
    `${ACC}/workers/subdomain`,
    `${ACC}/workers/domains`,
    `${ACC}/d1/database`,
    `${ACC}/r2/buckets`,
  ])
    ok("GET", path);
  no("POST", "/user/tokens/verify");
  no("POST", `${ACC}/tokens/verify`);
  no("PUT", `${ACC}/workers/subdomain`, { subdomain: "mine" });
  no("DELETE", ACC);
  no("POST", "/zones", { name: "example.com" });
  no("GET", `/accounts/${"b".repeat(32)}/workers/scripts`);
  // A Worker: the suite's own only, for a read too (its settings name its secrets).
  ok("GET", `${ACC}/workers/scripts/erga-verify-2/settings`);
  ok("DELETE", `${ACC}/workers/scripts/erga-verify-2`);
  ok("PUT", `${ACC}/workers/scripts/erga-verify-2/schedules`, [{ cron: "* * * * *" }]);
  ok("POST", `${ACC}/workers/scripts/erga-verify-2/assets-upload-session`, { manifest: {} });
  ok("POST", `${ACC}/workers/assets/upload`);
  for (const method of ["GET", "PUT", "DELETE"])
    expect(no(method, `${ACC}/workers/scripts/erga/settings`)).toContain("the Worker erga is not the suite's");
  no("GET", `${ACC}/workers/scripts/erga-staging/secrets`);
  no("DELETE", `${ACC}/workers/scripts/erga-verify-2/../erga`);
  // A Worker's upload binds only the suite's own database, bucket and Workers.
  const upload = (...bindings: object[]) => ({ metadata: { bindings } });
  const fine = [
    { type: "d1", name: "DB", id: DB, database_id: DB },
    { type: "r2_bucket", name: "FILES", bucket_name: "erga-verify-2-files" },
    { type: "durable_object_namespace", name: "DOCUMENTS", class_name: "DocumentObject" },
    { type: "secret_text", name: "SESSION_SECRET", text: "x" },
    { type: "service", name: "ERGA", service: "erga-verify-2" },
  ];
  ok("PUT", `${ACC}/workers/scripts/erga-verify-2`, upload(...fine));
  expect(no("PUT", `${ACC}/workers/scripts/erga-verify-2`, upload(...fine, { type: "d1", name: "X", id: OTHER_DB }))).toContain(
    "a database that is not the suite's"
  );
  no("PUT", `${ACC}/workers/scripts/erga-verify-2`, upload({ type: "d1", name: "X", id: "33333333-3333-4333-8333-333333333333" }));
  expect(no("PUT", `${ACC}/workers/scripts/erga-verify-2`, upload({ type: "r2_bucket", name: "X", bucket_name: "erga-files" }))).toContain(
    "the bucket erga-files"
  );
  expect(no("PUT", `${ACC}/workers/scripts/erga-verify-2`, upload({ type: "service", name: "X", service: "erga" }))).toContain(
    "the Worker erga"
  );
  no(
    "PUT",
    `${ACC}/workers/scripts/erga-verify-2`,
    upload({ type: "durable_object_namespace", name: "X", class_name: "DocumentObject", script_name: "erga" })
  );
  expect(no("PUT", `${ACC}/workers/scripts/erga-verify-2`, upload({ type: "kv_namespace", name: "X", namespace_id: "abc" }))).toContain(
    "a binding of the kind kv_namespace"
  );
  no("PUT", `${ACC}/workers/scripts/erga-verify-2`, {});
  // A database and a bucket: by the suite's name. A database's ID counts by the name that the account gives it.
  ok("POST", `${ACC}/d1/database`, { name: "erga-verify-2" });
  no("POST", `${ACC}/d1/database`, { name: "erga" });
  ok("POST", `${ACC}/d1/database/${DB}/query`, { sql: "SELECT 1" });
  ok("DELETE", `${ACC}/d1/database/${DB}`);
  for (const method of ["GET", "POST", "DELETE"]) no(method, `${ACC}/d1/database/${OTHER_DB}/query`);
  no("DELETE", `${ACC}/d1/database/33333333-3333-4333-8333-333333333333`);
  ok("POST", `${ACC}/r2/buckets`, { name: "erga-verify-2-files" });
  ok("DELETE", `${ACC}/r2/buckets/erga-verify-2-files/objects/a%2Fb.png`);
  ok("DELETE", `${ACC}/workers/domains/own`);
  ok("DELETE", `/zones/${ZONE}/dns_records/rec`);
  no("POST", `${ACC}/r2/buckets`, { name: "erga-files" });
  for (const method of ["GET", "DELETE"]) no(method, `${ACC}/r2/buckets/erga-files/objects/a.png`);
  // A zone: a test zone only, and in it only a run's host.
  ok("GET", `/zones/${ZONE}/dns_records`);
  ok("GET", `/zones/${ZONE}/ssl/universal/settings`);
  ok("POST", `/zones/${ZONE}/dns_records`, { type: "AAAA", name: `*.c1.${CF.content}`, content: "100::" });
  ok("POST", `/zones/${ZONE}/workers/routes`, { pattern: `*.c1.${CF.content}/*`, script: "erga-verify-1" });
  ok("PUT", `${ACC}/workers/domains`, { hostname: `s1.${CF.shell}`, service: "erga-verify-1", zone_id: ZONE });
  for (const method of ["GET", "POST", "DELETE"])
    expect(no(method, `/zones/${OTHER_ZONE}/dns_records`, { name: `s1.${CF.shell}` })).toContain("not a test zone");
  expect(no("POST", `/zones/${ZONE}/dns_records`, { type: "A", name: `www.${CF.shell}` })).toContain("not a run's host");
  no("POST", `/zones/${ZONE}/dns_records`, { type: "A", name: "example.com" });
  no("POST", `/zones/${ZONE}/workers/routes`, { pattern: `*.c1.${CF.content}/*`, script: "erga" });
  no("POST", `/zones/${ZONE}/workers/routes`, { pattern: "example.com/*", script: "erga-verify-1" });
  no("DELETE", `/zones/${ZONE}`);
  no("PATCH", `/zones/${ZONE}/settings/ssl`, { value: "off" });
  no("GET", `/zones/${ZONE}/settings`);
  no("PUT", `${ACC}/workers/domains`, { hostname: "example.com", service: "erga-verify-1", zone_id: ZONE });
  no("PUT", `${ACC}/workers/domains`, { hostname: `s1.${CF.shell}`, service: "erga", zone_id: ZONE });
  no("PUT", `${ACC}/workers/domains`, { hostname: `s1.${CF.shell}`, service: "erga-verify-1", zone_id: OTHER_ZONE });
  // One Custom Domain: only a run's host on a Worker of the suite's is deleted, and none is read or changed.
  no("DELETE", `${ACC}/workers/domains/abc`);
  no("DELETE", `${ACC}/workers/domains/away`);
  no("DELETE", `${ACC}/workers/domains/theirs`);
  no("GET", `${ACC}/workers/domains/own`);
  no("DELETE", `/zones/${ZONE}/dns_records/far`);
  no("DELETE", `/zones/${ZONE}/dns_records/abc`);
  no("PATCH", `/zones/${ZONE}/dns_records/rec`, { content: "192.0.2.1" });
  // Access: none where the settings name no team. In the settings' team: the suite's own applications, at a run's
  // host only, and identity providers; the team's other applications, and the team itself, stay as they are.
  expect(no("GET", `${ACC}/access/apps`)).toContain("name no Zero Trust team");
  no("POST", `${ACC}/access/apps`, {});
  const team = scope({ team: "verify" });
  for (const path of ["organizations", "apps", "identity_providers"]) ok("GET", `${ACC}/access/${path}`, {}, team);
  const app = { name: "erga-verify-4", type: "self_hosted", domain: `s4.${CF.shell}`, self_hosted_domains: [`s4.${CF.shell}`] };
  ok("POST", `${ACC}/access/apps`, app, team);
  ok(
    "POST",
    `${ACC}/access/apps`,
    { ...app, name: "erga-verify-4-open", domain: `s4.${CF.shell}/mcp`, self_hosted_domains: [`s4.${CF.shell}/mcp`] },
    team
  );
  ok("POST", `${ACC}/access/apps`, {}, team);
  ok("POST", `${ACC}/access/identity_providers`, { name: "erga-verify-4", type: "oidc" }, team);
  ok("POST", `${ACC}/access/apps/app1/policies`, { name: "erga-verify-4" }, team);
  ok("DELETE", `${ACC}/access/apps/app1`, {}, team);
  no("POST", `${ACC}/access/apps`, { ...app, name: "Intranet" }, team);
  expect(no("POST", `${ACC}/access/apps`, { ...app, domain: "example.com" }, team)).toContain("not at a run's host");
  no("POST", `${ACC}/access/apps`, { ...app, self_hosted_domains: [`s4.${CF.shell}`, "example.com/admin"] }, team);
  no("POST", `${ACC}/access/apps`, { name: "erga-verify-4" }, team);
  no("POST", `${ACC}/access/identity_providers`, { name: "Okta" }, team);
  for (const method of ["GET", "PUT", "DELETE"]) no(method, `${ACC}/access/apps/app2`, {}, team);
  no("POST", `${ACC}/access/apps/app2/policies`, { name: "erga-verify-4" }, team);
  no("DELETE", `${ACC}/access/identity_providers/unknown`, {}, team);
  no("PUT", `${ACC}/access/organizations`, { name: "x" }, team);
  no("GET", `${ACC}/access/service_tokens`, {}, team);
  no("GET", `${ACC}/access/keys`, {}, team);
  // What the rule does not know, it refuses.
  no("GET", `${ACC}/workers/scripts-search`);
  no("GET", `${ACC}/secrets_store/stores`);
  no("POST", `${ACC}/tokens`, { name: "erga-verify" });
  no("GET", "/user/tokens");
  no("GET", `${ACC}/storage/kv/namespaces`);
});

test("the rule is asked before each call, and a refused call is not sent", async () => {
  const sent: { method: string; url: string; auth: string | null }[] = [];
  const inner = async (input: Request | string | URL, init: RequestInit = {}) => {
    const url = String(input);
    sent.push({ method: init.method ?? "GET", url, auth: new Headers(init.headers).get("authorization") });
    const name = url.endsWith(`/d1/database/${DB}`) ? "erga-verify-2" : url.endsWith(`/d1/database/${OTHER_DB}`) ? "erga" : null;
    return Response.json({ success: true, result: name ? { name } : [] });
  };
  let tokens = 0;
  const s = scope({ databases: {} });
  const send = guarded(s, () => `token-${++tokens}`, inner);
  const cf = new Cloudflare(LATER, send);
  // A call that the rule lets through goes out with the token of that moment.
  expect(await cf.call<unknown[]>("GET", `${ACC}/workers/scripts`, "list Workers")).toEqual([]);
  expect(sent).toEqual([{ method: "GET", url: `https://api.cloudflare.com/client/v4${ACC}/workers/scripts`, auth: "Bearer token-1" }]);
  // A database's ID: the account says its name first, and the call goes out only for the suite's own.
  expect(await cf.call<unknown[]>("POST", `${ACC}/d1/database/${DB}/query`, "query D1", { sql: "SELECT 1" })).toEqual([]);
  expect(sent.map((x) => `${x.method} ${x.url.split("/").slice(-2).join("/")}`)).toEqual([
    "GET workers/scripts",
    `GET database/${DB}`,
    `POST ${DB}/query`,
  ]);
  expect(s.databases).toEqual({ [DB]: "erga-verify-2" });
  sent.length = 0;
  await expect(cf.call("DELETE", `${ACC}/d1/database/${OTHER_DB}`, "delete D1")).rejects.toThrow(DeployError);
  expect(sent.map((x) => x.method)).toEqual(["GET"]);
  // A refused call throws, and nothing goes out: another Worker, a Worker's upload that binds another's database, another site.
  sent.length = 0;
  await expect(send(`https://api.cloudflare.com/client/v4${ACC}/workers/scripts/erga`, { method: "DELETE" })).rejects.toThrow(
    "the Worker erga is not the suite's"
  );
  const form = new FormData();
  form.set("metadata", JSON.stringify({ bindings: [{ type: "d1", name: "DB", id: OTHER_DB }] }));
  await expect(
    send(`https://api.cloudflare.com/client/v4${ACC}/workers/scripts/erga-verify-2`, { method: "PUT", body: form })
  ).rejects.toThrow("a database that is not the suite's");
  await expect(send("https://example.com/client/v4/accounts")).rejects.toThrow("only");
  expect(sent).toEqual([]);
  // A token of the call's own (an upload's) stays as it is.
  await send(`https://api.cloudflare.com/client/v4${ACC}/workers/assets/upload`, {
    method: "POST",
    headers: { Authorization: "Bearer upload-jwt" },
  });
  expect(sent.at(-1)?.auth).toBe("Bearer upload-jwt");
});

test("cloudflareHeld reads account state through the shared Cloudflare client (including 404 team and errors)", async () => {
  const local = localOf(JSON.stringify({ cloudflare: { ...CF, team: "verify" } }), []);
  const mk = (orgStatus: number, orgResult: unknown) =>
    new Cloudflare("t", async (input) => {
      const path = new URL(String(input)).pathname.replace(/^\/client\/v4/, "");
      if (path == "/accounts") return Response.json({ success: true, result: [{ id: CF.account }] });
      if (path == "/zones") return Response.json({ success: true, result: [] });
      if (path == `${ACC}/access/organizations`)
        return Response.json({ success: orgStatus == 200, result: orgResult, errors: [] }, { status: orgStatus });
      if (path == `${ACC}/r2/buckets`) return Response.json({ success: true, result: { buckets: [{ name: "erga-verify-2-files" }] } });
      if (path == `${ACC}/workers/scripts`) return Response.json({ success: true, result: [{ id: "erga-verify-2" }] });
      return Response.json({ success: true, result: [] });
    });
  const ok = await cloudflareHeld(local, mk(200, { auth_domain: "verify.cloudflareaccess.com" }));
  expect(ok.accounts).toEqual([CF.account]);
  expect(ok.team).toBe("verify");
  expect(ok.workers).toEqual(["erga-verify-2"]);
  expect(ok.buckets).toEqual(["erga-verify-2-files"]);
  // 404 on organizations means no Zero Trust team is configured (""); 403 means unreadable (null).
  expect((await cloudflareHeld(local, mk(404, null))).team).toBe("");
  expect((await cloudflareHeld(local, mk(403, null))).team).toBeNull();
});

test("wrangler deploys only a Worker of the suite's, at a run's hosts, bound to the suite's own", () => {
  const c = { shell: CF.shell, content: CF.content };
  const config = {
    name: "erga-verify-idp-2",
    main: "deploy/verify/idp.ts",
    compatibility_date: "2026-01-01",
    workers_dev: false,
    services: [{ binding: "ERGA", service: "erga-verify-2" }],
    vars: { SHELL: `s2.${CF.shell}` },
    routes: [
      { pattern: `s2.${CF.shell}`, custom_domain: true },
      { pattern: `accept.c2.${CF.content}`, custom_domain: true },
    ],
  };
  expect(workerProblem(config, c)).toBeNull();
  expect(
    workerProblem(
      { name: "erga-verify-stub-1", main: "x", durable_objects: { bindings: [{ name: "LOG", class_name: "Log" }] }, migrations: [] },
      c
    )
  ).toBeNull();
  expect(workerProblem({ ...config, name: "erga" }, c)).toContain("not a Worker of the verify suite");
  expect(workerProblem({ ...config, routes: [{ pattern: "example.com", custom_domain: true }] }, c)).toContain("not a run's host");
  expect(workerProblem({ ...config, routes: [{ pattern: `www.${CF.shell}`, custom_domain: true }] }, c)).toContain("not a run's host");
  // (A zone's route would take a host that the zone's records name: only a Custom Domain makes its own.)
  expect(workerProblem({ ...config, routes: [{ pattern: `s2.${CF.shell}/*`, zone_name: CF.shell }] }, c)).toContain("not a Custom Domain");
  expect(workerProblem({ ...config, services: [{ binding: "ERGA", service: "erga" }] }, c)).toContain("bind the Worker erga");
  expect(workerProblem({ ...config, durable_objects: { bindings: [{ name: "X", class_name: "Y", script_name: "erga" }] } }, c)).toContain(
    "another Worker's class"
  );
  for (const key of ["d1_databases", "r2_buckets", "kv_namespaces", "account_id", "env"])
    expect(workerProblem({ ...config, [key]: [] }, c)).toContain(`does not know the setting ${key}`);
});

test("a deploy tries again after a refusal of Cloudflare's that passes by itself", () => {
  // (As wrangler printed them, 2026-11-19.)
  expect(
    passes(
      "A request to the Cloudflare API (/accounts/a/workers/scripts/erga-verify-gate-3/subdomain) failed.\n\n  An unknown error has occurred. [code: 10013]"
    )
  ).toBe(true);
  expect(passes("This Worker does not exist on your account. [code: 10007]")).toBe(true);
  expect(passes("Authentication error [code: 10000]")).toBe(false);
  expect(passes("The suite's rule refused erga: it is not deployed.")).toBe(false);
});
