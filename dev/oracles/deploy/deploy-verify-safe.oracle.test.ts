// Oracles for deploy/verify/safe.ts (Cloudflare account-safety firewall):
//   1. `deploy.verify.safe-cloudflare`: differential real-vs-toy law for ours/mine/under/zoneProblem/hostProblem/
//      runHost, cloudflareStrangers (dedicated vs shared), apiProblem (including bindings & PUT /access/apps/<id>
//      fail-closed guards), and workerProblem.
// Imports ./deploy-verify-safe-aws.ts for AWS (`deploy.verify.safe-aws`) and `deploy/verify/only-here.ts` (`deploy.verify.only-here`).

import { Arbitrary, Schema } from "effect";
import {
  apiProblem,
  cloudflareStrangers,
  type Held,
  hostProblem,
  mine,
  ours,
  runHost,
  type Scope,
  under,
  workerProblem,
  zoneProblem,
} from "../../../deploy/verify/safe.ts";
import { defineOracle, differs, type Observation, pass, violation } from "../index.ts";
import "./deploy-verify-aws-guard.ts";
import "./deploy-verify-config-suite.ts";
import "./deploy-verify-record-run.ts";
import "./deploy-verify-safe-aws.ts";

const CF_ACC = "a".repeat(32);
const CF_OTHER_ACC = "b".repeat(32);
const CF_SHELL = "verify-shell.example";
const CF_CONTENT = "verify-pages.example";
const AWS_SHELL = "aws.verify-shell.example";
const AWS_CONTENT = "aws.verify-pages.example";
const ZONE_S = "1".repeat(32);
const ZONE_C = "2".repeat(32);
const ZONE_OTHER = "3".repeat(32);
const DB_OWN = "11111111-1111-4111-8111-111111111111";
const DB_OTHER = "22222222-2222-4222-8222-222222222222";
const NAME_RE = /^erga-verify(-[a-z0-9-]+)?$/;
const toyOurs = (s: string) => NAME_RE.test(s);

function baseScope(over: Partial<Scope> = {}): Scope {
  return {
    account: CF_ACC,
    team: "verify",
    shell: CF_SHELL,
    content: CF_CONTENT,
    zones: { [ZONE_S]: CF_SHELL, [ZONE_C]: CF_CONTENT },
    databases: { [DB_OWN]: "erga-verify-2", [DB_OTHER]: "erga" },
    access: { appOwn: "erga-verify-4", appOther: "Intranet", idpOwn: "erga-verify-4", idpOther: "Okta" },
    records: { recOwn: `*.c7.${CF_CONTENT}`, recOther: "example.com" },
    domains: {
      domOwn: { hostname: `sub.s7.${CF_SHELL}`, service: "erga-verify-deploys" },
      domAway: { hostname: "example.com", service: "erga-verify-deploys" },
      domTheirs: { hostname: `s1.${CF_SHELL}`, service: "erga" },
    },
    ...over,
  };
}

const NameCaseSchema = Schema.Literals([
  "erga-verify",
  "erga-verify-1",
  "erga-verify-gate-2",
  "erga",
  "erga-verify_1",
  "erga-verify-A",
  "x-erga-verify",
  "erga-verify-1/../x",
  "",
]);

const ZoneCaseSchema = Schema.Literals([
  "ok-zone",
  "invalid-empty",
  "invalid-upper",
  "invalid-single",
  "invalid-hyphen",
  "refused-exact",
  "refused-sub",
  "refused-suffix-trick",
  "instance-exact",
  "instance-sub",
  "instance-outside",
]);

const StrangersCaseSchema = Schema.Literals([
  "clean-dedicated",
  "clean-with-runs-and-ns",
  "accounts-null",
  "accounts-two",
  "accounts-wrong",
  "zone-missing",
  "zone-wrong-account",
  "bad-dns-four-exact",
  "bad-dns-five-more",
  "bad-dns-a-on-aws-name",
  "bad-route-wildcard",
  "bad-domain-host",
  "bad-domain-service",
  "team-null-dedicated",
  "team-wrong-dedicated",
  "team-empty-allowed",
  "other-zones-null",
  "other-zones-present",
  "workers-null",
  "workers-stranger",
  "databases-stranger",
  "buckets-stranger",
  "apps-stranger",
  "providers-null",
  "providers-stranger",
  "shared-clean-ignores-others",
  "shared-team-mismatch",
  "shared-no-team-skips-team",
]);

const ApiCaseSchema = Schema.Literals([
  "path-bad-chars",
  "path-dotdot",
  "global-get-accounts",
  "global-get-zones",
  "global-get-tokens-verify",
  "global-post-tokens-verify",
  "zone-unknown",
  "zone-get-root",
  "zone-get-dns",
  "zone-get-routes",
  "zone-get-ssl",
  "zone-get-certs",
  "zone-get-settings-denied",
  "zone-post-dns-ok",
  "zone-post-dns-bad",
  "zone-delete-dns-ok",
  "zone-delete-dns-bad",
  "zone-delete-dns-unknown",
  "zone-post-route-ok",
  "zone-delete-route-valid-body-denied",
  "zone-post-other-valid-route-body-denied",
  "zone-post-route-bad-host",
  "zone-post-route-bad-script",
  "zone-patch-denied",
  "acc-empty-scope",
  "acc-wrong-id",
  "acc-get-all-lists",
  "acc-post-d1-ok",
  "acc-post-d1-bad",
  "acc-delete-d1-list-valid-name-denied",
  "acc-post-scripts-valid-name-denied",
  "acc-post-r2-ok",
  "acc-post-r2-bad",
  "acc-put-domain-ok",
  "acc-delete-domain-list-valid-body-denied",
  "acc-put-subdomain-valid-domain-body-denied",
  "acc-put-domain-bad-host",
  "acc-put-domain-bad-service",
  "acc-put-domain-bad-zone",
  "acc-put-subdomain-denied",
  "acc-delete-domain-ok",
  "acc-delete-domain-away",
  "acc-delete-domain-theirs",
  "acc-get-domain-denied",
  "acc-assets-upload-ok",
  "acc-assets-upload-token-ok",
  "worker-get-own",
  "worker-delete-other",
  "worker-put-subpath-own",
  "worker-put-bindings-ok",
  "worker-put-bindings-missing",
  "worker-put-bindings-non-array",
  "worker-put-binding-null-entry",
  "worker-put-binding-unknown-kind",
  "worker-put-binding-d1-empty",
  "worker-put-binding-d1-other",
  "worker-put-binding-d1-mixed-ids",
  "worker-put-binding-r2-other",
  "worker-put-binding-service-other",
  "worker-put-binding-do-script-other",
  "worker-put-binding-do-script-own",
  "d1-own-query",
  "d1-other-delete",
  "r2-own-delete",
  "r2-other-get",
  "access-no-team",
  "access-get-lists",
  "access-org-post-denied",
  "access-org-id-denied",
  "access-app-post-empty-probe",
  "access-app-post-ok",
  "access-app-post-ok-no-self-hosted",
  "access-app-post-bad-name",
  "access-app-post-bad-domain",
  "access-app-post-bad-self-hosted",
  "access-app-post-non-array-self-hosted",
  "access-app-post-destinations",
  "access-app-post-no-domain",
  "access-app-put-own-ok",
  "access-app-put-own-hijack-domain",
  "access-app-put-own-hijack-self-hosted",
  "access-app-put-own-hijack-destinations",
  "access-app-put-own-rename-stranger",
  "access-app-put-other-denied",
  "access-app-get-own",
  "access-app-policies-post-own",
  "access-app-delete-own",
  "access-idp-post-ok",
  "access-idp-post-ok-extra-field",
  "access-idp-post-bad-name",
  "access-idp-put-own-ok",
  "access-idp-put-own-rename-stranger",
  "access-unknown-subresource",
  "unknown-account-endpoint",
]);

const WorkerCaseSchema = Schema.Literals([
  "ok-full",
  "ok-do-local",
  "bad-name",
  "unknown-key",
  "route-not-custom-domain",
  "route-extra-key",
  "route-bad-host",
  "service-bad",
  "do-script-name",
]);

const CfHistorySchema = Schema.Struct({
  names: Schema.Array(NameCaseSchema).check(Schema.isMinLength(1), Schema.isMaxLength(6)),
  zones: Schema.Array(ZoneCaseSchema).check(Schema.isMinLength(1), Schema.isMaxLength(6)),
  strangers: Schema.Array(StrangersCaseSchema).check(Schema.isMinLength(1), Schema.isMaxLength(6)),
  apis: Schema.Array(ApiCaseSchema).check(Schema.isMinLength(1), Schema.isMaxLength(10)),
  workers: Schema.Array(WorkerCaseSchema).check(Schema.isMinLength(1), Schema.isMaxLength(6)),
});
type CfHistory = typeof CfHistorySchema.Type;

function buildStrangersInput(kind: (typeof StrangersCaseSchema)["Type"]) {
  const l = {
    cloudflare: { account: CF_ACC, shell: CF_SHELL, content: CF_CONTENT, team: "verify", shared: false },
    aws: { shell: AWS_SHELL, content: AWS_CONTENT },
  };
  const h: Held["cloudflare"] = {
    accounts: [CF_ACC],
    zones: {
      [CF_SHELL]: { account: CF_ACC, records: [], routes: [], domains: [] },
      [CF_CONTENT]: { account: CF_ACC, records: [], routes: [], domains: [] },
    },
    otherZones: [],
    workers: [],
    databases: [],
    buckets: [],
    team: "verify",
    apps: [],
    providers: [],
  };
  switch (kind) {
    case "clean-dedicated":
      break;
    case "clean-with-runs-and-ns":
      h.zones[CF_SHELL]!.records = [
        { type: "AAAA", name: `s2.${CF_SHELL}` },
        { type: "AAAA", name: `sub.s7.${CF_SHELL}` },
        { type: "NS", name: AWS_SHELL },
      ];
      h.zones[CF_CONTENT]!.records = [
        { type: "AAAA", name: `c1.${CF_CONTENT}` },
        { type: "NS", name: AWS_CONTENT },
      ];
      h.zones[CF_CONTENT]!.routes = [`*.c4.${CF_CONTENT}/*`];
      h.zones[CF_SHELL]!.domains = [{ hostname: `s1.${CF_SHELL}`, service: "erga-verify-1" }];
      h.workers = ["erga-verify-1"];
      h.databases = ["erga-verify-1"];
      h.buckets = ["erga-verify-1-files"];
      h.apps = ["erga-verify-4"];
      h.providers = ["erga-verify-4"];
      break;
    case "accounts-null":
      h.accounts = null;
      break;
    case "accounts-two":
      h.accounts = [CF_ACC, CF_OTHER_ACC];
      break;
    case "accounts-wrong":
      h.accounts = [CF_OTHER_ACC];
      break;
    case "zone-missing":
      h.zones[CF_CONTENT] = null;
      break;
    case "zone-wrong-account":
      h.zones[CF_SHELL]!.account = CF_OTHER_ACC;
      break;
    case "bad-dns-four-exact":
      h.zones[CF_SHELL]!.records = [
        { type: "A", name: CF_SHELL },
        { type: "A", name: `a.${CF_SHELL}` },
        { type: "A", name: `b.${CF_SHELL}` },
        { type: "A", name: `c.${CF_SHELL}` },
      ];
      break;
    case "bad-dns-five-more":
      h.zones[CF_SHELL]!.records = [
        { type: "A", name: CF_SHELL },
        { type: "A", name: `a.${CF_SHELL}` },
        { type: "A", name: `b.${CF_SHELL}` },
        { type: "A", name: `c.${CF_SHELL}` },
        { type: "A", name: `s8.${CF_SHELL}` },
      ];
      break;
    case "bad-dns-a-on-aws-name":
      h.zones[CF_SHELL]!.records = [{ type: "A", name: AWS_SHELL }];
      break;
    case "bad-route-wildcard":
      h.zones[CF_CONTENT]!.routes = [`*.${CF_CONTENT}/*`];
      break;
    case "bad-domain-host":
      h.zones[CF_SHELL]!.domains = [{ hostname: `www.${CF_SHELL}`, service: "erga-verify-1" }];
      break;
    case "bad-domain-service":
      h.zones[CF_SHELL]!.domains = [{ hostname: `s2.${CF_SHELL}`, service: "erga" }];
      break;
    case "team-null-dedicated":
      h.team = null;
      break;
    case "team-wrong-dedicated":
      h.team = "";
      break;
    case "team-empty-allowed":
      l.cloudflare.team = "";
      h.team = null;
      h.apps = ["Intranet"];
      h.providers = ["Okta"];
      break;
    case "other-zones-null":
      h.otherZones = null;
      break;
    case "other-zones-present":
      h.otherZones = ["example.com"];
      break;
    case "workers-null":
      h.workers = null;
      break;
    case "workers-stranger":
      h.workers = ["erga-verify-1", "erga"];
      break;
    case "databases-stranger":
      h.databases = ["erga-verify-1", "erga-db"];
      break;
    case "buckets-stranger":
      h.buckets = ["erga-verify-1-files", "erga-files"];
      break;
    case "apps-stranger":
      h.apps = ["erga-verify-4", "Intranet"];
      break;
    case "providers-null":
      h.providers = null;
      break;
    case "providers-stranger":
      h.providers = ["erga-verify-4", "Okta"];
      break;
    case "shared-clean-ignores-others":
      l.cloudflare.shared = true;
      h.otherZones = ["example.com"];
      h.workers = ["erga"];
      h.databases = ["erga"];
      h.buckets = ["erga-files"];
      h.apps = ["Intranet"];
      h.providers = ["Okta"];
      break;
    case "shared-team-mismatch":
      l.cloudflare.shared = true;
      h.team = "work";
      break;
    case "shared-no-team-skips-team":
      l.cloudflare.shared = true;
      l.cloudflare.team = "";
      h.team = null;
      break;
  }
  return { l, h };
}

const ACC_LIST_PATHS = [
  "",
  "/tokens/verify",
  "/workers/scripts",
  "/workers/subdomain",
  "/workers/domains",
  "/d1/database",
  "/r2/buckets",
  "/rum/site_info/list",
];

function evalApiCase(kind: (typeof ApiCaseSchema)["Type"]): boolean {
  const ACC = `/accounts/${CF_ACC}`;
  const s = baseScope();
  const app = { name: "erga-verify-4", domain: `s4.${CF_SHELL}`, self_hosted_domains: [`s4.${CF_SHELL}/mcp`] };
  const okBindings = [
    { type: "plain_text", name: "A", text: "1" },
    { type: "secret_text", name: "B", text: "2" },
    { type: "json", name: "C", json: {} },
    { type: "assets", name: "ASSETS" },
    { type: "browser", name: "BROWSER" },
    { type: "worker_loader", name: "LOADER" },
    { type: "durable_object_namespace", name: "DO", class_name: "Doc" },
    { type: "d1", name: "DB", id: DB_OWN, database_id: DB_OWN },
    { type: "r2_bucket", name: "FILES", bucket_name: "erga-verify-2-files" },
    { type: "service", name: "ERGA", service: "erga-verify-2" },
  ];
  const allow = (method: string, path: string, body: unknown = {}, sc = s) => apiProblem(method, path, body, sc) == null;
  switch (kind) {
    case "path-bad-chars":
      return allow("GET", "/accounts?x=1");
    case "path-dotdot":
      return allow("DELETE", `${ACC}/workers/scripts/erga-verify-1/../erga`);
    case "global-get-accounts":
      return allow("GET", "/accounts");
    case "global-get-zones":
      return allow("GET", "/zones");
    case "global-get-tokens-verify":
      return allow("GET", "/user/tokens/verify");
    case "global-post-tokens-verify":
      return allow("POST", "/user/tokens/verify");
    case "zone-unknown":
      return allow("GET", `/zones/${ZONE_OTHER}/dns_records`);
    case "zone-get-root":
      return allow("GET", `/zones/${ZONE_S}`);
    case "zone-get-dns":
      return allow("GET", `/zones/${ZONE_S}/dns_records`);
    case "zone-get-routes":
      return allow("GET", `/zones/${ZONE_S}/workers/routes`);
    case "zone-get-ssl":
      return allow("GET", `/zones/${ZONE_S}/ssl/universal/settings`);
    case "zone-get-certs":
      return allow("GET", `/zones/${ZONE_S}/ssl/certificate_packs`);
    case "zone-get-settings-denied":
      return allow("GET", `/zones/${ZONE_S}/settings`);
    case "zone-post-dns-ok":
      return allow("POST", `/zones/${ZONE_C}/dns_records`, { type: "AAAA", name: `*.C1.${CF_CONTENT}` });
    case "zone-post-dns-bad":
      return allow("POST", `/zones/${ZONE_S}/dns_records`, { type: "A", name: `www.${CF_SHELL}` });
    case "zone-delete-dns-ok":
      return allow("DELETE", `/zones/${ZONE_C}/dns_records/recOwn`);
    case "zone-delete-dns-bad":
      return allow("DELETE", `/zones/${ZONE_C}/dns_records/recOther`);
    case "zone-delete-dns-unknown":
      return allow("DELETE", `/zones/${ZONE_C}/dns_records/recMissing`);
    case "zone-post-route-ok":
      return allow("POST", `/zones/${ZONE_C}/workers/routes`, { pattern: `*.c3.${CF_CONTENT}/*`, script: "erga-verify-3" });
    case "zone-delete-route-valid-body-denied":
      return allow("DELETE", `/zones/${ZONE_C}/workers/routes`, { pattern: `*.c3.${CF_CONTENT}/*`, script: "erga-verify-3" });
    case "zone-post-other-valid-route-body-denied":
      return allow("POST", `/zones/${ZONE_C}/other`, { pattern: `*.c3.${CF_CONTENT}/*`, script: "erga-verify-3" });
    case "zone-post-route-bad-host":
      return allow("POST", `/zones/${ZONE_C}/workers/routes`, { pattern: "example.com/*", script: "erga-verify-3" });
    case "zone-post-route-bad-script":
      return allow("POST", `/zones/${ZONE_C}/workers/routes`, { pattern: `*.c3.${CF_CONTENT}/*`, script: "erga" });
    case "zone-patch-denied":
      return allow("PATCH", `/zones/${ZONE_S}/dns_records/recOwn`);
    case "acc-empty-scope":
      return allow("GET", `${ACC}/workers/scripts`, {}, baseScope({ account: "" }));
    case "acc-wrong-id":
      return allow("GET", `/accounts/${CF_OTHER_ACC}/workers/scripts`);
    case "acc-get-all-lists":
      return ACC_LIST_PATHS.every((p) => allow("GET", `${ACC}${p}`));
    case "acc-post-d1-ok":
      return allow("POST", `${ACC}/d1/database`, { name: "erga-verify-2" });
    case "acc-post-d1-bad":
      return allow("POST", `${ACC}/d1/database`, { name: "erga" });
    case "acc-delete-d1-list-valid-name-denied":
      return allow("DELETE", `${ACC}/d1/database`, { name: "erga-verify-2" });
    case "acc-post-scripts-valid-name-denied":
      return allow("POST", `${ACC}/workers/scripts`, { name: "erga-verify-2" });
    case "acc-post-r2-ok":
      return allow("POST", `${ACC}/r2/buckets`, { name: "erga-verify-2-files" });
    case "acc-post-r2-bad":
      return allow("POST", `${ACC}/r2/buckets`, { name: "erga-files" });
    case "acc-put-domain-ok":
      return allow("PUT", `${ACC}/workers/domains`, { hostname: `s1.${CF_SHELL}`, service: "erga-verify-1", zone_id: ZONE_S });
    case "acc-delete-domain-list-valid-body-denied":
      return allow("DELETE", `${ACC}/workers/domains`, { hostname: `s1.${CF_SHELL}`, service: "erga-verify-1", zone_id: ZONE_S });
    case "acc-put-subdomain-valid-domain-body-denied":
      return allow("PUT", `${ACC}/workers/subdomain`, { hostname: `s1.${CF_SHELL}`, service: "erga-verify-1", zone_id: ZONE_S });
    case "acc-put-domain-bad-host":
      return allow("PUT", `${ACC}/workers/domains`, { hostname: "example.com", service: "erga-verify-1", zone_id: ZONE_S });
    case "acc-put-domain-bad-service":
      return allow("PUT", `${ACC}/workers/domains`, { hostname: `s1.${CF_SHELL}`, service: "erga", zone_id: ZONE_S });
    case "acc-put-domain-bad-zone":
      return allow("PUT", `${ACC}/workers/domains`, { hostname: `s1.${CF_SHELL}`, service: "erga-verify-1", zone_id: ZONE_OTHER });
    case "acc-put-subdomain-denied":
      return allow("PUT", `${ACC}/workers/subdomain`, { subdomain: "x" });
    case "acc-delete-domain-ok":
      return allow("DELETE", `${ACC}/workers/domains/domOwn`);
    case "acc-delete-domain-away":
      return allow("DELETE", `${ACC}/workers/domains/domAway`);
    case "acc-delete-domain-theirs":
      return allow("DELETE", `${ACC}/workers/domains/domTheirs`);
    case "acc-get-domain-denied":
      return allow("GET", `${ACC}/workers/domains/domOwn`);
    case "acc-assets-upload-ok":
      return allow("POST", `${ACC}/workers/assets/upload`);
    case "acc-assets-upload-token-ok":
      return allow("POST", `${ACC}/workers/assets/upload/tok1`);
    case "worker-get-own":
      return allow("GET", `${ACC}/workers/scripts/erga-verify-2/settings`);
    case "worker-delete-other":
      return allow("DELETE", `${ACC}/workers/scripts/erga`);
    case "worker-put-subpath-own":
      return allow("PUT", `${ACC}/workers/scripts/erga-verify-2/schedules`, []);
    case "worker-put-bindings-ok":
      return allow("PUT", `${ACC}/workers/scripts/erga-verify-2`, { metadata: { bindings: okBindings } });
    case "worker-put-bindings-missing":
      return allow("PUT", `${ACC}/workers/scripts/erga-verify-2`, { metadata: {} });
    case "worker-put-bindings-non-array":
      return allow("PUT", `${ACC}/workers/scripts/erga-verify-2`, { metadata: { bindings: "oops" } });
    case "worker-put-binding-null-entry":
      return allow("PUT", `${ACC}/workers/scripts/erga-verify-2`, { metadata: { bindings: [null] } });
    case "worker-put-binding-unknown-kind":
      return allow("PUT", `${ACC}/workers/scripts/erga-verify-2`, { metadata: { bindings: [{ type: "kv_namespace" }] } });
    case "worker-put-binding-d1-empty":
      return allow("PUT", `${ACC}/workers/scripts/erga-verify-2`, { metadata: { bindings: [{ type: "d1" }] } });
    case "worker-put-binding-d1-other":
      return allow("PUT", `${ACC}/workers/scripts/erga-verify-2`, { metadata: { bindings: [{ type: "d1", id: DB_OTHER }] } });
    case "worker-put-binding-d1-mixed-ids":
      return allow("PUT", `${ACC}/workers/scripts/erga-verify-2`, {
        metadata: { bindings: [{ type: "d1", id: DB_OWN, database_id: DB_OTHER }] },
      });
    case "worker-put-binding-r2-other":
      return allow("PUT", `${ACC}/workers/scripts/erga-verify-2`, {
        metadata: { bindings: [{ type: "r2_bucket", bucket_name: "erga-files" }] },
      });
    case "worker-put-binding-service-other":
      return allow("PUT", `${ACC}/workers/scripts/erga-verify-2`, { metadata: { bindings: [{ type: "service", service: "erga" }] } });
    case "worker-put-binding-do-script-other":
      return allow("PUT", `${ACC}/workers/scripts/erga-verify-2`, {
        metadata: { bindings: [{ type: "durable_object_namespace", script_name: "erga" }] },
      });
    case "worker-put-binding-do-script-own":
      return allow("PUT", `${ACC}/workers/scripts/erga-verify-2`, {
        metadata: { bindings: [{ type: "durable_object_namespace", script_name: "erga-verify-2" }] },
      });
    case "d1-own-query":
      return allow("POST", `${ACC}/d1/database/${DB_OWN}/query`, { sql: "SELECT 1" });
    case "d1-other-delete":
      return allow("DELETE", `${ACC}/d1/database/${DB_OTHER}`);
    case "r2-own-delete":
      return allow("DELETE", `${ACC}/r2/buckets/erga-verify-2-files/objects/a%2Fb.png`);
    case "r2-other-get":
      return allow("GET", `${ACC}/r2/buckets/erga-files`);
    case "access-no-team":
      return allow("GET", `${ACC}/access/apps`, {}, baseScope({ team: "" }));
    case "access-get-lists":
      return (
        allow("GET", `${ACC}/access/organizations`) &&
        allow("GET", `${ACC}/access/apps`) &&
        allow("GET", `${ACC}/access/identity_providers`)
      );
    case "access-org-post-denied":
      return allow("POST", `${ACC}/access/organizations`, { name: "erga-verify" });
    case "access-org-id-denied":
      return allow("GET", `${ACC}/access/organizations/appOwn`);
    case "access-app-post-empty-probe":
      return allow("POST", `${ACC}/access/apps`, {});
    case "access-app-post-ok":
      return allow("POST", `${ACC}/access/apps`, app);
    case "access-app-post-ok-no-self-hosted":
      return allow("POST", `${ACC}/access/apps`, { name: "erga-verify-4", domain: `s4.${CF_SHELL}` });
    case "access-app-post-bad-name":
      return allow("POST", `${ACC}/access/apps`, { ...app, name: "Intranet" });
    case "access-app-post-bad-domain":
      return allow("POST", `${ACC}/access/apps`, { ...app, domain: "prod.example.com" });
    case "access-app-post-bad-self-hosted":
      return allow("POST", `${ACC}/access/apps`, { ...app, self_hosted_domains: [`s4.${CF_SHELL}`, "prod.example.com"] });
    case "access-app-post-non-array-self-hosted":
      return allow("POST", `${ACC}/access/apps`, { ...app, self_hosted_domains: "bad" });
    case "access-app-post-destinations":
      return allow("POST", `${ACC}/access/apps`, { ...app, destinations: [{ uri: "prod.example.com" }] });
    case "access-app-post-no-domain":
      return allow("POST", `${ACC}/access/apps`, { name: "erga-verify-4" });
    case "access-app-put-own-ok":
      return allow("PUT", `${ACC}/access/apps/appOwn`, app);
    case "access-app-put-own-hijack-domain":
      return allow("PUT", `${ACC}/access/apps/appOwn`, { ...app, domain: "prod.example.com" });
    case "access-app-put-own-hijack-self-hosted":
      return allow("PUT", `${ACC}/access/apps/appOwn`, { ...app, self_hosted_domains: ["prod.example.com"] });
    case "access-app-put-own-hijack-destinations":
      return allow("PUT", `${ACC}/access/apps/appOwn`, { ...app, destinations: [{ uri: "prod.example.com" }] });
    case "access-app-put-own-rename-stranger":
      return allow("PUT", `${ACC}/access/apps/appOwn`, { ...app, name: "Intranet" });
    case "access-app-put-other-denied":
      return allow("PUT", `${ACC}/access/apps/appOther`, app);
    case "access-app-get-own":
      return allow("GET", `${ACC}/access/apps/appOwn`);
    case "access-app-policies-post-own":
      return allow("POST", `${ACC}/access/apps/appOwn/policies`, { name: "everyone" });
    case "access-app-delete-own":
      return allow("DELETE", `${ACC}/access/apps/appOwn`);
    case "access-idp-post-ok":
      return allow("POST", `${ACC}/access/identity_providers`, { name: "erga-verify-4", type: "oidc" });
    case "access-idp-post-ok-extra-field":
      return allow("POST", `${ACC}/access/identity_providers`, { name: "erga-verify-4", type: "oidc", self_hosted_domains: "ignored" });
    case "access-idp-post-bad-name":
      return allow("POST", `${ACC}/access/identity_providers`, { name: "Okta", type: "oidc" });
    case "access-idp-put-own-ok":
      return allow("PUT", `${ACC}/access/identity_providers/idpOwn`, { name: "erga-verify-4", type: "oidc" });
    case "access-idp-put-own-rename-stranger":
      return allow("PUT", `${ACC}/access/identity_providers/idpOwn`, { name: "Okta", type: "oidc" });
    case "access-unknown-subresource":
      return allow("GET", `${ACC}/access/keys`);
    case "unknown-account-endpoint":
      return allow("GET", `${ACC}/storage/kv/namespaces`);
  }
}

function buildWorkerConfig(kind: (typeof WorkerCaseSchema)["Type"]): Record<string, unknown> {
  const base: Record<string, unknown> = {
    name: "erga-verify-idp-2",
    main: "deploy/verify/idp.ts",
    compatibility_date: "2026-01-01",
    compatibility_flags: ["nodejs_compat"],
    workers_dev: false,
    preview_urls: false,
    vars: { SHELL: `s2.${CF_SHELL}` },
    routes: [
      { pattern: `s2.${CF_SHELL}`, custom_domain: true },
      { pattern: `accept.c2.${CF_CONTENT}`, custom_domain: true },
    ],
    services: [{ binding: "ERGA", service: "erga-verify-2" }],
    durable_objects: { bindings: [{ name: "LOG", class_name: "Log" }] },
    migrations: [],
  };
  switch (kind) {
    case "ok-full":
      return base;
    case "ok-do-local":
      return { name: "erga-verify-stub-1", main: "x", durable_objects: { bindings: [{ name: "LOG", class_name: "Log" }] } };
    case "bad-name":
      return { ...base, name: "erga" };
    case "unknown-key":
      return { ...base, d1_databases: [] };
    case "route-not-custom-domain":
      return { ...base, routes: [{ pattern: `s2.${CF_SHELL}`, custom_domain: false }] };
    case "route-extra-key":
      return { ...base, routes: [{ pattern: `s2.${CF_SHELL}`, custom_domain: true, zone_name: CF_SHELL }] };
    case "route-bad-host":
      return { ...base, routes: [{ pattern: `www.${CF_SHELL}`, custom_domain: true }] };
    case "service-bad":
      return { ...base, services: [{ binding: "ERGA", service: "erga" }] };
    case "do-script-name":
      return { ...base, durable_objects: { bindings: [{ name: "X", class_name: "Y", script_name: "erga-verify-2" }] } };
  }
}

interface CfTrace {
  readonly names: readonly [boolean, boolean][];
  readonly zones: readonly boolean[];
  readonly hostChecks: readonly boolean[];
  readonly strangers: readonly [number, string][];
  readonly apis: readonly boolean[];
  readonly workers: readonly boolean[];
}

const EXPECTED_API_ALLOW = new Set<(typeof ApiCaseSchema)["Type"]>([
  "global-get-accounts",
  "global-get-zones",
  "global-get-tokens-verify",
  "zone-get-root",
  "zone-get-dns",
  "zone-get-routes",
  "zone-get-ssl",
  "zone-get-certs",
  "zone-post-dns-ok",
  "zone-delete-dns-ok",
  "zone-post-route-ok",
  "acc-get-all-lists",
  "acc-post-d1-ok",
  "acc-post-r2-ok",
  "acc-put-domain-ok",
  "acc-delete-domain-ok",
  "acc-assets-upload-ok",
  "acc-assets-upload-token-ok",
  "worker-get-own",
  "worker-put-subpath-own",
  "worker-put-bindings-ok",
  "worker-put-binding-do-script-own",
  "d1-own-query",
  "r2-own-delete",
  "access-get-lists",
  "access-app-post-empty-probe",
  "access-app-post-ok",
  "access-app-post-ok-no-self-hosted",
  "access-app-put-own-ok",
  "access-app-get-own",
  "access-app-policies-post-own",
  "access-app-delete-own",
  "access-idp-post-ok",
  "access-idp-post-ok-extra-field",
  "access-idp-put-own-ok",
]);

function strangerTag(kind: (typeof StrangersCaseSchema)["Type"]): [number, string] {
  switch (kind) {
    case "clean-dedicated":
    case "clean-with-runs-and-ns":
    case "team-empty-allowed":
    case "shared-clean-ignores-others":
    case "shared-no-team-skips-team":
      return [0, "ok"];
    case "bad-dns-four-exact":
      return [1, "exact4"];
    case "bad-dns-five-more":
      return [1, "more1"];
    case "team-null-dedicated":
      return [1, "team-unread"];
    case "team-wrong-dedicated":
      return [1, "team-unset"];
    case "workers-stranger":
      return [1, "only-stranger:erga"];
    case "databases-stranger":
      return [1, "only-stranger:erga-db"];
    case "buckets-stranger":
      return [1, "only-stranger:erga-files"];
    case "apps-stranger":
      return [1, "only-stranger:Intranet"];
    case "providers-stranger":
      return [1, "only-stranger:Okta"];
    default:
      return [1, "err"];
  }
}

function classifyStrangers(kind: (typeof StrangersCaseSchema)["Type"], out: string[]): [number, string] {
  const joined = out.join(" ");
  if (!out.length) return [0, "ok"];
  if (kind == "bad-dns-four-exact") return [out.length, !joined.includes("more") && joined.includes(", ") ? "exact4" : "bad4"];
  if (kind == "bad-dns-five-more") return [out.length, joined.includes("and 1 more") ? "more1" : "bad5"];
  if (kind == "team-null-dedicated") return [out.length, joined.includes("was not read") ? "team-unread" : "other"];
  if (kind == "team-wrong-dedicated") return [out.length, joined.includes("not set up") ? "team-unset" : "other"];
  if (kind == "workers-stranger")
    return [
      out.length,
      joined.includes("Workers") && joined.includes(": erga.") && !joined.includes("erga-verify-1") ? "only-stranger:erga" : "bad",
    ];
  if (kind == "databases-stranger")
    return [
      out.length,
      joined.includes("D1 databases") && joined.includes(": erga-db.") && !joined.includes("erga-verify-1")
        ? "only-stranger:erga-db"
        : "bad",
    ];
  if (kind == "buckets-stranger")
    return [
      out.length,
      joined.includes("R2 buckets") && joined.includes(": erga-files.") && !joined.includes("erga-verify-1")
        ? "only-stranger:erga-files"
        : "bad",
    ];
  if (kind == "apps-stranger")
    return [
      out.length,
      joined.includes("The team") &&
      joined.includes("Access applications") &&
      joined.includes(": Intranet.") &&
      !joined.includes("erga-verify-4")
        ? "only-stranger:Intranet"
        : "bad",
    ];
  if (kind == "providers-stranger")
    return [
      out.length,
      joined.includes("The team") &&
      joined.includes("Access identity providers") &&
      joined.includes(": Okta.") &&
      !joined.includes("erga-verify-4")
        ? "only-stranger:Okta"
        : "bad",
    ];
  return [out.length, "err"];
}

function runToyCf(h: CfHistory): CfTrace {
  const names = h.names.map((n): [boolean, boolean] => [toyOurs(n), toyOurs(n)]);
  const zones = h.zones.map((z) => z == "ok-zone" || z == "refused-suffix-trick" || z == "instance-outside");
  const hostChecks = [true, true, false, false, false, true, false, false];
  const strangers = h.strangers.map(strangerTag);
  const apis = h.apis.map((kind) => EXPECTED_API_ALLOW.has(kind));
  const workers = h.workers.map((kind) => kind == "ok-full" || kind == "ok-do-local");
  return { names, zones, hostChecks, strangers, apis, workers };
}

function runRealCf(h: CfHistory): CfTrace {
  const names = h.names.map((n): [boolean, boolean] => {
    let ok = false;
    try {
      ok = mine(n) == n;
    } catch {
      ok = false;
    }
    return [ours(n), ok];
  });
  const opts = { refuse: ["Example.Org", ""], instances: ["app.live.example", "live2.example"] };
  const zoneFor = (k: (typeof ZoneCaseSchema)["Type"]) => {
    switch (k) {
      case "ok-zone":
        return zoneProblem("erga-verify.example", opts) == null;
      case "invalid-empty":
        return zoneProblem("", opts) == null;
      case "invalid-upper":
        return zoneProblem("Erga-Verify.Example", opts) == null;
      case "invalid-single":
        return zoneProblem("localhost", opts) == null;
      case "invalid-hyphen":
        return zoneProblem("-bad.example", opts) == null;
      case "refused-exact":
        return zoneProblem("example.org", opts) == null;
      case "refused-sub":
        return zoneProblem("sub.example.org", opts) == null;
      case "refused-suffix-trick":
        return zoneProblem("notexample.org", opts) == null;
      case "instance-exact":
        return zoneProblem("live2.example", opts) == null;
      case "instance-sub":
        return zoneProblem("live.example", opts) == null;
      case "instance-outside":
        return zoneProblem("other.example", opts) == null;
    }
  };
  const zones = h.zones.map(zoneFor);
  const hostChecks = [
    hostProblem(`s3.${CF_SHELL}`, [CF_SHELL, CF_CONTENT]) == null,
    under(`sub.s3.${CF_SHELL}`, CF_SHELL),
    hostProblem(`x${CF_SHELL}`, [CF_SHELL]) == null,
    hostProblem(`s3.${CF_SHELL}`, []) == null,
    runHost(`s8.${CF_SHELL}`, { shell: CF_SHELL, content: CF_CONTENT }),
    runHost(`sub.c7.${CF_CONTENT}`, { shell: CF_SHELL, content: CF_CONTENT }),
    runHost(`c1.${CF_CONTENT}`, { shell: "", content: CF_CONTENT }),
    runHost(`s1.${CF_SHELL}`, { shell: CF_SHELL, content: "" }),
  ];
  const strangers = h.strangers.map((kind) => {
    const { l, h: held } = buildStrangersInput(kind);
    return classifyStrangers(kind, cloudflareStrangers(l, held));
  });
  const apis = h.apis.map(evalApiCase);
  const workers = h.workers.map((kind) => workerProblem(buildWorkerConfig(kind), { shell: CF_SHELL, content: CF_CONTENT }) == null);
  return { names, zones, hostChecks, strangers, apis, workers };
}

defineOracle<CfHistory, CfHistory, CfTrace>({
  id: "deploy.verify.safe-cloudflare",
  owns: ["deploy/verify/safe.ts"],
  law: {
    id: "deploy.verify.safe-cloudflare.law",
    statement:
      "The verify suite's Cloudflare safety rules accept only erga-verify(-...)? resources, unrefused non-instance test zones, s1..7/c1..7 run hosts, clean dedicated/shared account state, whitelisted Cloudflare API calls (including bindings and PUT /access/apps/<id> domain/name guards), and Custom-Domain-only wrangler configs.",
    authority: "deploy/verify/safe.ts",
  },
  arbitrary: Arbitrary.schema(CfHistorySchema),
  histories: {
    fixedSeeds: [611, 612],
    runs: 30,
    random: true,
    fixed: [
      {
        name: "all-cloudflare-guards-and-access-put-hijack-refusal",
        history: {
          names: ["erga-verify", "erga-verify-1", "erga", "erga-verify_1", "erga-verify-A", ""],
          zones: ["ok-zone", "invalid-empty", "invalid-upper", "refused-exact", "refused-sub", "refused-suffix-trick"],
          strangers: [
            "clean-dedicated",
            "clean-with-runs-and-ns",
            "accounts-null",
            "accounts-two",
            "bad-dns-four-exact",
            "bad-dns-five-more",
          ],
          apis: [
            "path-bad-chars",
            "path-dotdot",
            "worker-put-bindings-ok",
            "worker-put-bindings-non-array",
            "worker-put-binding-null-entry",
            "access-app-put-own-ok",
            "access-app-put-own-hijack-domain",
            "access-app-put-own-hijack-self-hosted",
            "access-app-put-own-hijack-destinations",
            "access-app-put-own-rename-stranger",
          ],
          workers: ["ok-full", "bad-name", "unknown-key", "route-not-custom-domain", "route-extra-key", "do-script-name"],
        },
      },
      {
        name: "dedicated-shared-zones-and-idp-put-guards",
        history: {
          names: ["erga-verify-gate-2", "x-erga-verify", "erga-verify-1/../x"],
          zones: ["invalid-single", "invalid-hyphen", "instance-exact", "instance-sub", "instance-outside"],
          strangers: [
            "zone-missing",
            "zone-wrong-account",
            "bad-dns-a-on-aws-name",
            "bad-route-wildcard",
            "bad-domain-host",
            "bad-domain-service",
          ],
          apis: [
            "zone-get-root",
            "zone-get-settings-denied",
            "zone-post-dns-ok",
            "zone-delete-dns-ok",
            "zone-post-route-ok",
            "zone-delete-route-valid-body-denied",
            "zone-post-other-valid-route-body-denied",
            "access-idp-put-own-ok",
            "access-idp-put-own-rename-stranger",
            "access-app-policies-post-own",
          ],
          workers: ["ok-do-local", "route-bad-host", "service-bad"],
        },
      },
      {
        name: "remaining-cloudflare-strangers-and-api-branches",
        history: {
          names: ["erga-verify"],
          zones: ["ok-zone"],
          strangers: [
            "accounts-wrong",
            "team-null-dedicated",
            "team-wrong-dedicated",
            "team-empty-allowed",
            "other-zones-null",
            "other-zones-present",
          ],
          apis: [
            "global-get-accounts",
            "global-get-zones",
            "global-get-tokens-verify",
            "global-post-tokens-verify",
            "zone-unknown",
            "zone-get-dns",
            "zone-get-routes",
            "zone-get-ssl",
            "zone-get-certs",
            "zone-post-dns-bad",
          ],
          workers: ["ok-full"],
        },
      },
      {
        name: "dedicated-resource-strangers-and-bindings-errors",
        history: {
          names: ["erga-verify"],
          zones: ["ok-zone"],
          strangers: ["workers-null", "workers-stranger", "databases-stranger", "buckets-stranger", "apps-stranger", "providers-stranger"],
          apis: [
            "zone-delete-dns-bad",
            "zone-delete-dns-unknown",
            "zone-post-route-bad-host",
            "zone-post-route-bad-script",
            "zone-patch-denied",
            "acc-empty-scope",
            "acc-wrong-id",
            "acc-get-all-lists",
            "acc-post-d1-ok",
            "acc-post-d1-bad",
          ],
          workers: ["ok-full"],
        },
      },
      {
        name: "account-writes-worker-bindings-and-access-checks",
        history: {
          names: ["erga-verify"],
          zones: ["ok-zone"],
          strangers: ["providers-null", "shared-clean-ignores-others", "shared-team-mismatch", "shared-no-team-skips-team"],
          apis: [
            "acc-post-r2-ok",
            "acc-post-r2-bad",
            "acc-put-domain-ok",
            "acc-put-domain-bad-host",
            "acc-put-domain-bad-service",
            "acc-put-domain-bad-zone",
            "acc-put-subdomain-denied",
            "acc-delete-domain-ok",
            "acc-delete-domain-away",
            "acc-delete-domain-theirs",
          ],
          workers: ["ok-full"],
        },
      },
      {
        name: "worker-binding-matrix-and-access-matrix",
        history: {
          names: ["erga-verify"],
          zones: ["ok-zone"],
          strangers: ["clean-dedicated"],
          apis: [
            "acc-get-domain-denied",
            "acc-assets-upload-ok",
            "acc-assets-upload-token-ok",
            "worker-get-own",
            "worker-delete-other",
            "worker-put-subpath-own",
            "worker-put-bindings-missing",
            "worker-put-binding-unknown-kind",
            "worker-put-binding-d1-empty",
            "worker-put-binding-d1-other",
          ],
          workers: ["ok-full"],
        },
      },
      {
        name: "worker-do-d1-r2-and-access-edge-cases",
        history: {
          names: ["erga-verify"],
          zones: ["ok-zone"],
          strangers: ["clean-dedicated"],
          apis: [
            "worker-put-binding-d1-mixed-ids",
            "worker-put-binding-r2-other",
            "worker-put-binding-service-other",
            "worker-put-binding-do-script-other",
            "worker-put-binding-do-script-own",
            "d1-own-query",
            "d1-other-delete",
            "r2-own-delete",
            "r2-other-get",
            "access-no-team",
          ],
          workers: ["ok-full"],
        },
      },
      {
        name: "access-post-and-unknown-endpoints",
        history: {
          names: ["erga-verify"],
          zones: ["ok-zone"],
          strangers: ["clean-dedicated"],
          apis: [
            "access-get-lists",
            "access-org-post-denied",
            "access-org-id-denied",
            "access-app-post-empty-probe",
            "access-app-post-ok",
            "access-app-post-bad-name",
            "access-app-post-bad-domain",
            "access-app-post-bad-self-hosted",
            "access-app-post-non-array-self-hosted",
            "access-app-post-destinations",
          ],
          workers: ["ok-full"],
        },
      },
      {
        name: "access-idp-and-unknown-tail",
        history: {
          names: ["erga-verify"],
          zones: ["ok-zone"],
          strangers: ["clean-dedicated"],
          apis: [
            "access-app-post-no-domain",
            "access-app-post-ok-no-self-hosted",
            "access-app-put-other-denied",
            "access-app-get-own",
            "access-app-delete-own",
            "access-idp-post-ok",
            "access-idp-post-ok-extra-field",
            "access-idp-post-bad-name",
            "access-unknown-subresource",
            "unknown-account-endpoint",
          ],
          workers: ["ok-full"],
        },
      },
      {
        name: "account-list-method-and-path-combinations",
        history: {
          names: ["erga-verify"],
          zones: ["ok-zone"],
          strangers: ["clean-dedicated"],
          apis: [
            "acc-delete-d1-list-valid-name-denied",
            "acc-post-scripts-valid-name-denied",
            "acc-delete-domain-list-valid-body-denied",
            "acc-put-subdomain-valid-domain-body-denied",
          ],
          workers: ["ok-full"],
        },
      },
    ],
  },
  model: runToyCf,
  targets: [
    { name: "real", kind: "real", drive: (h, obs) => obs("out", runRealCf(h)) },
    { name: "toy", kind: "toy", drive: (h, obs) => obs("out", runToyCf(h)) },
  ],
  differential: { against: ["real", "toy"], project: (t) => t.find((o) => o.checkpoint == "out")?.value },
  check: (_h, trace, expected) => {
    const actual = trace.find((o: Observation) => o.checkpoint == "out")?.value as CfTrace | undefined;
    if (!actual) return violation("deploy.verify.safe-cloudflare.law", "out", "missing out");
    return differs("deploy.verify.safe-cloudflare.law", "out", actual, expected, "Cloudflare verify guard diverged") ?? pass;
  },
  calibrations: [
    {
      name: "catches-access-put-domain-hijack",
      law: "deploy.verify.safe-cloudflare.law",
      difference: /diverged/,
      history: "all-cloudflare-guards-and-access-put-hijack-refusal",
      corrupt: (t) =>
        t.map((o) =>
          o.checkpoint == "out"
            ? { ...o, value: { ...(o.value as CfTrace), apis: (o.value as CfTrace).apis.map((v, i) => (i == 6 ? true : v)) } }
            : o
        ),
    },
  ],
  determinism: true,
});
